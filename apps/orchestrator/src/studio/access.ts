import { resetBinding, writeBinding } from "../access/bindings.js";
import {
  BindingError,
  resolvedMcp,
  resolvedTools,
  validateCatalog,
  type ResolvableBinding,
  type Resolved,
} from "../access/index.js";
import { resolveMcpTool } from "../access/runtime.js";
import { newId } from "../lib/ids.js";
import { connectionTools } from "../mcp/service.js";
import { offeredToolName, storedToolId } from "../seed/catalog.js";
import type { AccessSetting, EditAccessArguments } from "./edit-arguments.js";
import { jsonHash, type AccessChange, type AccessEdit, type AgentTarget } from "./edit-request.js";
import type { EditDeps, EditHashes, EditScope, ReviewHashes } from "./edits.js";
import { studioActor } from "./actor.js";
import { StudioConflictError, StudioUnprocessableError } from "./errors.js";
import { getAgent } from "../db/agents.js";
import { getBinding, listBindingsCovering, type BindingRow } from "../db/bindings.js";
import { listMcpConnections } from "../db/mcp.js";
import { listServers, type LoadedConnector } from "../connectors/servers.js";

// One agent's access as the coach proposes to narrow or widen it: the native
// tools, and the connections and connection tools it is offered. A change is an agent-level overlay; the guild's and the
// organisation's settings stay as they are. Like every Studio edit, a
// proposal writes nothing until the operator applies it.

export const STUDIO_ACCESS_TOOLS = ["studio_edit_access"] as const;
export type StudioAccessTool = (typeof STUDIO_ACCESS_TOOLS)[number];

export function isAccessTool(name: string): name is StudioAccessTool {
  return (STUDIO_ACCESS_TOOLS as readonly string[]).includes(name);
}

type CatalogKind = BindingRow["catalog_kind"];

type Change = AccessChange;

type ListedTool = { name: string; readOnly: boolean };

type AgentConnection = {
  id: string;
  serverId: string;
  label: string;
  status: string;
  tools: ListedTool[];
};

/** Everything the agent's access resolves from, loaded once. */
type Snapshot = {
  agentId: string;
  agentName: string;
  scope: { orgId: string; guildId: string; agentId: string };
  rows: ResolvableBinding[];
  servers: LoadedConnector[];
  connections: Map<string, AgentConnection>;
};

/**
 * An access proposal checked against the live bindings: the access before and
 * after, rendered as text, what applying does, the hashes that bind it, and
 * the overlays it writes.
 */
export type AccessReview = ReviewHashes & {
  title: string;
  target: AgentTarget;
  /** The hashes of the same access before and after with each native tool under its stored id. */
  storedIdHashes: ReviewHashes;
  live: string;
  proposed: string;
  effects: string[];
  changes: Change[];
  /** Whether applying turns on anything the agent cannot use today. */
  widens: boolean;
};

/** An access review held against the request it was recorded for. */
export type BoundAccessReview = AccessReview & {
  /** Whether the live access or the proposal is no longer the one the request binds. */
  stale: boolean;
};

async function loadSnapshot(deps: EditDeps, scope: EditScope, agentId: string): Promise<Snapshot> {
  const agent = await getAgent(deps.db, agentId);
  if (!agent || agent.guild_id !== scope.sourceGuildId || agent.org_id !== scope.orgId) {
    throw new StudioUnprocessableError("agent is not in the source guild");
  }
  const resolveScope = { orgId: scope.orgId, guildId: scope.sourceGuildId, agentId };
  const rows = await listBindingsCovering(deps.db, resolveScope);
  const servers = await listServers(deps.db, { owner: { visibleTo: scope.orgId } });
  const serverById = new Map(servers.map((server) => [server.id, server]));
  const connections = new Map<string, AgentConnection>();
  for (const connection of await listMcpConnections(deps.db, resolveScope)) {
    const server = serverById.get(connection.mcp_server_id);
    if (!server) continue;
    const listed = await connectionTools(deps.db, connection, server);
    const name = server.display_name || server.slug;
    const account = connection.account_hint;
    connections.set(connection.id, {
      id: connection.id,
      serverId: server.id,
      label: `${name} (${connection.owner_scope} login${account ? `, ${account}` : ""})`,
      status: connection.status,
      tools: listed.map((tool) => ({ name: tool.namespaced_name, readOnly: tool.read_only })),
    });
  }
  return {
    agentId,
    agentName: agent.name,
    scope: resolveScope,
    rows,
    servers,
    connections,
  };
}

