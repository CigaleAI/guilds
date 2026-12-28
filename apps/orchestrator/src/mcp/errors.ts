import { ConnectorError } from "../connectors/types.js";
import { GithubError } from "../github/index.js";
import { AgentFileError } from "../lib/agent-file.js";
import { OAuthError, OAuthReauthError, OAuthUnsupportedError } from "../oauth/index.js";
import { errorMessage, writeLog } from "../observability/log.js";
import { redact, type RedactionForms } from "../secrets/index.js";
import { ToolArgumentError } from "../toolbox/errors.js";

export class McpError extends Error {
  status: number | null;

  constructor(message: string, status: number | null = null) {
    super(message);
    this.name = "McpError";
    this.status = status;
  }
}

/**
 * The server answered a request with a JSON-RPC error: its code, null when it gave none, and its own
 * words in `remoteMessage`. Those are untrusted, so the error's message leaves them out.
 */
export class McpRpcError extends McpError {
  code: number | null;
  remoteMessage: string;

  constructor(code: number | null, remoteMessage: string) {
    super(code === null ? "mcp error" : `mcp error ${code}`);
    this.name = "McpRpcError";
    this.code = code;
    this.remoteMessage = remoteMessage;
  }
}

/**
 * The server no longer knows the session a request carried: a 404, as the protocol says, or a 400
 * with no JSON-RPC body, as some servers answer. It ran nothing; a new session may retry.
 */
export class McpSessionGoneError extends McpError {
  constructor(status: number) {
    super(`mcp ${status}: the server no longer knows the session`, status);
    this.name = "McpSessionGoneError";
  }
}

export class McpDisconnectedError extends McpError {
  constructor(message: string) {
    super(message);
    this.name = "McpDisconnectedError";
  }
}

/** The login was connected again after the call was authorised, so the call has no authority on it. */
export class McpLoginReplacedError extends McpError {
  constructor() {
    super("connection was reconnected after this call was allowed", 409);
    this.name = "McpLoginReplacedError";
  }
}

/**
 * A call that must be sent once failed before its request was sent, so the server ran nothing.
 * `cause` is what stopped it, whose message and status it carries.
 */
export class McpCallNotSentError extends McpError {
  override cause: Error;

  constructor(cause: Error) {
    super(cause.message, cause instanceof McpError ? cause.status : null);
    this.name = "McpCallNotSentError";
    this.cause = cause;
  }
}

const BODY_START_CHARS = 200;

/** The start of a reply's text, ended at a space when it is cut, so that no word and no redaction mark is split. */
function clipBodyStart(text: string): string {
  const said = text.trim();
  return said.length > BODY_START_CHARS ? said.slice(0, BODY_START_CHARS).replace(/\S+$/, "").trimEnd() : said;
}

/**
 * A reply whose body is not JSON. Its message has no text of the body, which may echo a credential,
 * and the body is a private field, so nothing that prints or serialises the error shows it: only
 * `withRedactedBody` tells what the server said. It is named and reported as an `McpError`.
 */
export class McpReplyBodyError extends McpError {
  readonly #body: string;

  constructor(status: number, body: string) {
    super(`mcp ${status}: a body that is not JSON`, status);
    this.#body = body;
  }

