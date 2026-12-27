import assert from "node:assert/strict";
import { test } from "node:test";
import { writeBinding } from "../../src/access/bindings.js";
import { addAgent } from "../../src/agents/service.js";
import { buildApp } from "../../src/app.js";
import { artifactStore } from "../../src/artifacts/store.js";
import { NO_HIDDEN_GUILDS } from "../../src/artifacts/types.js";
import { getMcpServerBySlug } from "../../src/connectors/servers.js";
import { listBindingsCovering, type BindingRow } from "../../src/db/bindings.js";
import { getConversationMessage, insertConversationMessage, nextConversationSeq } from "../../src/db/conversations.js";
import { insertGuild } from "../../src/db/guilds.js";
import { connectMcp, storeMcpToolListing } from "../../src/db/mcp.js";
import { getStudioSession } from "../../src/db/studio.js";
import { newId } from "../../src/lib/ids.js";
import { NotesStore } from "../../src/notes/store.js";
import { agentSchedules } from "../../src/schedules/service.js";
import { agentScripts } from "../../src/scripts/catalog.js";
import { connect } from "../../src/seed/connect.js";
import { studioEditAccess } from "../../src/studio/access-tools.js";
import type { EditAccessArguments } from "../../src/studio/edit-arguments.js";
import { parseEditWidget, type AccessChange, type StudioEditWidget } from "../../src/studio/edit-request.js";
import type { StudioEditView } from "../../src/studio/edits.js";
import { StudioService } from "../../src/studio/index.js";
import type { ToolRow } from "../../src/studio/tool-usage.js";
import {
  PRE_UPGRADE_ROUTINE_PROPOSAL,
  PRE_UPGRADE_WAKE_PROPOSAL,
  type RecordedAccessProposal,
} from "../fixtures/pre-upgrade-access-proposals.js";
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

/** `proposal` stored with the base hash of `base` and the proposed hash of `proposed`. */
function boundBy(
  proposal: RecordedAccessProposal,
  base: RecordedAccessProposal,
  proposed: RecordedAccessProposal,
): RecordedAccessProposal {
  const { base_hash } = base.widget.edit;
  const { proposed_hash } = proposed.widget.edit;
  return { ...proposal, widget: { ...proposal.widget, edit: { ...proposal.widget.edit, base_hash, proposed_hash } } };
}

type ProposalBox = Awaited<ReturnType<typeof openProposalBox>>;

/**
 * A box with one agent, whose guild turns `schedule_delete` off and which is offered one Notion tool,
 * and a Studio session on its guild. The hashes in test/fixtures/pre-upgrade-access-proposals.ts bind
 * this seed.
 */
