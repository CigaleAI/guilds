import { SCOPES } from "../../src/access/index.js";
import type { LoadedConnector } from "../../src/connectors/servers.js";
import type { BindingRow } from "../../src/db/bindings.js";
import type { ConnectorCallsKey } from "../../src/db/connectors.js";
import type {
  DeletedMcpConnectionRow,
  IdentifiedGithubRepository,
  McpConnectionLogin,
  McpConnectionRow,
  McpToolListing,
  McpToolRow,
  McpToolsOff,
  NewMcpTool,
} from "../../src/db/mcp.js";
import type { OAuthClient } from "../../src/db/schema/index.js";
import type { McpDatabase } from "../../src/mcp/database.js";

const STAMP = "2026-10-12T09:00:00.000Z";

/** A tool row of `connectionId` as `storeMcpToolListing` stores `tool`, listed at `listedAt`. */
export function storedTool(connectionId: string, tool: NewMcpTool, listedAt: string = STAMP): McpToolRow {
  return {
    id: `tool_${connectionId}_${tool.namespaced_name}`,
    connection_id: connectionId,
    mcp_server_id: "",
    remote_name: tool.remote_name,
    namespaced_name: tool.namespaced_name,
    description: tool.description,
    input_schema: tool.input_schema,
    listed_at: listedAt,
    read_only_hint: tool.read_only_hint ?? null,
    destructive_hint: tool.destructive_hint ?? null,
  };
}

/**
 * The db/ functions MCP reads and writes through, kept in memory: the logins and connectors a test
 * stores, each login's tool listing, the Off overlays a listing writes, the status of each login
 * save, and the calls each organisation makes on a connector a month.
 */
export class MemoryMcpDatabase implements McpDatabase {
  connections: McpConnectionRow[] = [];
  servers: LoadedConnector[] = [];
  tools: McpToolRow[] = [];
  bindings = new Map<string, BindingRow>();
  /** Each login save, as `<connection id>:<status>`. */
  saved: string[] = [];
  deleted: string[] = [];
  repositories: string[] = [];
  calls = new Map<string, number>();

  async getMcpConnection(connectionId: string): Promise<McpConnectionRow | null> {
    return this.connections.find((row) => row.id === connectionId) ?? null;
  }

  async getMcpServer(serverId: string): Promise<LoadedConnector | null> {
    return this.servers.find((row) => row.id === serverId) ?? null;
  }

  async listMcpTools(connectionId: string): Promise<McpToolRow[]> {
    return this.tools.filter((row) => row.connection_id === connectionId);
  }

  async storeMcpToolListing(connectionId: string, { tools, startOff }: McpToolListing, now: Date): Promise<void> {
    this.tools = [
      ...this.tools.filter((row) => row.connection_id !== connectionId),
      ...tools.map((tool) => storedTool(connectionId, tool, now.toISOString())),
    ];
    if (startOff !== null) {
      this.turnOffUnbound(startOff, now);
    }
  }

  private turnOffUnbound({ owner, namespacedNames }: McpToolsOff, now: Date): void {
    const scope = SCOPES.find((name) => name === owner.scope);
    if (scope === undefined) {
      throw new Error(`the pool writes tool overlays at a scope, not ${owner.scope}`);
    }
    for (const name of namespacedNames) {
      const key = `mcp_tool:${name}:${owner.scopeId}`;
      if (!this.bindings.has(key)) {
        this.bindings.set(key, {
          id: `bind_${key}`,
          catalog_kind: "mcp_tool",
          catalog_id: name,
          scope,
          scope_id: owner.scopeId,
          enabled: false,
          connection_id: null,
          created_at: now.toISOString(),
          updated_at: now.toISOString(),
        });
      }
    }
  }

  /** Stores `change` on the login `held` names while it is in that generation. */
  private saveInGeneration(
    held: Pick<McpConnectionRow, "id" | "login_generation">,
    change: Partial<McpConnectionRow> & Pick<McpConnectionRow, "status">,
  ): McpConnectionRow | null {
    const found = this.connections.find((row) => row.id === held.id && row.login_generation === held.login_generation);
    if (!found) {
      return null;
    }
    this.saved.push(`${held.id}:${change.status}`);
    const saved = { ...found, ...change };
    this.connections = this.connections.map((row) => (row.id === held.id ? saved : row));
    return saved;
  }

  async saveRefreshedMcpConnection(
    refreshed: Pick<McpConnectionRow, "id" | "login_generation">,
    login: McpConnectionLogin,
    now: Date,
  ): Promise<McpConnectionRow | null> {
    return this.saveInGeneration(refreshed, {
      ciphertext: login.ciphertext,
      nonce: login.nonce,
      status: login.status,
      account_hint: login.accountHint,
      oauth_state: login.oauthState,
      updated_at: now.toISOString(),
    });
  }

  async markMcpConnectionDisconnected(
    stopped: Pick<McpConnectionRow, "id" | "login_generation">,
    now: Date,
  ): Promise<McpConnectionRow | null> {
    return this.saveInGeneration(stopped, { status: "disconnected", oauth_state: null, updated_at: now.toISOString() });
  }

  async deleteNeverConnectedMcpConnection(
    failed: Pick<McpConnectionRow, "id" | "login_generation">,
  ): Promise<DeletedMcpConnectionRow | null> {
    this.deleted.push(failed.id);
    return { id: failed.id };
  }

  async countConnectorCalls(orgId: string, connectorId: string, month: string): Promise<number> {
    return this.calls.get(`${orgId}:${connectorId}:${month}`) ?? 0;
  }

  async recordConnectorCall(calls: ConnectorCallsKey, _now: Date): Promise<void> {
    const key = `${calls.org_id}:${calls.connector_id}:${calls.month}`;
    this.calls.set(key, (this.calls.get(key) ?? 0) + 1);
  }

  async recordGithubRepository(
    connectionId: string,
    repository: IdentifiedGithubRepository,
    _now: Date,
  ): Promise<void> {
    this.repositories.push(`${connectionId}:${repository.name}`);
  }

  async saveOauthClient(serverId: string, _client: OAuthClient, _now: Date): Promise<LoadedConnector | null> {
    throw new Error(`no test registers an OAuth client for ${serverId}`);
  }
}
