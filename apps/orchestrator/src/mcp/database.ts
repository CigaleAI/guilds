import { getMcpServer, saveOauthClient, type LoadedConnector } from "../connectors/servers.js";
import { countConnectorCalls, recordConnectorCall } from "../db/connectors.js";
import {
  deleteMcpConnection,
  getMcpConnection,
  listMcpTools,
  saveMcpConnection,
  saveRefreshedMcpConnection,
  storeMcpToolListing,
  type McpConnectionRow,
} from "../db/mcp.js";
import { bindQuery, type Queryable } from "../db/pg.js";
import { githubRepositoryRecorder, type GithubRepositoryRecorder } from "../github/tokens.js";
import { McpDisconnectedError, McpError, McpLoginReplacedError } from "./errors.js";

/** A db/ function with its connection bound. */
type BoundQuery<F> = F extends (db: Queryable, ...args: infer A) => infer R ? (...args: A) => R : never;

/** The db/ functions MCP reads logins and their tools, meters calls, and refreshes and retires logins through. */
export type McpDatabase = GithubRepositoryRecorder & {
  getMcpConnection: BoundQuery<typeof getMcpConnection>;
  getMcpServer: BoundQuery<typeof getMcpServer>;
  listMcpTools: BoundQuery<typeof listMcpTools>;
  countConnectorCalls: BoundQuery<typeof countConnectorCalls>;
  recordConnectorCall: BoundQuery<typeof recordConnectorCall>;
  storeMcpToolListing: BoundQuery<typeof storeMcpToolListing>;
  saveMcpConnection: BoundQuery<typeof saveMcpConnection>;
  saveRefreshedMcpConnection: BoundQuery<typeof saveRefreshedMcpConnection>;
  deleteMcpConnection: BoundQuery<typeof deleteMcpConnection>;
  saveOauthClient: BoundQuery<typeof saveOauthClient>;
};

/** MCP's db/ functions on `db`. */
export function mcpDatabase(db: Queryable): McpDatabase {
  return {
    ...githubRepositoryRecorder(db),
    getMcpConnection: bindQuery(db, getMcpConnection),
    getMcpServer: bindQuery(db, getMcpServer),
    listMcpTools: bindQuery(db, listMcpTools),
    countConnectorCalls: bindQuery(db, countConnectorCalls),
    recordConnectorCall: bindQuery(db, recordConnectorCall),
    storeMcpToolListing: bindQuery(db, storeMcpToolListing),
    saveMcpConnection: bindQuery(db, saveMcpConnection),
    saveRefreshedMcpConnection: bindQuery(db, saveRefreshedMcpConnection),
    deleteMcpConnection: bindQuery(db, deleteMcpConnection),
    saveOauthClient: bindQuery(db, saveOauthClient),
  };
}

/**
 * The login `connectionId` names and its connector, as stored now. A login that is gone throws
 * `McpDisconnectedError`; a connector that is gone throws `McpError`.
 */
export async function storedLogin(
  db: Pick<McpDatabase, "getMcpConnection" | "getMcpServer">,
  connectionId: string,
): Promise<{ connection: McpConnectionRow; server: LoadedConnector }> {
  const connection = await db.getMcpConnection(connectionId);
  if (connection === null) {
    throw new McpDisconnectedError("connection not found");
  }
  const server = await db.getMcpServer(connection.mcp_server_id);
  if (server === null) {
    throw new McpError("mcp server not found");
  }
  return { connection, server };
}

/** The login a call is authorised on: its id, and the generation the authority is for, when it is for one alone. */
export type CalledLogin = { connectionId: string; loginGeneration?: string | undefined };

/**
 * The stored login a call is signed with, and its connector. A login that has left the generation
 * the call is authorised for throws `McpLoginReplacedError`; otherwise as `storedLogin`.
 */
export async function authorisedLogin(
  db: Pick<McpDatabase, "getMcpConnection" | "getMcpServer">,
  { connectionId, loginGeneration }: CalledLogin,
): Promise<{ connection: McpConnectionRow; server: LoadedConnector }> {
  const login = await storedLogin(db, connectionId);
  if (loginGeneration !== undefined && login.connection.login_generation !== loginGeneration) {
    throw new McpLoginReplacedError();
  }
  return login;
}

export async function markDisconnected(db: Pick<McpDatabase, "saveMcpConnection">, connection: McpConnectionRow): Promise<void> {
  await db.saveMcpConnection(
    connection.id,
    {
      ciphertext: connection.ciphertext,
      nonce: connection.nonce,
      status: "disconnected",
      accountHint: String(connection.account_hint ?? ""),
      oauthState: null,
    },
    new Date(),
  );
}
