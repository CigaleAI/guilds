import assert from "node:assert/strict";
import { CONNECTORS } from "../../src/connectors/index.js";
import type { LoadedConnector } from "../../src/connectors/servers.js";
import { ConnectorError, type Adapter } from "../../src/connectors/types.js";
import { encryptPayload } from "../../src/credentials/crypto.js";
import type { McpConnectionRow } from "../../src/db/mcp.js";
import type { JsonObject, JsonValue } from "../../src/lib/json.js";
import type { callOwnedConnectionTool } from "../../src/mcp/operator-call.js";
import { type McpPool, OPERATOR_CALLER } from "../../src/mcp/pool.js";
import { logWriter } from "../../src/observability/log.js";
import { sentryCapture } from "../../src/observability/sentry.js";
import { runConnectors } from "./installed.js";
import { parseJsonObjectOrFail } from "./json.js";
import { type MemoryMcpDatabase, storedTool } from "./mcp-database.js";
import type { RenewingMcpFixture } from "./mcp-fixture.js";
import { connectionRow, serverRow } from "./servers.js";

export const A = "test-cred-A-0123456789abcdef";
export const B = "test-cred-B-0123456789abcdef";
/** Two credentials JSON text holds only escaped: each has a quote, a backslash, a slash, a newline, characters outside ASCII and ones HTML-safe JSON escapes. */
export const ESCAPED_A = 'test-cred-E "quoted" back\\slash a/b\nline é😀 <b>&\u2028 0123456789abcdef';
export const ESCAPED_B = 'test-cred-F "quoted" back\\slash a/b\nline ü😀 <b>&\u2028 fedcba9876543210';
export const REFRESH = "test-cred-R-0123456789abcdef";
export const SEARCH = { tool: "search", arguments: {}, caller: OPERATOR_CALLER };
export const WITHHELD = /the result was withheld because its credentials could not be verified/;
export const FUTURE = "2999-01-01T00:00:00.000Z";

/** The OAuth connector `slug` at `url`, stored in `database`. */
export function storedServer(database: MemoryMcpDatabase, url: string, slug = "notion"): LoadedConnector {
  const oauth_client = { client_id: "client", client_secret: null, redirect_uris: [] };
  const server = serverRow(slug, { id: `mcp_${slug}`, auth: "oauth", config: { url, oauth_client } });
  database.servers.push(server);
  return server;
}

/** The login `id` with `token`, stored in `database` in place of the one it had. */
export function storedLogin(
  database: MemoryMcpDatabase,
  token: string,
  options: { id?: string; expiresAt?: string; server?: string } = {},
): McpConnectionRow {
  const { id = "conn_1", expiresAt = FUTURE, server = "mcp_notion" } = options;
  const [ciphertext, nonce] = encryptPayload({ access_token: token, refresh_token: REFRESH, expires_at: expiresAt });
  const login = connectionRow({ id, mcp_server_id: server, ciphertext, nonce });
  database.connections = [...database.connections.filter((row) => row.id !== id), login];
  database.tools = [
    ...database.tools.filter((row) => row.connection_id !== id),
    storedTool(id, { remote_name: "search", namespaced_name: "notion_search", description: "", input_schema: { type: "object" } }),
  ];
  return login;
}

/** Everything written to the log or sent to Sentry while `work` runs, as text, and the lines among it. */
export async function logged(work: () => Promise<void>): Promise<{ text: string; lines: JsonObject[] }> {
  const chunks: string[] = [];
  const reported: string[] = [];
  const { write } = logWriter;
  const { exception, log } = sentryCapture;
  logWriter.write = (chunk) => {
    chunks.push(chunk);
  };
  sentryCapture.exception = (level, message, fields, error) => {
    reported.push([level, message, JSON.stringify(fields), error?.name ?? "", error?.stack ?? ""].join(" "));
  };
  sentryCapture.log = (level, message, attributes) => {
    reported.push([level, message, JSON.stringify(attributes)].join(" "));
  };
  try {
    await work();
  } finally {
    logWriter.write = write;
    sentryCapture.exception = exception;
    sentryCapture.log = log;
  }
  return {
    text: [...chunks, ...reported].join("\n"),
    lines: chunks.map(parseJsonObjectOrFail),
  };
}

