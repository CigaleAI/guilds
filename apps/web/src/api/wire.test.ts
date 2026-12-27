import assert from "node:assert/strict";
import { test } from "node:test";
import {
  hasFields,
  isBoolean,
  isJsonObject,
  isJsonValue,
  isListOf,
  isNumber,
  isNovncUi,
  isNumberOrNull,
  isRecordToolArguments,
  isRfbConnection,
  isStudioToolArguments,
  isString,
  isStringList,
  isStringOrNull,
  parseJson,
  parseStudioConnection,
  parseFocusedGuild,
  parseStudioEdit,
  isStudioFocusRequest,
  isWebSocketClass,
} from "./wire";

test("the scalar checks admit their own kind only", () => {
  assert.equal(isString("a"), true);
  assert.equal(isString(1), false);
  assert.equal(isNumber(1), true);
  assert.equal(isNumber("1"), false);
});

test("the nullable and boolean checks admit their own kind only", () => {
  assert.equal(isBoolean(false), true);
  assert.equal(isBoolean(0), false);
  assert.equal(isStringOrNull(null), true);
  assert.equal(isStringOrNull("a"), true);
  assert.equal(isStringOrNull(undefined), false);
  assert.equal(isNumberOrNull(null), true);
  assert.equal(isNumberOrNull(2), true);
  assert.equal(isNumberOrNull("2"), false);
});

test("isListOf admits a list whose every item passes", () => {
  assert.equal(isListOf(["a", "b"], isString), true);
  assert.equal(isListOf([], isString), true);
  assert.equal(isListOf(["a", 1], isString), false);
  assert.equal(isListOf("a", isString), false);
  assert.equal(isStringList(["a"]), true);
  assert.equal(isStringList([null]), false);
});

test("hasFields checks every named field, a missing one included", () => {
  assert.equal(hasFields({ a: "x", b: "y" }, ["a", "b"], isString), true);
  assert.equal(hasFields({ a: "x" }, ["a", "b"], isString), false);
  assert.equal(hasFields({ a: "x", b: 2 }, ["a", "b"], isString), false);
});

test("isJsonValue accepts what JSON carries and refuses the rest", () => {
  assert.equal(isJsonValue({ a: [1, "two", true, null, { b: 3 }] }), true);
  assert.equal(isJsonValue("text"), true);
  assert.equal(isJsonValue(undefined), false);
  assert.equal(isJsonValue([1, () => 2]), false);
  assert.equal(isJsonValue([undefined]), false);
  assert.equal(isJsonValue({ a: { b: undefined } }), true);
});

test("isJsonObject accepts an object of JSON values only", () => {
  assert.equal(isJsonObject({ path: "a.md", offset: 3 }), true);
  assert.equal(isJsonObject({}), true);
  assert.equal(isJsonObject(null), false);
  assert.equal(isJsonObject(["a"]), false);
  assert.equal(isJsonObject("{}"), false);
  assert.equal(isJsonObject({ when: new Date(0) }), false);
});

test("parseJson reads the value a JSON text holds", () => {
  assert.deepEqual(parseJson('{"run_id":"r2"}'), { run_id: "r2" });
  assert.equal(parseJson("null"), null);
});

test("parseJson is undefined for a text that is not JSON", () => {
  assert.equal(parseJson("{oops"), undefined);
  assert.equal(parseJson(""), undefined);
});

test("parseStudioEdit keeps every field that holds what it names", () => {
  const edit = {
    kind: "access",
    action: "edit",
    target: { agent_id: "a_1", collection_id: null },
    base_version: 3,
    fields: ["about"],
    lines: { added: 2, removed: 1 },
    changes: [{ kind: "mcp", id: "conn_1", label: "Notion", setting: "on" }],
    widens: true,
  };
  assert.deepEqual(parseStudioEdit(edit), edit);
});

test("parseStudioEdit keeps the focus a cross-guild edit is bound to, null included", () => {
  assert.deepEqual(parseStudioEdit({ kind: "file_access", focus_seq: null }), {
    kind: "file_access",
    focus_seq: null,
  });
  assert.deepEqual(parseStudioEdit({ kind: "agent_profile", focus_seq: 7 }), {
    kind: "agent_profile",
    focus_seq: 7,
  });
  assert.deepEqual(parseStudioEdit({ kind: "agent_profile", focus_seq: "7" }), {
    kind: "agent_profile",
  });
});

test("parseFocusedGuild reads the focused guild's name out of its evidence, else its id", () => {
  const name =
    '<evidence trust="untrusted" source="guild_name" guild_id="guild_1">\ntest-b\n</evidence>';
  assert.deepEqual(parseFocusedGuild(JSON.stringify({ focused_guild_id: "guild_1", name })), {
    id: "guild_1",
    name: "test-b",
  });
  assert.deepEqual(parseFocusedGuild('{"focused_guild_id":"guild_1"}'), {
    id: "guild_1",
    name: "guild_1",
  });
});

