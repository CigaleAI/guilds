import assert from "node:assert/strict";
import { test } from "node:test";
import { Type } from "typebox";
import type { JsonObject } from "../../src/lib/json.js";
import { toolFunctionSchema } from "../../src/toolbox/schema.js";
import { decodeStudioArguments, studioChoice, studioMap } from "../../src/studio/arguments.js";
import { StudioUnprocessableError } from "../../src/studio/errors.js";
import { STUDIO_TOOLS } from "../../src/studio/tools.js";

const Parameters = Type.Object({
  agent_id: Type.String(),
  cursor: Type.Optional(Type.String()),
  limit: Type.Optional(Type.Integer()),
});

test("decode_returns_the_arguments_that_match_the_schema", () => {
  assert.deepEqual(decodeStudioArguments(Parameters, { agent_id: "a_1", limit: 5, extra: true }), {
    agent_id: "a_1",
    limit: 5,
    extra: true,
  });
});

test("decode_treats_a_null_optional_argument_as_absent", () => {
  assert.deepEqual(decodeStudioArguments(Parameters, { agent_id: "a_1", cursor: null }), {
    agent_id: "a_1",
  });
});

test("decode_refuses_a_null_required_argument", () => {
  const Required = Type.Object({ run_id: Type.String() });
  assert.throws(
    () => decodeStudioArguments(Required, { run_id: null }),
    /\/run_id: must be string/,
  );
});

test("decode_reads_agent_id_as_the_handle_any_alias_names", () => {
  assert.equal(decodeStudioArguments(Parameters, { agent_name: " scout " }).agent_id, "scout");
  assert.equal(
    decodeStudioArguments(Parameters, { agent: "scout", agent_id: "  " }).agent_id,
    "scout",
  );
  assert.equal(decodeStudioArguments(Parameters, { agent_id: 7 }).agent_id, "");
});

test("decode_leaves_agent_aliases_alone_for_a_tool_without_agent_id", () => {
  const NoAgent = Type.Object({ run_id: Type.String() });
  assert.deepEqual(decodeStudioArguments(NoAgent, { run_id: "r_1", agent_name: "scout" }), {
    run_id: "r_1",
    agent_name: "scout",
  });
});

test("decode_names_the_first_mismatch_in_a_studio_unprocessable_error", () => {
  assert.throws(
    () => decodeStudioArguments(Parameters, { limit: 5 }),
    (error: unknown) =>
      error instanceof StudioUnprocessableError &&
      error.status === 422 &&
      error.message === "agent_id is required",
  );
  assert.throws(
    () => decodeStudioArguments(Parameters, { agent_id: "a_1", limit: "5" }),
    /\/limit: must be integer/,
  );
});

test("function_schema_offers_the_parameters_properties_and_required_list", () => {
  const schema = toolFunctionSchema("studio_example", "Example.", Parameters);
  const parameters = JSON.parse(JSON.stringify(schema)).function.parameters;
  assert.deepEqual(parameters.required, ["agent_id"]);
  assert.deepEqual(Object.keys(parameters.properties), ["agent_id", "cursor", "limit"]);
  assert.equal(parameters.properties.limit.type, "integer");
  assert.deepEqual(
    JSON.parse(JSON.stringify(toolFunctionSchema("studio_none", "None.", Type.Object({}))))
      .function.parameters.required,
    [],
  );
});

test("choice_offers_an_enum_and_refuses_any_other_string", () => {
  const Choice = Type.Object({ mode: studioChoice(["on", "off"], { description: "Mode." }) });
  const offered = JSON.parse(JSON.stringify(toolFunctionSchema("studio_example", "Example.", Choice)));
  assert.deepEqual(offered.function.parameters.properties.mode.enum, ["on", "off"]);
  assert.equal(offered.function.parameters.properties.mode.description, "Mode.");
  assert.deepEqual(decodeStudioArguments(Choice, { mode: "off" }), { mode: "off" });
  assert.throws(() => decodeStudioArguments(Choice, { mode: "maybe" }), /\/mode: must match pattern/);
  assert.throws(() => decodeStudioArguments(Choice, { mode: "on " }), /\/mode: must match pattern/);
});

test("map_takes_any_name_and_refuses_a_value_that_does_not_match", () => {
  const Settings = Type.Object({ tools: studioMap(studioChoice(["on", "off"])) });
  assert.deepEqual(decodeStudioArguments(Settings, { tools: { a: "on", b: "off" } }), { tools: { a: "on", b: "off" } });
  assert.throws(() => decodeStudioArguments(Settings, { tools: { a: true } }), /\/tools\/a: must be string/);
  assert.throws(() => decodeStudioArguments(Settings, { tools: ["on"] }), /\/tools: must be object/);
});

