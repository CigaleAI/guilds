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
