import assert from "node:assert/strict";
import { test } from "node:test";
import type { StudioDraft, StudioSession } from "../../api/types/studio";
import {
  toolMessage,
  withCoachPage,
  type CoachPage,
  type CoachServer,
} from "../coach/coachFixtures";
import type { Approvals } from "./approvals";

const sessionPath = "/api/studio/sessions/s_1";
const messagesPath = `${sessionPath}/messages`;
const draftsPath = `${sessionPath}/drafts`;

const session: StudioSession = {
  id: "s_1",
  org_id: "o_1",
  mode: "optimize",
  status: "active",
  blocked_reason: null,
  generation_state: "idle",
  generation_number: 1,
  source_guild_id: "g_1",
  source_guild: null,
  selected_target_agent_id: null,
  parent_session_id: null,
  granted_connection_ids: [],
  coach: {
    model: "m",
    temperature: 0,
    max_tokens: 1,
    max_steps: 1,
    max_tool_calls: 1,
    max_input_tokens: 1,
  },
  created_by_name: "Ada",
  created_at: "2026-10-19T10:00:00Z",
  updated_at: "2026-10-19T10:00:00Z",
  archived_at: null,
};

const draft = (status: StudioDraft["status"]): StudioDraft => ({
  id: "d1",
  session_id: "s_1",
  target_agent_id: "a_1",
  target_snapshot: { name: "wallet" },
  base_version: 3,
  base_content: "",
  proposed_content: "",
  rationale: "",
  risks: [],
  status,
  draft_number: 1,
  supersedes_draft_id: null,
  created_message_seq: 5,
  created_at: "2026-10-19T10:00:00Z",
  published_resource_version: null,
  size_delta_bytes: 0,
  large_deletion: false,
});

const draftRequest = toolMessage(5, {
  widget: "studio_task_draft",
  agent: { id: "a_1", name: "wallet" },
  draft_id: "d1",
});

const loginRequest = toolMessage(5, {
  widget: "studio_connection_access",
  connection: { id: "conn_1", server: { slug: "github" } },
});

function studioServer(
  message: typeof draftRequest,
  drafts: StudioDraft[],
  held: string[] = [],
): CoachServer {
  return {
    replies: {
      [sessionPath]: () => Response.json(session),
      [messagesPath]: () => Response.json([message]),
      [draftsPath]: () => Response.json(drafts),
      [`POST ${messagesPath}`]: () => Response.json(session),
    },
    held: new Set(held),
  };
}

/** Opens a session's approvals over the queries the workspace reads them from. */
function withApprovals(
  server: CoachServer,
  check: (page: CoachPage, approvals: () => Approvals) => Promise<void>,
): Promise<void> {
  const shown: { approvals?: Approvals } = {};
  const loadView = async () => {
    const queries = await import("../../api/queries/studio");
    const { useApprovalInputsRead, useApprovals } = await import("./approvals");
    return () => {
      const session = queries.useStudioSession("s_1");
      const messages = queries.useStudioMessages("s_1", false);
      const drafts = queries.useStudioDrafts("s_1");
      const loaded = useApprovalInputsRead("s_1");
      shown.approvals = useApprovals("s_1", {
        session: session.data,
        messages: messages.data,
        drafts: drafts.data,
        loaded,
      });
      return null;
    };
  };
  return withCoachPage(server, loadView, (page) =>
    check(page, () => {
      assert.ok(shown.approvals);
      return shown.approvals;
    }),
  );
}

const continuations = (page: CoachPage) =>
  page.posted.filter(({ path }) => path === messagesPath).map(({ body }) => body);

const continuation = '{"continuation":true}';

test("a draft discarded before the page opened waits for Continue when the drafts load last", () => {
  const server = studioServer(draftRequest, [draft("discarded")], [draftsPath]);
  return withApprovals(server, async (page, approvals) => {
    assert.equal(approvals().ready, false);
    await page.settle(() => server.held.delete(draftsPath));
    assert.deepEqual(continuations(page), []);
    assert.equal(approvals().ready, true);

    await page.settle(() => approvals().carryOn());
    assert.deepEqual(continuations(page), [continuation]);
  });
});

