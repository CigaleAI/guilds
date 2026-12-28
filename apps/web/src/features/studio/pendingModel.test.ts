import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  ConversationMessageMetadata,
  LoginAnswer,
  StudioDraft,
  StudioMessage,
} from "../../api/types/studio";
import { isTurnReady } from "../coach/decisions";
import { countOpen, draftHead, turnProposals } from "./pendingModel";

function message(
  seq: number,
  payload: StudioMessage["payload"],
  metadata: ConversationMessageMetadata | null = null,
): StudioMessage {
  return {
    id: seq,
    session_id: "stu_1",
    seq,
    generation: 1,
    payload,
    metadata,
    cost_usd: null,
    created_at: "2026-10-19T10:00:00Z",
  };
}

const tool = (
  seq: number,
  body: Record<string, unknown>,
  metadata: ConversationMessageMetadata | null = null,
) => message(seq, { role: "tool", tool_call_id: "c1", content: JSON.stringify(body) }, metadata);

const user = (seq: number) => message(seq, { role: "user", content: "go" });

const edit = (
  seq: number,
  edit: Record<string, unknown>,
  metadata: ConversationMessageMetadata | null = null,
) => tool(seq, { widget: "studio_edit_request", edit }, metadata);

const login = (seq: number, metadata: ConversationMessageMetadata | null = null) =>
  tool(
    seq,
    {
      widget: "studio_connection_access",
      connection: { id: "conn_1", server: { slug: "notion" } },
    },
    metadata,
  );

const draftRequest = (seq: number, draftId: string) =>
  tool(seq, {
    widget: "studio_task_draft",
    agent: { id: "a_1", name: "wallet" },
    draft_id: draftId,
  });

function draft(id: string, overrides: Partial<StudioDraft> = {}): StudioDraft {
  return {
    id,
    session_id: "stu_1",
    target_agent_id: "a_1",
    target_snapshot: { name: "wallet" },
    base_version: 3,
    base_content: "",
    proposed_content: "",
    rationale: "",
    risks: [],
    status: "draft",
    draft_number: 1,
    supersedes_draft_id: null,
    created_message_seq: 5,
    created_at: "2026-10-19T10:00:00Z",
    published_resource_version: null,
    size_delta_bytes: 0,
    large_deletion: false,
    ...overrides,
  };
}

test("only the requests after the operator's last message are waiting", () => {
  const proposals = turnProposals(
    [
      edit(2, { kind: "memory", target: { agent_id: "a_1" } }),
      user(3),
      edit(5, { kind: "memory", target: { agent_id: "a_1" } }),
    ],
    [],
    [],
  );
  assert.deepEqual(
    proposals.map((proposal) => [proposal.seq, proposal.state]),
    [[5, "open"]],
  );
  assert.deepEqual(turnProposals([edit(2, { kind: "memory" }), user(3)], [], []), []);
});

test("an edit is open until it is applied or declined, and lands where it changes", () => {
  const proposals = turnProposals(
    [
      edit(
        4,
        { kind: "memory", target: { agent_id: "a_1", agent_name: "wallet" } },
        { edit_status: "applied" },
      ),
      edit(
        5,
        { kind: "routine", target: { agent_id: "a_1", schedule_id: "s_1" } },
        { edit_status: "declined" },
      ),
      edit(6, { kind: "note", target: { display_path: "org/o/a.md" } }),
      edit(7, { kind: "collection", target: { collection_id: "col_1", name: "leads" } }),
      edit(8, { kind: "access", target: { agent_id: "a_1" }, widens: true }),
      edit(9, { kind: "guild", fields: ["about"] }),
      edit(10, { kind: "memory" }),
    ],
    [],
    [],
  );
  assert.deepEqual(
    proposals.map((proposal) => [proposal.state, proposal.outcome?.accepted ?? null]),
    [
      ["decided", true],
      ["decided", false],
      ["open", null],
      ["open", null],
      ["open", null],
      ["open", null],
      ["open", null],
    ],
  );
  assert.deepEqual(
    proposals.map((proposal) => proposal.location),
    [
      { section: "agents", agent: "a_1", tab: "memory" },
      { section: "agents", agent: "a_1", tab: "routines", item: "s_1" },
      { section: "state", tab: "list", kind: "note", item: "org/o/a.md" },
      { section: "state", tab: "list", kind: "table", item: "col_1" },
      { section: "tools" },
      { section: "guild" },
      { section: "agents" },
    ],
  );
  assert.deepEqual(
    proposals.map((proposal) => proposal.alone),
    [false, false, false, false, true, false, false],
  );
  assert.equal(proposals[4]?.agentId, "a_1");
});