/** The connections the agent's bindings resolve, with the server each one serves. */
function agentConnections(snapshot: Snapshot, rows: ResolvableBinding[]): Array<{ item: Resolved; connection: AgentConnection }> {
  const found: Array<{ item: Resolved; connection: AgentConnection }> = [];
  for (const [item] of resolvedMcp(rows, snapshot.servers, snapshot.scope)) {
    const connection = item.connection_id === null ? undefined : snapshot.connections.get(item.connection_id);
    if (connection) found.push({ item, connection });
  }
  return found;
}

function stateOf(item: Resolved): string {
  return `${item.enabled ? "on" : "off"}${item.source_scope === "agent" ? ", set on this agent" : ""}`;
}

/**
 * The access as the operator reads it in a diff: one line per tool and connection, each native
 * tool under the id `nativeToolId` gives its name.
 */
function render(snapshot: Snapshot, rows: ResolvableBinding[], nativeToolId: (name: string) => string): string {
  const lines = [`${snapshot.agentName} · access`, "", "native tools"];
  for (const item of resolvedTools(rows, snapshot.scope)) {
    lines.push(`- ${nativeToolId(item.catalog_id)}: ${stateOf(item)}`);
  }
  lines.push("", "connections");
  const connections = agentConnections(snapshot, rows);
  if (!connections.length) lines.push("- none");
  for (const { item, connection } of connections) {
    const status = connection.status === "connected" ? "" : `, ${connection.status}`;
    lines.push(`- ${connection.label}: ${stateOf(item)}${status}`);
    for (const tool of connection.tools) {
      const resolved = resolveMcpTool(rows, tool.name, snapshot.scope, item.enabled);
      lines.push(`  - ${tool.name}: ${stateOf(resolved)}${tool.readOnly ? "" : ", changes data"}`);
    }
  }
  return lines.join("\n");
}

/** The hashes that bind a request to the access before and after it, each rendered as text. */
function hashAccessTexts(live: string, proposed: string): ReviewHashes {
  return { baseHash: jsonHash(["access", live]), proposedHash: jsonHash(["access", proposed]) };
}

/** The catalog id the overlay of a change to `id` is stored under. */
function overlayCatalogId(kind: CatalogKind, id: string): string {
  return kind === "native_tool" ? storedToolId(id) : id;
}

function agentRow(
  snapshot: Snapshot,
  rows: ResolvableBinding[],
  kind: CatalogKind,
  id: string,
): ResolvableBinding | undefined {
  const catalogId = overlayCatalogId(kind, id);
  return rows.find(
    (row) =>
      row.catalog_kind === kind &&
      row.catalog_id === catalogId &&
      row.scope === "agent" &&
      row.scope_id === snapshot.agentId,
  );
}

/** The bindings as they stand once each change is written. */
function rowsAfter(snapshot: Snapshot, changes: Change[]): ResolvableBinding[] {
  let rows = [...snapshot.rows];
  for (const change of changes) {
    const existing = agentRow(snapshot, rows, change.kind, change.id);
    rows = rows.filter((row) => row !== existing);
    if (change.setting !== "inherit") {
      rows.push({
        catalog_kind: change.kind,
        catalog_id: overlayCatalogId(change.kind, change.id),
        scope: "agent",
        scope_id: snapshot.agentId,
        enabled: change.setting === "on",
        connection_id: existing?.connection_id ?? null,
      });
    }
  }
  return rows;
}

/** The settings `settings` gives, each name trimmed; none when it is left out. */
function entries(settings: Record<string, AccessSetting> | undefined): Array<[string, AccessSetting]> {
  return Object.entries(settings ?? {}).map(([name, setting]) => [name.trim(), setting]);
}