async function openProposalBox() {
  const dbName = uniqueDbName("agent_platform_studio_routine_proposals");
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
  const now = new Date();
  const actor = systemActor("org_home", { guildId: "guild_rp", agentId: "a_rp" });
  await insertGuild(db, { guildId: "guild_rp", name: "proposals-guild", orgId: "org_home" }, now);
  await addAgent(
    { db, notes, artifacts },
    { agent: { agentId: "a_rp", guildId: "guild_rp", name: "archivist", config: CONFIG, focus: "File" }, task: "File", placement: {} },
    actor,
    now,
  );

  /** Turns the native tool stored under `catalogId` off for the whole guild. */
  const turnOffForGuild = (catalogId: string) =>
    writeBinding(
      db,
      {
        bindingId: newId("bind"),
        catalogKind: "native_tool",
        catalogId,
        scope: "guild",
        scopeId: "guild_rp",
        enabled: false,
        connectionId: null,
      },
      new Date(),
      actor,
    );
  await turnOffForGuild("schedule_delete");

  const server = await getMcpServerBySlug(db, "notion");
  assert.ok(server, "seeded Notion catalog row");
  const connection = await connectMcp(
    db,
    {
      connectionId: newId("conn"),
      bindingId: newId("bind"),
      serverId: server.id,
      ownerScope: "org",
      ownerId: "org_home",
      ciphertext: Buffer.from("unused"),
      nonce: Buffer.from("unused"),
      status: "connected",
    },
    now,
  );
  await storeMcpToolListing(
    db,
    connection.id,
    { tools: [{ remote_name: "schedule_delete", namespaced_name: "notion_schedule_delete", description: "Delete", input_schema: { type: "object" } }], startOff: null },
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

  /** What this build answers a coach that sets the tool `name`, with the call's arguments. */
  const proposeAccess = async (name: string, setting: "on" | "off"): Promise<RecordedAccessProposal> => {
    const session = await getStudioSession(db, sessionId);
    assert.ok(session);
    const args: EditAccessArguments = { agent_id: "archivist", native_tools: { [name]: setting }, reason: "Its Task needs it." };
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
    return { args, widget };
  };

  /** Stores a proposal in the session as its call and the tool message that answers it; the seq of that message. */
  const storeProposal = async ({ args, widget }: RecordedAccessProposal): Promise<number> => {
    const seq = await nextConversationSeq(db, "studio", sessionId);
    const id = `call_${seq}`;
    const call = { id, type: "function", function: { name: "studio_edit_access", arguments: JSON.stringify(args) } };
    await insertConversationMessage(
      db,
      "studio",
      { session_id: sessionId, seq, generation: 1, payload: { role: "assistant", content: "", tool_calls: [call] }, metadata: { generation: 1 } },
      new Date(),
    );
    const content = JSON.stringify({ tool_message_seq: seq + 1, ...widget });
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
  const viewProposal = async (seq: number): Promise<StudioEditView> => {
    const viewed = await app.inject({ method: "GET", url: `${sessionUrl}/edits/${seq}`, headers: AUTH });
    assert.equal(viewed.statusCode, 200, viewed.body);
    return viewed.json();
  };
  const apply = (seq: number) =>
    app.inject({ method: "POST", url: `${sessionUrl}/edits/${seq}`, headers: AUTH, payload: { decision: "apply" } });
  const listedTools = async (): Promise<ToolRow[]> => {
    const tools = await app.inject({ method: "GET", url: `${sessionUrl}/tools?hours=24`, headers: AUTH });
    assert.equal(tools.statusCode, 200, tools.body);
    return tools.json().tools;
  };
  const bindings = (): Promise<BindingRow[]> => listBindingsCovering(db, { orgId: "org_home", guildId: "guild_rp", agentId: "a_rp" });
  /** The bindings set on the agent itself, each as its catalog id and whether it is on. */
  const agentBindings = async () =>
    (await bindings()).filter((row) => row.scope === "agent").map((row) => [row.catalog_id, row.enabled]);
  const close = async () => {
    await app.close();
    await database.close();
    await dropIsolatedDatabase(dbName);
  };
  return {
    turnOffForGuild,
    proposeAccess,
    storeProposal,
    storedContent,
    shownContent,
    viewProposal,
    apply,
    listedTools,
    bindings,
    agentBindings,
    close,
  };
}

/** Runs `body` on a box of its own, dropped afterwards. */
function testOnBox(name: string, body: (box: ProposalBox) => Promise<void>): void {
  test(name, { timeout: 60_000 }, async () => {
    const box = await openProposalBox();
    try {
      await body(box);
    } finally {
      await box.close();
    }
  });
}

/** Asserts that the proposal at `seq` shows as stale, and that applying it is refused and writes nothing. */
async function assertStaleAndRefused(box: ProposalBox, seq: number): Promise<void> {
  const before = await box.bindings();
  const view = await box.viewProposal(seq);
  assert.equal(view.stale, true);
  assert.equal(view.error, undefined, "the diff still renders");
  assert.ok(view.live && view.proposed);
  const refused = await box.apply(seq);
  assert.equal(refused.statusCode, 409, refused.body);
  assert.deepEqual(await box.bindings(), before);
  assert.equal((await box.viewProposal(seq)).status, "pending");
}

const ALIASED: AccessChange = { kind: "native_tool", id: "schedule_delete", label: "schedule_delete", setting: "on" };
const OFFERED: AccessChange = { ...ALIASED, id: "routines_delete", label: "routines_delete" };

testOnBox("an open routine access proposal shows the offered name and applies to the tool's one binding", async (box) => {
  const { args, widget } = await box.proposeAccess("schedule_delete", "on");
  const seq = await box.storeProposal({ args, widget: storedUnder(widget, "schedule_delete") });
  const stored = await box.storedContent(seq);
  assert.deepEqual(changesOf(stored), [ALIASED]);

  assert.deepEqual(changesOf(await box.shownContent(seq)), [OFFERED]);
  const view = await box.viewProposal(seq);
  assert.equal(view.status, "pending");
  assert.ok(view.edit.kind === "access");
  assert.deepEqual(view.edit.changes, [OFFERED]);
  assert.equal(await box.storedContent(seq), stored, "reading a proposal does not rewrite it");

  const applied = await box.apply(seq);
  assert.equal(applied.statusCode, 200, applied.body);
  assert.deepEqual(applied.json().edit.changes, [ALIASED]);
  assert.deepEqual(await box.agentBindings(), [["schedule_delete", true]]);
  assert.equal(await box.storedContent(seq), stored, "applying a proposal does not rewrite it");
  assert.equal(await box.shownContent(seq), stored, "a decided proposal is shown as stored");

  const names = (await box.listedTools()).map((tool) => tool.name);
  assert.equal(names.filter((name) => name === "routines_delete").length, 1);
  assert.deepEqual(names.filter((name) => name.startsWith("schedule_")), []);

  const offeredSeq = await box.storeProposal(await box.proposeAccess("routines_delete", "off"));
  assert.equal(await box.shownContent(offeredSeq), await box.storedContent(offeredSeq));
  const offeredApplied = await box.apply(offeredSeq);
  assert.equal(offeredApplied.statusCode, 200, offeredApplied.body);
  assert.deepEqual(await box.agentBindings(), [["schedule_delete", false]]);
});

testOnBox("a pre-upgrade routine proposal is not stale and applies to the tool's one binding", async (box) => {
  const seq = await box.storeProposal(PRE_UPGRADE_ROUTINE_PROPOSAL);
  const stored = await box.storedContent(seq);
  assert.deepEqual(changesOf(await box.shownContent(seq)), [OFFERED]);
  const view = await box.viewProposal(seq);
  assert.equal(view.stale, false);
  assert.match(String(view.live), /^- routines_delete: off$/m);
  assert.match(String(view.proposed), /^- routines_delete: on, set on this agent$/m);
  assert.doesNotMatch(`${view.live}\n${view.proposed}`, /^- schedule_/m);
  assert.match(String(view.live), /^ {2}- notion_schedule_delete: on, changes data$/m);

  const applied = await box.apply(seq);
  assert.equal(applied.statusCode, 200, applied.body);
  assert.deepEqual(await box.agentBindings(), [["schedule_delete", true]]);
  assert.equal(await box.storedContent(seq), stored, "applying a proposal does not rewrite it");
  const listed = (await box.listedTools()).filter((tool) => ["routines_delete", "schedule_delete"].includes(tool.name));
  assert.deepEqual(listed.map((tool) => [tool.name, tool.offered_to]), [["routines_delete", ["a_rp"]]]);
});

testOnBox("a pre-upgrade proposal for another tool is not stale and writes only its change", async (box) => {
  const seq = await box.storeProposal(PRE_UPGRADE_WAKE_PROPOSAL);
  assert.equal((await box.viewProposal(seq)).stale, false);
  const applied = await box.apply(seq);
  assert.equal(applied.statusCode, 200, applied.body);
  assert.deepEqual(await box.agentBindings(), [["wake_after", false]]);
});

testOnBox("a current proposal binds the offered names, is not stale, and applies", async (box) => {
  const proposal = await box.proposeAccess("routines_delete", "on");
  assert.notEqual(proposal.widget.edit.base_hash, PRE_UPGRADE_ROUTINE_PROPOSAL.widget.edit.base_hash);
  assert.notEqual(proposal.widget.edit.proposed_hash, PRE_UPGRADE_ROUTINE_PROPOSAL.widget.edit.proposed_hash);
  const seq = await box.storeProposal(proposal);
  assert.equal((await box.viewProposal(seq)).stale, false);
  const applied = await box.apply(seq);
  assert.equal(applied.statusCode, 200, applied.body);
  assert.deepEqual(await box.agentBindings(), [["schedule_delete", true]]);
});

testOnBox("a pre-upgrade or current proposal is stale once a live binding changed", async (box) => {
  const preUpgrade = await box.storeProposal(PRE_UPGRADE_ROUTINE_PROPOSAL);
  const current = await box.storeProposal(await box.proposeAccess("routines_delete", "on"));
  await box.turnOffForGuild("schedule_list");
  await assertStaleAndRefused(box, preUpgrade);
  await assertStaleAndRefused(box, current);
});

testOnBox("a pre-upgrade or current proposal is stale when its proposed access is another one", async (box) => {
  const routine = await box.proposeAccess("routines_delete", "on");
  const wake = await box.proposeAccess("wake_after", "off");
  await assertStaleAndRefused(
    box,
    await box.storeProposal(boundBy(PRE_UPGRADE_ROUTINE_PROPOSAL, PRE_UPGRADE_ROUTINE_PROPOSAL, PRE_UPGRADE_WAKE_PROPOSAL)),
  );
  await assertStaleAndRefused(box, await box.storeProposal(boundBy(routine, routine, wake)));
});

testOnBox("a proposal is stale when its hashes come from two renderings", async (box) => {
  const current = await box.proposeAccess("schedule_delete", "on");
  const preUpgrade = PRE_UPGRADE_ROUTINE_PROPOSAL;
  await assertStaleAndRefused(box, await box.storeProposal(boundBy(preUpgrade, preUpgrade, current)));
  await assertStaleAndRefused(box, await box.storeProposal(boundBy(preUpgrade, current, preUpgrade)));
});