test("a note or table without a target opens the list", () => {
  const [note, table] = turnProposals(
    [edit(4, { kind: "note" }), edit(5, { kind: "collection" })],
    [],
    [],
  );
  assert.deepEqual(note?.location, { section: "state", tab: "list", kind: "note" });
  assert.deepEqual(table?.location, { section: "state", tab: "list", kind: "table" });
});

test("a login is granted by its answer or by the Logins popover, and is decided alone", () => {
  const [open, granted, declined, popover] = [
    turnProposals([login(4)], [], [])[0],
    turnProposals([login(4, { access_status: "granted" })], [], [])[0],
    turnProposals([login(4, { access_status: "declined" })], [], [])[0],
    turnProposals([login(4)], [], ["conn_1"])[0],
  ];
  assert.equal(open?.state, "open");
  assert.equal(open?.alone, true);
  assert.equal(open?.place, "logins");
  assert.equal(open?.location, null);
  assert.equal(granted?.outcome?.accepted, true);
  assert.equal(declined?.outcome?.accepted, false);
  assert.equal(popover?.outcome?.accepted, true);
});

const notionLogin = (seq: number, status: LoginAnswer | null) =>
  tool(
    seq,
    {
      widget: "studio_connection_access",
      version: 2,
      connection: { id: "conn_1", server: { display_name: "Notion" } },
    },
    status && {
      notion_access: { version: 2, status, decided_by_user_id: null, decided_at: null },
    },
  );

test("a request to read Notion waits whatever the session was granted, and one that expired waits no more", () => {
  const [waiting] = turnProposals([notionLogin(4, null)], [], ["conn_1"]);
  assert.equal(waiting?.state, "open");
  assert.equal(waiting?.login, null);

  const expired = turnProposals([notionLogin(4, "expired")], [], []);
  assert.equal(expired[0]?.state, "decided");
  assert.equal(expired[0]?.login, "expired");
  assert.equal(expired[0]?.outcome?.accepted, false);
  assert.equal(turnProposals([notionLogin(4, "granted")], [], [])[0]?.outcome?.accepted, true);
  assert.equal(turnProposals([notionLogin(4, "withdrawn")], [], [])[0]?.outcome?.accepted, false);
});

test("a draft's head follows the operator's edits, not a later coach draft", () => {
  const drafts = [
    draft("d1", { status: "superseded" }),
    draft("d2", { draft_number: 2, supersedes_draft_id: "d1" }),
    draft("d3", { draft_number: 3, supersedes_draft_id: "d2", created_message_seq: 9 }),
  ];
  assert.equal(draftHead(drafts, "d1")?.id, "d2");
  assert.equal(draftHead(drafts, "d3")?.id, "d3");
  assert.equal(draftHead(drafts, "missing"), null);
  assert.equal(
    draftHead(
      [
        draft("d4", { created_message_seq: null }),
        draft("d5", { created_message_seq: null, draft_number: 2 }),
      ],
      "d4",
    )?.id,
    "d4",
  );
});