test("parseFocusedGuild tells a cleared focus from a result that records none", () => {
  assert.equal(parseFocusedGuild('{"focused_guild_id":null}'), null);
  assert.equal(parseFocusedGuild('{"error":"guild not found"}'), undefined);
  assert.equal(parseFocusedGuild("ERROR: guild not found"), undefined);
});

test("parseStudioEdit drops a field of the wrong type and an access change it cannot read", () => {
  assert.deepEqual(
    parseStudioEdit({
      kind: "secret",
      action: 2,
      target: { agent_id: 7, schedule_id: "sch_1" },
      base_version: "3",
      fields: ["about", 4],
      lines: { added: "2" },
      changes: [
        { kind: "mcp", id: "conn_1", label: "Notion", setting: "maybe" },
        { kind: "native_tool", id: "web_fetch", label: "Fetch", setting: "off" },
        "on",
      ],
      widens: "yes",
    }),
    {
      target: { schedule_id: "sch_1" },
      fields: ["about"],
      lines: {},
      changes: [{ kind: "native_tool", id: "web_fetch", label: "Fetch", setting: "off" }],
    },
  );
  assert.deepEqual(parseStudioEdit(null), {});
  assert.deepEqual(parseStudioEdit(["memory"]), {});
});

test("parseStudioConnection keeps the text fields of the connection and its server", () => {
  assert.deepEqual(
    parseStudioConnection({
      id: "conn_1",
      owner_scope: "org",
      account_hint: 5,
      server: { slug: "notion", display_name: null },
    }),
    { id: "conn_1", owner_scope: "org", server: { slug: "notion" } },
  );
  assert.deepEqual(parseStudioConnection("conn_1"), {});
});

test("isStudioFocusRequest admits a pin of a kind the server resolves and refuses another", () => {
  assert.equal(isStudioFocusRequest({ kind: "issue", issue_id: "iss_1", seq: 3 }), true);
  assert.equal(isStudioFocusRequest({ kind: "focus", issue_id: "iss_1" }), false);
  assert.equal(isStudioFocusRequest({ kind: "run", run_id: 7 }), false);
});

test("isStudioFocusRequest refuses a step or version written as digits", () => {
  assert.equal(isStudioFocusRequest({ kind: "run", run_id: "r_1", seq: "3" }), false);
  assert.equal(isStudioFocusRequest({ kind: "memory_version", agent_id: "a_1", version_index: "2" }), false);
});

test("a tool call's arguments pass their tool's check when each parameter has its schema's type", () => {
  assert.equal(isRecordToolArguments({ collection: "deals", id: 42, body: {} }), true);
  assert.equal(isRecordToolArguments({ collection: "deals", id: "42" }), false);
  assert.equal(isStudioToolArguments({ action: "create", agent_id: "scout" }), true);
  assert.equal(isStudioToolArguments({ agent_id: 7 }), false);
});

test("a connection with every method the clipboard bridge calls is noVNC's RFB", () => {
  const call = () => undefined;
  const rfb = { focus: call, sendKey: call, clipboardPasteFrom: call, addEventListener: call };
  assert.equal(isRfbConnection(rfb), true);
});

test("a connection missing a method the clipboard bridge calls is not noVNC's RFB", () => {
  const call = () => undefined;
  assert.equal(isRfbConnection({ focus: call, sendKey: call, addEventListener: call }), false);
  assert.equal(
    isRfbConnection({
      focus: call,
      sendKey: call,
      clipboardPasteFrom: "x",
      addEventListener: call,
    }),
    false,
  );
  assert.equal(isRfbConnection(null), false);
});

test("noVNC's UI holds an RFB connection once it connects, and none before", () => {
  const call = () => undefined;
  const rfb = { focus: call, sendKey: call, clipboardPasteFrom: call, addEventListener: call };
  assert.equal(isNovncUi({ rfb }), true);
  assert.equal(isNovncUi({}), true);
  assert.equal(isNovncUi({ rfb: null }), true);
  assert.equal(isNovncUi({ rfb: { focus: call } }), false);
  assert.equal(isNovncUi(undefined), false);
  assert.equal(isNovncUi({ rfb, connected: true }), true);
  assert.equal(isNovncUi({ connected: "yes" }), false);
});

test("a window's WebSocket class is a function with the socket states as statics", () => {
  assert.equal(isWebSocketClass(Object.assign(() => undefined, { CLOSED: 3 })), true);
  assert.equal(isWebSocketClass(() => undefined), false);
  assert.equal(isWebSocketClass({ CLOSED: 3 }), false);
});
