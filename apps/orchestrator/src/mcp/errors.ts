import { errorMessage, errorName } from "../observability/log.js";
import { redact, type Redactions } from "../secrets/index.js";

export class McpError extends Error {
  status: number | null;

  constructor(message: string, status: number | null = null) {
    super(message);
    this.name = "McpError";
    this.status = status;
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

/**
 * A tool call's failure that is no `McpError`, such as a refused token request or a file its connector
 * could not read. It keeps the name of the class that was thrown.
 */
export class McpCallError extends Error {
  constructor(name: string, message: string) {
    super(message);
    this.name = name;
  }
}

/**
 * The error a tool call throws for `cause`, the value thrown in it: a new one of its kind and status,
 * with its message redacted and nothing else of it. A `SyntaxError` quotes a fragment of the text it
 * could not parse, in which a cut credential is not recognised, so its message is left out.
 */
export function redactedCallError(cause: unknown, redactions: Redactions): McpError | McpCallError {
  if (cause instanceof SyntaxError) {
    return new McpCallError(cause.name, "a reply could not be parsed");
  }
  const message = redact(errorMessage(cause), redactions);
  if (cause instanceof McpDisconnectedError) {
    return new McpDisconnectedError(message);
  }
  if (cause instanceof McpSessionGoneError && cause.status !== null) {
    return new McpSessionGoneError(cause.status);
  }
  return cause instanceof McpError ? new McpError(message, cause.status) : new McpCallError(errorName(cause), message);
}
