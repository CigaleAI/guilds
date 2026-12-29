import assert from "node:assert/strict";
import { after, before } from "node:test";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../src/app.js";
import { addAgent } from "../../src/agents/service.js";
import { listAccess } from "../../src/artifacts/access-lists.js";
import { operatorActor } from "../../src/artifacts/actors.js";
import { writeNote } from "../../src/artifacts/notes.js";
import { noteDisplayPath } from "../../src/artifacts/paths.js";
import { artifactStore, type ArtifactStore } from "../../src/artifacts/store.js";
import type { Database } from "../../src/db/client.js";
import {
  getConversationMessage,
  insertConversationMessage,
  nextConversationSeq,
  type ConversationMessageRow,
} from "../../src/db/conversations.js";
import { hiddenGuildsFor, insertGuild, setGuildOperator } from "../../src/db/guilds.js";
import { insertMember, insertOrg } from "../../src/db/orgs.js";
import { getStudioSession } from "../../src/db/studio.js";
import { insertUser } from "../../src/db/users.js";
import type { JsonObject } from "../../src/lib/json.js";
import { NotesStore } from "../../src/notes/store.js";
import { agentSchedules } from "../../src/schedules/service.js";
import { agentScripts } from "../../src/scripts/catalog.js";
import { connect } from "../../src/seed/connect.js";
import { StudioService } from "../../src/studio/index.js";
import { studioToolMap, type StudioToolCall, type StudioToolDeps } from "../../src/studio/tools.js";
import { systemActor } from "./agents.js";
import { tempDir } from "./env.js";
import { templatesRoot } from "./fixtures.js";
import { agentConfig } from "./generation.js";
import { TEST_MODEL, connectModelProvider } from "./models.js";
import { createIsolatedDatabase, dropIsolatedDatabase, uniqueDbName } from "./postgres.js";
import { userRow } from "./users.js";

// The coach past its source guild, `guild_src`. The operator administers `guild_src`, `guild_b`, and
// `guild_c`, sees `guild_view` without operating it, and does not see the private `guild_vault`;
// `guild_foreign` is in another organisation.

export const AUTH = { "X-Guilds-User": "user_operator", "X-Guilds-Org": "org_home" };
export const OTHER = "user_other";
export const READ = "studio_get_file_access";
export const SHARE = "studio_edit_file_access";
export const PROFILE = "studio_edit_agent_profile";

export let database: Database;
export let app: FastifyInstance;
export let artifacts: ArtifactStore;
export let studio: StudioService;
export let notes: NotesStore;
let toolDeps: StudioToolDeps;
/** How Studio moves a renamed agent's notes folder. */
let moveNotes: NotesStore["renameAgent"];

export const operator = operatorActor({ orgId: "org_home", actorId: "user_operator", actorName: "operator" });