test("a login granted before the page opened waits for Continue when the session loads last", () => {
  const server = studioServer(loginRequest, [], [sessionPath]);
  server.replies[sessionPath] = () =>
    Response.json({ ...session, granted_connection_ids: ["conn_1"] });
  return withApprovals(server, async (page, approvals) => {
    assert.equal(approvals().ready, false);
    await page.settle(() => server.held.delete(sessionPath));
    assert.deepEqual(continuations(page), []);
    assert.equal(approvals().ready, true);
  });
});

test("a draft discarded while the page was closed waits for Continue when the cache still shows it open", () => {
  const server = studioServer(draftRequest, [draft("draft")]);
  return withApprovals(server, async (page, approvals) => {
    assert.equal(approvals().open.length, 1);
    await page.reopen(() => {
      server.replies[draftsPath] = () => Response.json([draft("discarded")]);
    });
    assert.deepEqual(continuations(page), []);
    assert.equal(approvals().ready, true);
  });
});

test("the last open draft discarded on the page carries the coach on once", () => {
  const server = studioServer(draftRequest, [draft("draft")]);
  return withApprovals(server, async (page, approvals) => {
    const [proposal] = approvals().open;
    assert.ok(proposal);
    server.replies[draftsPath] = () => Response.json([draft("discarded")]);
    await page.settle(() => approvals().decide(proposal, false));
    assert.deepEqual(continuations(page), [continuation]);
    await page.settle();
    assert.deepEqual(continuations(page), [continuation]);
  });
});

test("a draft discarded while the page was closed waits for Continue after a refresh", () => {
  const server = studioServer(draftRequest, [draft("draft")]);
  return withApprovals(server, async (page, approvals) => {
    await page.reopen(() => {
      server.replies[draftsPath] = () => Response.json([draft("discarded")]);
    });
    await page.settle(() => page.client.invalidateQueries());
    assert.deepEqual(continuations(page), []);
    assert.equal(approvals().ready, true);

    await page.settle(() => approvals().carryOn());
    assert.deepEqual(continuations(page), [continuation]);
  });
});

for (const failing of [sessionPath, messagesPath, draftsPath]) {
  test(`a draft discarded elsewhere waits for Continue when ${failing} was not read since the page opened`, () => {
    const server = studioServer(draftRequest, [draft("draft")]);
    const read = server.replies[failing];
    assert.ok(read);
    return withApprovals(server, async (page, approvals) => {
      await page.reopen(() => {
        server.replies[failing] = () => Response.json({}, { status: 500 });
      });
      await page.settle(() => page.client.invalidateQueries());
      assert.equal(approvals().open.length, 1);

      server.replies[failing] = read;
      server.replies[draftsPath] = () => Response.json([draft("discarded")]);
      await page.settle(() => page.client.invalidateQueries());
      assert.deepEqual(continuations(page), []);
      assert.equal(approvals().ready, true);

      await page.settle(() => approvals().carryOn());
      assert.deepEqual(continuations(page), [continuation]);
    });
  });
}

test("an open draft read again after a failed read carries the coach on once when it is discarded", () => {
  const openDrafts = () => Response.json([draft("draft")]);
  const server = studioServer(draftRequest, [draft("draft")]);
  return withApprovals(server, async (page, approvals) => {
    await page.reopen(() => {
      server.replies[draftsPath] = () => Response.json({}, { status: 500 });
    });
    server.replies[draftsPath] = openDrafts;
    await page.settle(() => page.client.invalidateQueries());
    const [proposal] = approvals().open;
    assert.ok(proposal);

    server.replies[draftsPath] = () => Response.json([draft("discarded")]);
    await page.settle(() => approvals().decide(proposal, false));
    assert.deepEqual(continuations(page), [continuation]);
    await page.settle(() => page.client.invalidateQueries());
    assert.deepEqual(continuations(page), [continuation]);
  });
});

test("an open draft discarded on a page just reopened carries the coach on once", () => {
  const server = studioServer(draftRequest, [draft("draft")]);
  return withApprovals(server, async (page, approvals) => {
    await page.reopen(() => {});
    const [proposal] = approvals().open;
    assert.ok(proposal);
    server.replies[draftsPath] = () => Response.json([draft("discarded")]);
    await page.settle(() => approvals().decide(proposal, false));
    assert.deepEqual(continuations(page), [continuation]);
    await page.settle(() => page.client.invalidateQueries());
    assert.deepEqual(continuations(page), [continuation]);
  });
});