test("a draft is open until published or discarded; one the coach replaced needs no answer", () => {
  const state = (drafts: StudioDraft[]) => turnProposals([draftRequest(5, "d1")], drafts, [])[0];
  assert.equal(state([])?.state, "open");
  assert.equal(state([draft("d1", { status: "conflicted" })])?.state, "open");
  assert.equal(state([draft("d1", { status: "superseded" })])?.state, "replaced");
  assert.equal(state([draft("d1", { status: "discarded" })])?.outcome?.accepted, false);
  assert.equal(state([draft("d1", { status: "published" })])?.outcome?.accepted, true);
  assert.equal(
    state([
      draft("d1", { status: "superseded" }),
      draft("d2", { status: "unchanged", draft_number: 2 }),
    ])?.outcome?.accepted,
    true,
  );
  const open = state([draft("d1")]);
  assert.deepEqual(open?.location, { section: "agents", agent: "a_1", tab: "draft" });
  assert.equal(open?.label, "wallet · Task draft");
  assert.equal(open?.draft?.id, "d1");
});

test("a turn of accepted and declined requests is ready, a replaced draft aside", () => {
  const drafts = [
    draft("d1", { status: "superseded" }),
    draft("d2", { created_message_seq: 6, status: "published" }),
  ];
  const settled = turnProposals(
    [draftRequest(5, "d1"), draftRequest(6, "d2"), edit(7, {}, { edit_status: "declined" })],
    drafts,
    [],
  );
  assert.deepEqual(
    settled.map((proposal) => [proposal.state, proposal.outcome?.accepted ?? null]),
    [
      ["replaced", null],
      ["decided", true],
      ["decided", false],
    ],
  );
  assert.equal(isTurnReady(settled), true);
  assert.equal(isTurnReady(turnProposals([draftRequest(5, "d1")], drafts, [])), false);
});

test("a turn with a request still open is not ready", () => {
  const waiting = turnProposals([edit(4, {}, { edit_status: "applied" }), login(5)], [], []);
  assert.equal(isTurnReady(waiting), false);
});

test("a turn the operator wrote after has nothing waiting and is not ready", () => {
  const continued = turnProposals([edit(4, {}, { edit_status: "applied" }), user(5)], [], []);
  assert.deepEqual(continued, []);
  assert.equal(isTurnReady(continued), false);
});

test("open requests are counted per key, leaving the decided and keyless out", () => {
  const proposals = turnProposals(
    [
      edit(4, { kind: "memory", target: { agent_id: "a_1" } }),
      edit(5, { kind: "routine", target: { agent_id: "a_1" } }),
      edit(6, { kind: "memory", target: { agent_id: "a_2" } }, { edit_status: "applied" }),
      edit(7, { kind: "guild" }),
    ],
    [],
    [],
  );
  assert.deepEqual(
    countOpen(proposals, (proposal) => proposal.place),
    { agents: 2, guild: 1 },
  );
  assert.deepEqual(
    countOpen(proposals, (proposal) => proposal.agentId),
    { a_1: 2 },
  );
});

const notionWrite = (seq: number, state: string) =>
  tool(seq, {
    widget: "notion_write_proposal",
    version: 1,
    await_operator: true,
    surface: "studio",
    session_id: "stu_1",
    seq,
    connection: {
      id: "conn_1",
      server: { id: "mcp_notion", slug: "notion", display_name: "Notion" },
      owner_scope: "org",
      account_hint: null,
      status: "connected",
    },
    write: { operation: "append", target_id: "11111111222233334444555555555555", content: "More" },
    reason: "Keep the plan.",
    state,
    decided_at: null,
    outcome: null,
  });

test("a Notion write is decided on its own, even with read access to its login granted", () => {
  const [proposal] = turnProposals([notionWrite(5, "pending")], [], ["conn_1"]);
  assert.equal(proposal?.state, "open");
  assert.equal(proposal?.alone, true);
  assert.equal(proposal?.place, "notion");
});

test("a Notion write being sent is no longer open, and holds the turn until it ends", () => {
  const sending = turnProposals([notionWrite(5, "approved_sending")], [], []);
  assert.equal(sending[0]?.state, "sending");
  assert.equal(isTurnReady(sending), false);
  for (const state of ["succeeded", "failed", "uncertain", "declined", "expired"]) {
    assert.equal(isTurnReady(turnProposals([notionWrite(5, state)], [], [])), true, state);
  }
});