/** Gives the calling test file its own database, named from `dbPrefix`, with the guilds, their agents, and the app on it. */
export function setupStudioCrossGuild(dbPrefix: string): void {
  const dbName = uniqueDbName(dbPrefix);

  before(async () => {
    database = await connect(await createIsolatedDatabase(dbName));
    const db = database.pool;
    notes = new NotesStore(tempDir("guilds-studio-cross-guild-"), templatesRoot());
    await notes.ensureSystemPrompt();
    moveNotes = (...names) => notes.renameAgent(...names);
    await connectModelProvider(db, "org_home", "deepinfra");
    artifacts = artifactStore(db, templatesRoot());
    const scripts = agentScripts(db);
    const schedules = agentSchedules(db);
    studio = new StudioService({
      db,
      artifacts,
      scripts,
      schedules,
      notes: { renameAgent: (...names) => moveNotes(...names) },
      notesSystemPath: notes.systemPath(),
    });
    app = await buildApp(database, { db, notes, artifacts, scripts, schedules, studio });
    toolDeps = {
      artifacts,
      db,
      schedules,
      drafts: studio.deps.drafts,
      preview: studio.deps.preview,
      notesSystemPath: notes.systemPath(),
    };

    const now = new Date();
    await insertUser(db, { userId: OTHER, name: "other", image: null, email: "other@example.com" }, now);
    await insertMember(db, { org_id: "org_home", user_id: OTHER, role: "member" }, now);
    await insertOrg(db, { orgId: "org_foreign", name: "Foreign", slug: "foreign", userId: OTHER }, now);
    for (const [guildId, creatorUserId, visibility, orgId] of [
      ["guild_src", "user_operator", "org", "org_home"],
      ["guild_b", "user_operator", "org", "org_home"],
      ["guild_c", "user_operator", "org", "org_home"],
      ["guild_view", OTHER, "org", "org_home"],
      ["guild_vault", OTHER, "private", "org_home"],
      ["guild_foreign", OTHER, "org", "org_foreign"],
    ] as const) {
      await insertGuild(
        db,
        { guildId, name: guildId.replace("guild_", "") + "-guild", orgId, creatorUserId, visibility, about: `About ${guildId}.` },
        now,
      );
    }
    for (const [agentId, guildId, name, orgId] of [
      ["a_src", "guild_src", "scout", "org_home"],
      ["a_b", "guild_b", "scout-b", "org_home"],
      ["a_c", "guild_c", "scout-c", "org_home"],
      ["a_view", "guild_view", "watcher", "org_home"],
      ["a_vault", "guild_vault", "keeper", "org_home"],
      ["a_foreign", "guild_foreign", "stranger", "org_foreign"],
    ] as const) {
      const config = agentConfig({ model: TEST_MODEL });
      await addAgent(
        { db, notes, artifacts },
        { agent: { agentId, guildId, name, config, focus: `Focus of ${agentId}` }, task: `Task of ${agentId}`, placement: {} },
        systemActor(orgId, { guildId, agentId }),
        now,
      );
    }
  });

  after(async () => {
    await app.close();
    await database.close();
    await dropIsolatedDatabase(dbName);
  });
}

/** Makes Studio move notes folders with `mover`, and returns what puts the previous mover back. */
export function replaceNotesMover(mover: NotesStore["renameAgent"]): () => void {
  const previous = moveNotes;
  moveNotes = mover;
  return () => {
    moveNotes = previous;
  };
}

/** One Studio session on `guild_src`: its tools called as the coach calls them, and its edits answered as the operator does. */
export class Coach {
  constructor(readonly sessionId: string) {}

  static async open(): Promise<Coach> {
    const created = await app.inject({
      method: "POST",
      url: "/api/studio/sessions",
      headers: AUTH,
      payload: { mode: "optimize", source_guild_id: "guild_src", coach_config: { model: TEST_MODEL, temperature: 0.2 } },
    });
    assert.equal(created.statusCode, 200, created.body);
    return new Coach(String(created.json().id));
  }