/** What a call to a connector resolves with: the pool's, or an operator's. */
type ConnectorAnswer = Awaited<
  ReturnType<McpPool["call" | "validate" | "describeEndpoint" | "syncTools"] | typeof callOwnedConnectionTool>
>;

/** The value `work` rejects with. */
export async function rejection(work: Promise<ConnectorAnswer>): Promise<Error> {
  const [settled] = await Promise.allSettled([work]);
  assert.ok(settled.status === "rejected" && settled.reason instanceof Error);
  return settled.reason;
}

export function assertNoCredential(text: string): void {
  assert.doesNotMatch(text, /test-cred/);
}

/** `value` as JSON text that escapes every slash and every character outside ASCII, with `hex` writing a code's digits. */
export function asciiJson(value: JsonValue, hex: (digits: string) => string = (digits) => digits): string {
  return JSON.stringify(value)
    .replaceAll("/", "\\/")
    .replace(/[\u007f-\uffff]/g, (char) => `\\u${hex(char.charCodeAt(0).toString(16).padStart(4, "0"))}`);
}

/** `value` as the HTML-safe JSON text Go's encoding/json writes, with `hex` writing a code's digits. */
function htmlSafeJson(value: JsonValue, hex: (digits: string) => string = (digits) => digits): string {
  return JSON.stringify(value).replace(
    /[<>&\u2028\u2029]/g,
    (char) => `\\u${hex(char.charCodeAt(0).toString(16).padStart(4, "0"))}`,
  );
}

/** The ways a connector writes a value as JSON text. */
export const JSON_WRITERS: Array<{ name: string; write: (value: JsonValue) => string }> = [
  { name: "as JSON.stringify does", write: (value) => JSON.stringify(value) },
  { name: "in ASCII with lower-case escapes", write: (value) => asciiJson(value) },
  { name: "in ASCII with upper-case escapes", write: (value) => asciiJson(value, (digits) => digits.toUpperCase()) },
  { name: "HTML-safe with lower-case escapes", write: (value) => htmlSafeJson(value) },
  { name: "HTML-safe with upper-case escapes", write: (value) => htmlSafeJson(value, (digits) => digits.toUpperCase()) },
];

/** Fails when `text` holds 16 characters in a row of an escape-requiring credential, as it is or escaped in JSON. */
export function assertNoEscapedCredential(text: string): void {
  for (const secret of [ESCAPED_A, ESCAPED_B]) {
    for (const form of [secret, ...JSON_WRITERS.map(({ write }) => write(secret).slice(1, -1))]) {
      for (let start = 0; start + 16 <= form.length; start += 1) {
        assert.ok(!text.includes(form.slice(start, start + 16)), `a fragment of a credential at ${start} in ${text}`);
      }
    }
  }
}

/** Every key and every string in `value`, at every depth. */
export function stringsIn(value: JsonValue | undefined): string[] {
  if (typeof value === "string") {
    return [value];
  }
  return typeof value === "object" && value !== null ? [...Object.keys(value), ...Object.values(value).flatMap(stringsIn)] : [];
}

/** `error` with a name that holds the credentials A and B. */
export function namedForCredentials<T extends Error>(error: T): T {
  error.name = `Leak ${A} ${B}`;
  return error;
}

/** The Notion connector with `call` as its own code. */
export function runNotionCall(call: NonNullable<Adapter["call"]>): void {
  runConnectors(CONNECTORS.withAdapter("notion", { call }));
}

/** Runs a Notion call on a login of `fixture` whose first credential, `first`, the connector refuses, so `answer` runs with `second`. */
export function runRenewedNotionCall(
  fixture: RenewingMcpFixture,
  first: string,
  second: string,
  answer: () => string,
): void {
  fixture.issues = [second];
  runNotionCall(async (_name, _args, { access_token = "" }) => {
    if (access_token === first) {
      throw new ConnectorError("expired", 401);
    }
    assert.equal(access_token, second);
    return answer();
  });
}