  /** The `McpError` that tells the start of the body. The whole body is redacted before it is cut, as part of a credential is not recognised. */
  withRedactedBody(redactions: RedactionForms): McpError {
    const said = clipBodyStart(redact(this.#body, redactions));
    return new McpError(said ? `mcp ${this.status}: ${said}` : this.message, this.status);
  }
}

/** The classes a failure is told by, each with what it is reported as; a subclass comes before the class it extends. */
const ERROR_CLASSES = [
  [McpSessionGoneError, "McpSessionGoneError"],
  [McpDisconnectedError, "McpDisconnectedError"],
  [McpLoginReplacedError, "McpLoginReplacedError"],
  [McpRpcError, "McpRpcError"],
  [McpError, "McpError"],
  [ConnectorError, "ConnectorError"],
  [OAuthReauthError, "OAuthReauthError"],
  [OAuthUnsupportedError, "OAuthUnsupportedError"],
  [OAuthError, "OAuthError"],
  [GithubError, "GithubError"],
  [AgentFileError, "AgentFileError"],
  [ToolArgumentError, "ToolArgumentError"],
  [SyntaxError, "SyntaxError"],
  [TypeError, "TypeError"],
  [RangeError, "RangeError"],
] as const;

/** What a connector's failure is reported as, in a log line and as a rethrown error's name; `Error` when it is none of the others. */
export type McpErrorClass = (typeof ERROR_CLASSES)[number][1] | "AbortError" | "TimeoutError" | "Error";

/**
 * A tool call's failure that is no `McpError`, such as a refused token request or a file its connector
 * could not read. It keeps the class of what was thrown, as `mcpErrorClass` tells it.
 */
export class McpCallError extends Error {
  readonly errorClass: McpErrorClass;

  constructor(errorClass: McpErrorClass, message: string) {
    super(message);
    this.name = errorClass;
    this.errorClass = errorClass;
  }
}

/**
 * The class of `cause`, a value thrown in connector work. It is told by identity alone: an error's
 * name and message are text a connector or its remote can write, and may hold a credential.
 */
export function mcpErrorClass(cause: unknown): McpErrorClass {
  if (cause instanceof McpCallError) {
    return cause.errorClass;
  }
  if (cause instanceof DOMException && cause.code === DOMException.ABORT_ERR) {
    return "AbortError";
  }
  if (cause instanceof DOMException && cause.code === DOMException.TIMEOUT_ERR) {
    return "TimeoutError";
  }
  return ERROR_CLASSES.find(([kind]) => cause instanceof kind)?.[1] ?? "Error";
}

/** What a tool call's failure may be logged with: its class, its HTTP status, its JSON-RPC code, and whether the login was not connected. */
export type CallFailure = { errorClass: McpErrorClass; status: number | null; rpcCode: number | null; disconnected: boolean };

/** The `CallFailure` of `cause`, the value thrown in a tool call; only an `McpError` has a status, and only an `McpRpcError` a code. */
export function parseCallFailure(cause: unknown): CallFailure {
  return {
    errorClass: mcpErrorClass(cause),
    status: cause instanceof McpError ? cause.status : null,
    rpcCode: cause instanceof McpRpcError ? cause.code : null,
    disconnected: cause instanceof McpDisconnectedError,
  };
}

/**
 * Logs a failed tool call on a login: a warning for a login that is not connected or a refusal
 * below 500, an error otherwise. What was thrown may hold the server's words, which may echo a
 * credential, so the line names its class and codes and never its message.
 */
export function logCallFailure(connectionId: string, { errorClass, status, rpcCode, disconnected }: CallFailure): void {
  const level = disconnected || (status !== null && status < 500) ? "warn" : "error";
  writeLog(level, "a connector tool call failed", {
    source: "backend",
    operation: "mcp.call",
    error_type: errorClass,
    connection_id: connectionId,
    status,
    rpc_code: rpcCode,
  });
}

/**
 * The error a tool call throws for `cause`, the value thrown in it: a new one of its kind and status,
 * with its message, or the server's own words, redacted and nothing else of it. A `SyntaxError` quotes a fragment of the text it
 * could not parse, in which a cut credential is not recognised, so its message is left out.
 */
export function redactedCallError(cause: unknown, redactions: RedactionForms): McpError | McpCallError {
  if (cause instanceof SyntaxError) {
    return new McpCallError("SyntaxError", "a reply could not be parsed");
  }
  if (cause instanceof McpReplyBodyError) {
    return cause.withRedactedBody(redactions);
  }
  if (cause instanceof McpCallNotSentError) {
    return new McpCallNotSentError(redactedCallError(cause.cause, redactions));
  }
  if (cause instanceof McpRpcError) {
    return new McpRpcError(cause.code, redact(cause.remoteMessage, redactions));
  }
  if (cause instanceof McpLoginReplacedError) {
    return new McpLoginReplacedError();
  }
  const message = redact(errorMessage(cause), redactions);
  if (cause instanceof McpDisconnectedError) {
    return new McpDisconnectedError(message);
  }
  if (cause instanceof McpSessionGoneError && cause.status !== null) {
    return new McpSessionGoneError(cause.status);
  }
  return cause instanceof McpError ? new McpError(message, cause.status) : new McpCallError(mcpErrorClass(cause), message);
}
