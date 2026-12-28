// Whose Builder session may use a Notion login: its creator's alone, through the coach's turns and the
// public decision routes, against a fake MCP that records every call.

import assert from "node:assert/strict";
import { test } from "node:test";
import { listConversationMessages } from "../../src/db/conversations.js";
import {
  inBox, PAGE, PROPOSE_TOOL, READ_TOOL, REQUEST_TOOL, TEAMMATE, UNAVAILABLE, type Box, type Json,
} from "../helpers/notion-box.js";

const REFUSED = { error: UNAVAILABLE };

const readOf = (box: Box): Json => ({ connection_id: box.orgLogin, tool: "notion-fetch", arguments: { id: PAGE } });
const requestOf = (box: Box): Json => ({ connection_id: box.orgLogin, reason: "Read the plan." });

/** Leaves the session without a creator, as deleting the creator's user does. */
async function clearCreator(box: Box, id: string): Promise<void> {
  await box.db.query("UPDATE builder_sessions SET created_by_user_id = NULL WHERE id = $1", [id]);
}

/** The status of the access card at `seq` as the operator app reads it. */
async function shownCardStatus(box: Box, id: string, seq: number): Promise<string | undefined> {
  const response = await box.send("GET", `/api/builder/sessions/${id}/messages`);
  assert.equal(response.statusCode, 200, response.body);
  const rows = response.json() as Array<{ seq: number; metadata: { notion_access?: { status: string } } }>;
  return rows.find((row) => row.seq === seq)?.metadata.notion_access?.status;
}

test("a Builder session without a creator gets no access card, read or write proposal", { timeout: 90_000 }, () =>
  inBox(async (box) => {
    const id = await box.builderSession();
    await clearCreator(box, id);
    const results = await box.turn(
      "builder",
      id,
      [
        [REQUEST_TOOL.builder, requestOf(box)],
        [READ_TOOL.builder, readOf(box)],
        [PROPOSE_TOOL.builder, box.writeInput({})],
      ],
      { content: "Read the plan." },
    );
    assert.deepEqual(results.map(({ body }) => body), [REFUSED, REFUSED, REFUSED]);
    assert.equal(box.calls.length, 0);
  }));

test("a Builder session without a creator is still opened and messaged by the organisation's members", { timeout: 90_000 }, () =>
  inBox(async (box) => {
    const id = await box.builderSession();
    await clearCreator(box, id);
    await box.ask("builder", id, "builder_list_capabilities", {});
    for (const path of ["", "/messages"]) {
      const opened = await box.send("GET", `/api/builder/sessions/${id}${path}`, undefined, TEAMMATE);
      assert.equal(opened.statusCode, 200, opened.body);
    }
    const messaged = await box.send("POST", `/api/builder/sessions/${id}/messages`, { content: "go on" }, TEAMMATE);
    assert.ok(messaged.statusCode < 300, messaged.body);
  }));

test("a read grant ends when its Builder session loses its creator", { timeout: 90_000 }, () =>
  inBox(async (box) => {
    const id = await box.builderSession();
    await box.grant("builder", id);
    await clearCreator(box, id);
    const results = await box.turn(
      "builder",
      id,
      [
        [READ_TOOL.builder, readOf(box)],
        [PROPOSE_TOOL.builder, box.writeInput({})],
      ],
      { continuation: true },
    );
    assert.equal(box.calls.length, 0);
    assert.deepEqual(results.map(({ body }) => body), [REFUSED, REFUSED]);
  }));

test("a running turn uses no login once its Builder session loses its creator", { timeout: 90_000 }, () =>
  inBox(async (box) => {
    const id = await box.builderSession();
    await box.grant("builder", id);
    box.model.whileAnswering = () => clearCreator(box, id);
    const results = await box.turn(
      "builder",
      id,
      [
        [READ_TOOL.builder, readOf(box)],
        [PROPOSE_TOOL.builder, box.writeInput({})],
        [REQUEST_TOOL.builder, requestOf(box)],
      ],
      { continuation: true },
    );
    assert.equal(box.calls.length, 0);
    assert.deepEqual(results.map(({ body }) => body), [REFUSED, REFUSED, REFUSED]);
  }));

test("an access card is not answered once its Builder session loses its creator", { timeout: 90_000 }, () =>
  inBox(async (box) => {
    const id = await box.builderSession();
    const { seq } = await box.ask("builder", id, REQUEST_TOOL.builder, requestOf(box));
    await clearCreator(box, id);
    for (const decision of ["grant", "decline"]) {
      const answered = await box.send("POST", `/api/builder/sessions/${id}/logins/${seq}`, { decision });
      assert.equal(answered.statusCode, 409, answered.body);
      assert.deepEqual(answered.json(), { detail: "access request has expired; ask the coach again" });
    }
    const stored = (await listConversationMessages(box.db, "builder", id)).find((message) => message.seq === seq);
    assert.ok(stored);
    assert.equal(stored.metadata.notion_access, undefined);
    assert.equal(await shownCardStatus(box, id, seq), "expired");
  }));

test("a proposed write is not sent once its Builder session loses its creator", { timeout: 90_000 }, () =>
  inBox(async (box) => {
    const id = await box.builderSession();
    await box.grant("builder", id);
    const [allowed, waiting] = await box.proposeEach("builder", id, [{}, {}]);
    assert.ok(allowed && waiting);
    await clearCreator(box, id);
    const decided = await box.decide("builder", id, allowed.seq);
    assert.equal(box.calls.length, 0);
    assert.equal(decided.statusCode, 200, decided.body);
    assert.equal(decided.json().state, "expired");
    assert.equal(decided.json().outcome.message, "Access unavailable. Nothing was written.");
    assert.equal((await box.shown("builder", id, waiting.seq)).state, "expired");
  }));

test("a Builder session of another creator is not found", { timeout: 90_000 }, () =>
  inBox(async (box) => {
    const { id, seq } = await box.waiting("builder");
    await box.db.query("UPDATE builder_sessions SET created_by_user_id = 'user_teammate' WHERE id = $1", [id]);
    assert.equal((await box.send("GET", `/api/builder/sessions/${id}`)).statusCode, 404);
    assert.equal((await box.decide("builder", id, seq)).statusCode, 404);
    assert.equal(box.calls.length, 0);
  }));
