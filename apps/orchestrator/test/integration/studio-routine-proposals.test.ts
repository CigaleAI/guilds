import assert from "node:assert/strict";
import { after, test } from "node:test";
import { addAgent } from "../../src/agents/service.js";
import { buildApp } from "../../src/app.js";
import { artifactStore } from "../../src/artifacts/store.js";
import { NO_HIDDEN_GUILDS } from "../../src/artifacts/types.js";
import { listBindingsCovering } from "../../src/db/bindings.js";
import { getConversationMessage, insertConversationMessage, nextConversationSeq } from "../../src/db/conversations.js";
import { insertGuild } from "../../src/db/guilds.js";
import { getStudioSession } from "../../src/db/studio.js";
import { NotesStore } from "../../src/notes/store.js";
import { agentSchedules } from "../../src/schedules/service.js";
import { agentScripts } from "../../src/scripts/catalog.js";
import { connect } from "../../src/seed/connect.js";
import { studioEditAccess } from "../../src/studio/access-tools.js";
import { parseEditWidget, type AccessChange, type StudioEditWidget } from "../../src/studio/edit-request.js";
import { StudioService } from "../../src/studio/index.js";
import { systemActor } from "../helpers/agents.js";
import { tempDir } from "../helpers/env.js";
import { templatesRoot } from "../helpers/fixtures.js";
import { agentConfig } from "../helpers/generation.js";
import { TEST_MODEL, connectModelProvider } from "../helpers/models.js";
import { createIsolatedDatabase, dropIsolatedDatabase, uniqueDbName } from "../helpers/postgres.js";
import { userRow } from "../helpers/users.js";

const AUTH = { "X-Guilds-User": "user_operator", "X-Guilds-Org": "org_home" };

const CONFIG = agentConfig({
  model: TEST_MODEL,
  temperature: 1,
  max_tokens: 8192,
  max_steps: 30,
  max_tool_calls: 50,
  max_input_tokens: 100000,
  browser: false,
});

const dbName = uniqueDbName("agent_platform_studio_routine_proposals");

after(async () => {
  await dropIsolatedDatabase(dbName);
});

/** The native tool changes of the access proposal a tool message's content holds. */
function changesOf(content: string): AccessChange[] {
  const edit = parseEditWidget(content)?.edit;
  assert.ok(edit?.kind === "access", content);
  return edit.changes;
}

/** `widget` with its access changes stored under `name`. */
function storedUnder(widget: StudioEditWidget, name: string): StudioEditWidget {
  assert.ok(widget.edit.kind === "access");
  const changes = widget.edit.changes.map((change) => ({ ...change, id: name, label: name }));
  return { ...widget, edit: { ...widget.edit, changes } };
}