/** The name the native tool called `name` is offered by; an unknown tool is refused. */
function nativeToolName(name: string): string {
  try {
    return offeredToolName(validateCatalog("native_tool", name)[1]);
  } catch (error) {
    if (error instanceof BindingError) throw new StudioUnprocessableError(error.message);
    throw error;
  }
}

/** The overlays a proposal asks for; a setting the agent already has is not a change. */
function parseChanges(snapshot: Snapshot, args: EditAccessArguments): Change[] {
  const changes: Change[] = [];
  const seen = new Set<string>();
  const add = (change: Change) => {
    const key = `${change.kind}\0${change.id}`;
    if (seen.has(key)) {
      throw new StudioUnprocessableError(`${change.label} is listed twice`);
    }
    seen.add(key);
    const existing = agentRow(snapshot, snapshot.rows, change.kind, change.id);
    const unchanged =
      change.setting === "inherit"
        ? !existing
        : existing !== undefined && existing.enabled === (change.setting === "on");
    if (!unchanged) changes.push(change);
  };
  const native = new Map<string, AccessSetting>();
  for (const [name, setting] of entries(args.native_tools)) {
    const id = nativeToolName(name);
    if (native.get(id) === setting) continue;
    native.set(id, setting);
    add({ kind: "native_tool", id, label: id, setting });
  }
  const connections = agentConnections(snapshot, snapshot.rows).map((item) => item.connection);
  for (const [id, setting] of entries(args.connections)) {
    const connection = connections.find((item) => item.id === id);
    if (!connection) {
      throw new StudioUnprocessableError(
        `connections.${id} is not a connection of ${snapshot.agentName}; use an id from studio_get_agent_access`,
      );
    }
    add({ kind: "mcp", id: connection.serverId, label: connection.label, setting });
  }
  for (const [name, setting] of entries(args.connection_tools)) {
    if (!connections.some((connection) => connection.tools.some((tool) => tool.name === name))) {
      throw new StudioUnprocessableError(
        `connection_tools.${name} is not a tool of ${snapshot.agentName}'s connections; use a name from studio_get_agent_access`,
      );
    }
    add({ kind: "mcp_tool", id: name, label: name, setting });
  }
  return changes;
}

function accessEffects(snapshot: Snapshot, after: ResolvableBinding[], changes: Change[]): string[] {
  const name = snapshot.agentName;
  const effects = [`Takes effect from ${name}'s next run; a run already going keeps what it started with.`];
  const before = new Map(agentConnections(snapshot, snapshot.rows).map(({ item, connection }) => [connection.serverId, item.enabled]));
  const now = agentConnections(snapshot, after);
  for (const change of changes) {
    if (change.kind === "mcp") {
      const entry = now.find(({ connection }) => connection.serverId === change.id);
      if (entry && entry.item.enabled !== before.get(change.id)) {
        effects.push(
          entry.item.enabled
            ? `Offers ${name} every ${entry.connection.label} tool that is not turned off.`
            : `Withdraws every ${entry.connection.label} tool from ${name}.`,
        );
      }
    }
  }
  for (const { item, connection } of now) {
    for (const tool of connection.tools) {
      if (tool.readOnly) continue;
      const wasServerEnabled = before.get(connection.serverId) ?? false;
      const was = resolveMcpTool(snapshot.rows, tool.name, snapshot.scope, wasServerEnabled).enabled;
      const is = resolveMcpTool(after, tool.name, snapshot.scope, item.enabled).enabled;
      if (is && !was) {
        effects.push(`Lets ${name} call ${tool.name}, which can change data in ${connection.label}.`);
      }
    }
  }
  return effects;
}

/** Everything the agent can use under these bindings, one key per tool and connection. */
function enabledAccess(snapshot: Snapshot, rows: ResolvableBinding[]): Set<string> {
  const on = (prefix: string, items: Resolved[]) =>
    items.filter((item) => item.enabled).map((item) => `${prefix}:${item.catalog_id}`);
  const keys = on("tool", resolvedTools(rows, snapshot.scope));
  for (const { item, connection } of agentConnections(snapshot, rows)) {
    keys.push(...on("mcp", [item]));
    const tools = connection.tools.map((tool) => resolveMcpTool(rows, tool.name, snapshot.scope, item.enabled));
    keys.push(...on("mcp_tool", tools));
  }
  return new Set(keys);
}