// One malformed call per tool that takes arguments, and the first mismatch it is refused with. The
// tool gets no services: a call that reached its work would fail on them instead.
const MALFORMED: Record<string, [JsonObject, RegExp]> = {
  studio_get_agent_context: [{ agent_id: "a_1", sections: ["prompt"] }, /^\/sections\/0: must match pattern/],
  studio_list_routines: [{ paused: "yes" }, /^\/paused: must be boolean$/],
  studio_list_runs: [{ error_only: "true" }, /^\/error_only: must be boolean$/],
  studio_get_run: [{ seq_start: 0 }, /^run_id is required$/],
  studio_list_group_messages: [{ limit: 1.5 }, /^\/limit: must be integer$/],
  studio_list_task_revisions: [{ agent_id: "a_1", cursor: 2 }, /^\/cursor: must be string$/],
  studio_list_memory_revisions: [{ agent_id: "a_1", limit: "5" }, /^\/limit: must be integer$/],
  studio_get_memory_version: [{ agent_id: "a_1", revision_id: 3 }, /^\/revision_id: must be string$/],
  studio_find_artifacts: [{ query: ["a"] }, /^\/query: must be string$/],
  studio_get_artifact: [{ display_path: ["notes/a.md"] }, /^\/display_path: must be string$/],
  studio_list_file_changes: [{ limit: 5 }, /^display_path is required$/],
  studio_get_script: [{ agent_id: "a_1" }, /^name is required$/],
  studio_get_agent_access: [{ cursor: "0" }, /^agent_id is required$/],
  studio_request_connection_access: [{ connection_id: "c_1" }, /^reason is required$/],
  studio_call_connection_tool: [{ connection_id: "c_1" }, /^tool is required$/],
  studio_create_task_draft: [{ agent_id: "a_1", proposed_content: "x" }, /^rationale is required$/],
  studio_list_guilds: [{ limit: "2" }, /^\/limit: must be integer$/],
  studio_focus_guild: [{ guild_id: 7 }, /^\/guild_id: must be string$/],
  studio_list_focused_agents: [{ limit: "2" }, /^\/limit: must be integer$/],
  studio_get_focused_agent: [{ cursor: "0" }, /^agent_id is required$/],
  studio_find_focused_files: [{ query: ["a"] }, /^\/query: must be string$/],
  studio_get_focused_file: [{}, /^display_path is required$/],
  studio_get_file_access: [{}, /^display_path is required$/],
  studio_edit_file_access: [
    {
      kind: "note",
      file_id: "art_1",
      base_revision: "h",
      changes: [{ guild_id: "guild_1", mode: "admin" }],
      reason: "r",
    },
    /^\/changes\/0\/mode: must match pattern/,
  ],
  studio_edit_agent_profile: [{ agent_id: "a_1", base_revision: "h", reason: "r" }, /^guild_id is required$/],
  studio_get_collection: [{}, /^collection is required$/],
  studio_edit_memory: [{ agent_id: "a_1", content: "x", reason: "r" }, /^base_version is required$/],
  studio_edit_note: [{ action: "create", key: { name: "a.md" }, reason: "r" }, /^\/key: must be string$/],
  studio_edit_guild: [{ about: 1, reason: "r" }, /^\/about: must be string$/],
  studio_edit_access: [
    { agent_id: "a_1", connections: { c_1: "yes" }, reason: "r" },
    /^\/connections\/c_1: must match pattern/,
  ],
  studio_edit_collection: [
    { action: "create", columns: [{ name: "a", type: "json", description: "d" }], reason: "r" },
    /^\/columns\/0\/type: must match pattern/,
  ],
  studio_edit_routine: [{ action: "rename", reason: "r" }, /^\/action: must match pattern/],
};

test("every_tool_refuses_a_malformed_call_before_any_work", async () => {
  const takesArguments = STUDIO_TOOLS.filter((tool) => {
    const offered = JSON.parse(JSON.stringify(tool.schema));
    return Object.keys(offered.function.parameters.properties).length > 0;
  }).map((tool) => tool.name);
  assert.deepEqual(Object.keys(MALFORMED).sort(), [...takesArguments].sort());
  for (const tool of STUDIO_TOOLS) {
    const malformed = MALFORMED[tool.name];
    if (!malformed) continue;
    const [args, problem] = malformed;
    await assert.rejects(
      tool.handler({} as never, {} as never, args),
      (error: unknown) => error instanceof StudioUnprocessableError && problem.test(error.message),
      tool.name,
    );
  }
});