test("an open routine access proposal shows the offered name and applies to the tool's one binding", { timeout: 60_000 }, async () => {
  const database = await connect(await createIsolatedDatabase(dbName));
  const notes = new NotesStore(tempDir("guilds-studio-routine-proposals-"), templatesRoot());
  await notes.ensureSystemPrompt();
  const db = database.pool;
  await connectModelProvider(db, "org_home", "deepinfra");
  const artifacts = artifactStore(db, templatesRoot());
  const scripts = agentScripts(db);
  const schedules = agentSchedules(db);
  const studio = new StudioService({ db, artifacts, scripts, schedules, notesSystemPath: notes.systemPath() });
  const app = await buildApp(database, { db, notes, artifacts, scripts, schedules, studio });
  try {
    const now = new Date();
    await insertGuild(db, { guildId: "guild_rp", name: "proposals-guild", orgId: "org_home" }, now);
    await addAgent(
      { db, notes, artifacts },
      { agent: { agentId: "a_rp", guildId: "guild_rp", name: "archivist", config: CONFIG, focus: "File" }, task: "File", placement: {} },
      systemActor("org_home", { guildId: "guild_rp", agentId: "a_rp" }),
      now,
    );
    const created = await app.inject({
      method: "POST",
      url: "/api/studio/sessions",
      headers: AUTH,
      payload: { mode: "optimize", source_guild_id: "guild_rp", coach_config: { model: TEST_MODEL, temperature: 0.2 } },
    });
    assert.equal(created.statusCode, 200, created.body);
    const sessionId: string = created.json().id;
    const sessionUrl = `/api/studio/sessions/${sessionId}`;

    /**
     * Stores a proposal to set the tool `name`, named so in its call and its widget and bound by hash
     * to the agent's access as this build reads it; the seq of its message.
     */
    const commitProposal = async (name: string, setting: "on" | "off"): Promise<number> => {
      const session = await getStudioSession(db, sessionId);
      assert.ok(session);
      const args = { agent_id: "archivist", native_tools: { [name]: setting }, reason: "Its Task needs it." };
      const proposed = await studioEditAccess.handler(
        { artifacts, db, schedules, drafts: studio.deps.drafts, preview: studio.deps.preview, notesSystemPath: notes.systemPath() },
        {
          session,
          user: userRow({ id: "user_operator", name: "operator" }),
          orgId: "org_home",
          sourceGuildId: "guild_rp",
          hidden: NO_HIDDEN_GUILDS,
          generation: 1,
        },
        args,
      );
      const widget = parseEditWidget(JSON.stringify(proposed));
      assert.ok(widget);
      const seq = await nextConversationSeq(db, "studio", sessionId);
      const id = `call_${seq}`;
      const call = { id, type: "function", function: { name: "studio_edit_access", arguments: JSON.stringify(args) } };
      await insertConversationMessage(
        db,
        "studio",
        { session_id: sessionId, seq, generation: 1, payload: { role: "assistant", content: "", tool_calls: [call] }, metadata: { generation: 1 } },
        new Date(),
      );
      const content = JSON.stringify({ tool_message_seq: seq + 1, ...storedUnder(widget, name) });
      await insertConversationMessage(
        db,
        "studio",
        {
          session_id: sessionId,
          seq: seq + 1,
          generation: 1,
          payload: { role: "tool", tool_call_id: id, content },
          metadata: { generation: 1, tool_name: "studio_edit_access" },
        },
        new Date(),
      );
      return seq + 1;
    };
    const storedContent = async (seq: number): Promise<string> => {
      const payload = (await getConversationMessage(db, "studio", sessionId, seq))?.payload;
      assert.ok(payload?.role === "tool");
      return payload.content;
    };
    const shownContent = async (seq: number): Promise<string> => {
      const listed = await app.inject({ method: "GET", url: `${sessionUrl}/messages`, headers: AUTH });
      assert.equal(listed.statusCode, 200, listed.body);
      const rows: Array<{ seq: number; payload: { content: string } }> = listed.json();
      const row = rows.find((item) => item.seq === seq);
      assert.ok(row);
      return row.payload.content;
    };
    const apply = (seq: number) =>
      app.inject({ method: "POST", url: `${sessionUrl}/edits/${seq}`, headers: AUTH, payload: { decision: "apply" } });
    const routineDeleteBindings = async () =>
      (await listBindingsCovering(db, { agentId: "a_rp" }))
        .filter((row) => row.scope === "agent" && ["schedule_delete", "routines_delete"].includes(row.catalog_id))
        .map((row) => [row.catalog_id, row.enabled]);

    const aliased: AccessChange = { kind: "native_tool", id: "schedule_delete", label: "schedule_delete", setting: "on" };
    const offered: AccessChange = { ...aliased, id: "routines_delete", label: "routines_delete" };
    const seq = await commitProposal("schedule_delete", "on");
    const stored = await storedContent(seq);
    assert.deepEqual(changesOf(stored), [aliased]);

    assert.deepEqual(changesOf(await shownContent(seq)), [offered]);
    const viewed = await app.inject({ method: "GET", url: `${sessionUrl}/edits/${seq}`, headers: AUTH });
    assert.equal(viewed.statusCode, 200, viewed.body);
    assert.equal(viewed.json().status, "pending");
    assert.deepEqual(viewed.json().edit.changes, [offered]);
    assert.equal(await storedContent(seq), stored, "reading a proposal does not rewrite it");

    const applied = await apply(seq);
    assert.equal(applied.statusCode, 200, applied.body);
    assert.deepEqual(applied.json().edit.changes, [aliased]);
    assert.deepEqual(await routineDeleteBindings(), [["schedule_delete", true]]);
    assert.equal(await storedContent(seq), stored, "applying a proposal does not rewrite it");
    assert.equal(await shownContent(seq), stored, "a decided proposal is shown as stored");

    const tools = await app.inject({ method: "GET", url: `${sessionUrl}/tools?hours=24`, headers: AUTH });
    assert.equal(tools.statusCode, 200, tools.body);
    const listedTools: Array<{ name: string }> = tools.json().tools;
    const names = listedTools.map((tool) => tool.name);
    assert.equal(names.filter((name) => name === "routines_delete").length, 1);
    assert.deepEqual(names.filter((name) => name.startsWith("schedule_")), []);

    const offeredSeq = await commitProposal("routines_delete", "off");
    assert.equal(await shownContent(offeredSeq), await storedContent(offeredSeq));
    const offeredApplied = await apply(offeredSeq);
    assert.equal(offeredApplied.statusCode, 200, offeredApplied.body);
    assert.deepEqual(await routineDeleteBindings(), [["schedule_delete", false]]);
  } finally {
    await app.close();
    await database.close();
  }
});