/** Whether the bindings after a proposal let the agent use something it cannot use before. */
function widensAccess(snapshot: Snapshot, after: ResolvableBinding[]): boolean {
  const before = enabledAccess(snapshot, snapshot.rows);
  return [...enabledAccess(snapshot, after)].some((key) => !before.has(key));
}

/**
 * Reviews a new access request against the live bindings. The request must
 * change something, or it is rejected as unprocessable.
 */
export async function reviewAccessRequest(deps: EditDeps, scope: EditScope, agentId: string, args: EditAccessArguments): Promise<AccessReview> {
  const review = await reviewAccess(deps, scope, agentId, args);
  if (!review.changes.length) {
    throw new StudioUnprocessableError(`the proposal matches ${review.target.agent_name}'s live access; nothing to change`);
  }
  return review;
}

/**
 * Recomputes what an access proposal asks for against the live bindings, so a
 * binding that moved since the proposal shows as a changed base.
 */
async function reviewAccess(deps: EditDeps, scope: EditScope, agentId: string, args: EditAccessArguments): Promise<AccessReview> {
  const snapshot = await loadSnapshot(deps, scope, agentId);
  const changes = parseChanges(snapshot, args);
  const after = rowsAfter(snapshot, changes);
  const live = render(snapshot, snapshot.rows, offeredToolName);
  const proposed = render(snapshot, after, offeredToolName);
  return {
    title: `Change ${snapshot.agentName}'s access`,
    target: { agent_id: snapshot.agentId, agent_name: snapshot.agentName },
    ...hashAccessTexts(live, proposed),
    storedIdHashes: hashAccessTexts(
      render(snapshot, snapshot.rows, storedToolId),
      render(snapshot, after, storedToolId),
    ),
    live,
    proposed,
    effects: accessEffects(snapshot, after, changes),
    changes,
    widens: widensAccess(snapshot, after),
  };
}

/**
 * `review` under the hashes `request` binds. A request recorded before the routine tools were named
 * `routines_*` binds the access rendered with their stored ids. Both hashes must come from one
 * rendering; otherwise the review keeps its own hashes and is stale.
 */
export function bindAccessReview(review: AccessReview, request: EditHashes): BoundAccessReview {
  const bound = [review, review.storedIdHashes].find(
    (hashes) => hashes.baseHash === request.base_hash && hashes.proposedHash === request.proposed_hash,
  );
  const { baseHash, proposedHash } = bound ?? review;
  return { ...review, baseHash, proposedHash, stale: bound === undefined };
}

/** Reviews a recorded access request again, held against the hashes it binds. */
export async function reviewRecordedAccess(
  deps: EditDeps,
  scope: EditScope,
  edit: AccessEdit,
  args: EditAccessArguments,
): Promise<BoundAccessReview> {
  return bindAccessReview(await reviewAccess(deps, scope, edit.target.agent_id, args), edit);
}

/** Writes a reviewed proposal as agent-level overlays. */
export async function applyAccess(deps: EditDeps, scope: EditScope, agentId: string, review: AccessReview): Promise<void> {
  if (!review.changes.length) {
    throw new StudioConflictError("the agent's access already matches this proposal");
  }
  const now = new Date();
  const actor = studioActor(scope, { agentId });
  for (const change of review.changes) {
    if (change.setting === "inherit") {
      await resetBinding(deps.db,
        { catalogKind: change.kind, catalogId: change.id, scope: "agent", scopeId: agentId },
        actor,
      );
      continue;
    }
    const existing = await getBinding(deps.db, {
      catalogKind: change.kind,
      catalogId: change.id,
      scope: "agent",
      scopeId: agentId,
    });
    const connectionId = change.kind === "mcp" ? (existing?.connection_id ?? null) : null;
    await writeBinding(deps.db,
      {
        bindingId: newId("bind"),
        catalogKind: change.kind,
        catalogId: change.id,
        scope: "agent",
        scopeId: agentId,
        enabled: change.setting === "on",
        connectionId,
      },
      now,
      actor,
    );
  }
}