  /** The tool's result, committed to the session's log as the runner commits it. */
  async call(name: string, args: JsonObject): Promise<{ result: JsonObject; seq: number }> {
    const db = database.pool;
    const session = await getStudioSession(db, this.sessionId);
    assert.ok(session);
    const call: StudioToolCall = {
      session,
      user: userRow({ id: "user_operator", name: "operator" }),
      orgId: "org_home",
      sourceGuildId: "guild_src",
      hidden: await hiddenGuildsFor(db, "org_home", "user_operator"),
      generation: 1,
    };
    const tool = studioToolMap().get(name);
    assert.ok(tool, name);
    const result = await tool.handler(toolDeps, call, args);
    const seq = await nextConversationSeq(db, "studio", this.sessionId);
    const id = `call_${seq}`;
    const row = { session_id: this.sessionId, generation: 1 };
    await insertConversationMessage(
      db,
      "studio",
      {
        ...row,
        seq,
        payload: { role: "assistant", content: "", tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }] },
        metadata: { generation: 1 },
      },
      new Date(),
    );
    await insertConversationMessage(
      db,
      "studio",
      {
        ...row,
        seq: seq + 1,
        payload: { role: "tool", tool_call_id: id, content: JSON.stringify({ tool_message_seq: seq + 1, ...result }) },
        metadata: { generation: 1, tool_name: name },
      },
      new Date(),
    );
    return { result, seq: seq + 1 };
  }

  async read(name: string, args: JsonObject = {}): Promise<JsonObject> {
    return (await this.call(name, args)).result;
  }

  async focus(guildId: string | null): Promise<JsonObject> {
    return this.read("studio_focus_guild", { guild_id: guildId });
  }

  /** The seq of a proposal to change the grants `changes` names on the file at `path`. */
  async proposeShare(path: string, changes: JsonObject[]): Promise<number> {
    const access = await this.read(READ, { display_path: path });
    const { seq } = await this.call(SHARE, {
      kind: access.kind ?? null,
      file_id: access.file_id ?? null,
      base_revision: access.access_revision ?? null,
      changes,
      reason: "The other guild needs it.",
    });
    return seq;
  }

  /** The seq of a proposal to change `fields` of an agent of the focused guild. */
  async proposeProfile(guildId: string, agentId: string, fields: JsonObject): Promise<number> {
    const agent = await this.read("studio_get_focused_agent", { agent_id: agentId });
    const { seq } = await this.call(PROFILE, {
      guild_id: guildId,
      agent_id: agentId,
      base_revision: agent.revision ?? null,
      reason: "The evidence says so.",
      ...fields,
    });
    return seq;
  }

  async view(seq: number): Promise<{ status: string; stale: boolean; effects: string[]; error?: string; live: string; proposed: string }> {
    const response = await app.inject({ method: "GET", url: `/api/studio/sessions/${this.sessionId}/edits/${seq}`, headers: AUTH });
    assert.equal(response.statusCode, 200, response.body);
    return response.json();
  }

  async answer(seq: number, decision: "apply" | "decline"): Promise<{ status: number; body: string }> {
    const response = await app.inject({
      method: "POST",
      url: `/api/studio/sessions/${this.sessionId}/edits/${seq}`,
      headers: AUTH,
      payload: { decision },
    });
    return { status: response.statusCode, body: response.body };
  }

  /** Opens the session as the app does, which clears a lost focus. */
  async reopen(): Promise<void> {
    const response = await app.inject({ method: "GET", url: `/api/studio/sessions/${this.sessionId}`, headers: AUTH });
    assert.equal(response.statusCode, 200, response.body);
  }

  async message(seq: number): Promise<ConversationMessageRow> {
    const message = await getConversationMessage(database.pool, "studio", this.sessionId, seq);
    assert.ok(message);
    return message;
  }

  async lastMessage(): Promise<ConversationMessageRow> {
    return this.message((await nextConversationSeq(database.pool, "studio", this.sessionId)) - 1);
  }
}

/** A note homed in `guild_src` that it writes, and its display path and id. */
export async function sourceNote(key: string): Promise<{ id: string; path: string }> {
  const actor = operatorActor({ orgId: "org_home", actorId: "user_operator", actorName: "operator", guildId: "guild_src" });
  const { row } = await writeNote(artifacts, actor, {
    key,
    content: `Text of ${key}.\n`,
    title: key,
    startingAccess: [{ type: "guild", id: "guild_src", mode: "write" }],
  });
  return { id: row.id, path: noteDisplayPath("org_home", row.key) };
}

/** A note's rows as `type:id:mode`, whoever they name. */
export async function grantsOf(noteId: string): Promise<string[]> {
  const entries = await listAccess(artifacts, operator, { kind: "note", id: noteId });
  return entries.map((entry) => `${entry.type}:${entry.id}:${entry.mode}`).sort();
}

/** Runs `work` while the operator's role on `guildId` is `role`, and makes them its admin again. */
export async function withRole(guildId: string, role: "operator" | null, work: () => Promise<void>): Promise<void> {
  await setGuildOperator(database.pool, { guild_id: guildId, user_id: OTHER, role: "admin" }, new Date());
  await setGuildOperator(database.pool, { guild_id: guildId, user_id: "user_operator", role }, new Date());
  try {
    await work();
  } finally {
    await setGuildOperator(database.pool, { guild_id: guildId, user_id: "user_operator", role: "admin" }, new Date());
  }
}
