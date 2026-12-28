import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MissingRoutineSchemaError, patchHttpRoutes } from "../../scripts/patch-http-mcp-catalog.js";
import { ROUTINE_TOOL_ALIASES, SCHEDULE_TOOLS } from "../../src/seed/catalog.js";
import { REGISTRY } from "../../src/toolbox/index.js";
import { loadJsonFixture } from "../helpers/fixtures.js";

const SINGLE_CREATE_GUIDANCE =
  "From a direct or group-chat run you may create, list, pause, resume, or\n" +
  "delete repeating schedules with `schedule_create`, `schedule_list`,\n" +
  "`schedule_pause`, `schedule_resume`, and `schedule_delete`. A schedule\n" +
  "has either a `cron`, a 5-field UTC expression (minute hour day month\n" +
  "weekday), or a `window`, which wakes you at random times every day\n" +
  "between `start` and `end` local time in `timezone`, up to `max_wakes`\n" +
  "times. Use a window when the wake-ups should not follow a fixed clock;\n" +
  "ask for the timezone when you do not know it. `description` is a\n" +
  "one-line label for the list.";

const SPLIT_CREATE_GUIDANCE =
  "From a direct or group-chat run you may create, list, pause, resume, or\n" +
  "delete repeating schedules with `schedule_create_cron`,\n" +
  "`schedule_create_window`, `schedule_list`, `schedule_pause`,\n" +
  "`schedule_resume`, and `schedule_delete`. `schedule_create_cron` takes a\n" +
  "5-field UTC expression (minute hour day month weekday).\n" +
  "`schedule_create_window` wakes you at random times every day between\n" +
  "`start` and `end` local time in `timezone`, up to `max_wakes` times.\n" +
  "Use the window tool when the wake-ups should not follow a fixed clock;\n" +
  "ask for the timezone when you do not know it. `description` is a\n" +
  "one-line label for the list.";

const ROUTINES_GUIDANCE =
  "From a direct or group-chat run you may create, list, pause, resume, or\n" +
  "delete repeating schedules with `routines_create_cron`,\n" +
  "`routines_create_window`, `routines_list`, `routines_pause`,\n" +
  "`routines_resume`, and `routines_delete`. `routines_create_cron` takes a\n" +
  "5-field UTC expression (minute hour day month weekday).\n" +
  "`routines_create_window` wakes you at random times every day between\n" +
  "`start` and `end` local time in `timezone`, up to `max_wakes` times.\n" +
  "Use the window tool when the wake-ups should not follow a fixed clock;\n" +
  "ask for the timezone when you do not know it. `description` is a\n" +
  "one-line label for the list.";

const CREATE_TOOLS = ["routines_create_cron", "routines_create_window"];

const UNRELATED = {
  schedules: [{ schedule_id: "sch_1", label: "schedule_create stays in prose" }],
  parameters: { required: ["schedule_id"] },
  tools: [{ name: "tavily_search", enabled: true }],
  connector: {
    tools: [{ name: "schedule_list", remote_name: "list", input_schema: { type: "object" }, enabled: true }],
    account_hint: "ops",
  },
  history: [
    { role: "tool", name: "schedule_list", content: "[]" },
    { id: "call_1", name: "schedule_create", arguments: "{}" },
  ],
};

function functionTool(name: string) {
  return { type: "function", function: { name, description: "legacy", parameters: {} } };
}

function configSnapshot(...names: string[]) {
  return {
    model: "openai/gpt-5",
    temperature: 1,
    max_tokens: 1000,
    browser: false,
    max_steps: 10,
    tools: names.map(functionTool),
  };
}

/** The snapshot's routine tools as patched, without the `report_issue` every snapshot gains. */
function patchedRoutineTools(...names: string[]) {
  const patched = patchHttpRoutes(configSnapshot(...names)) as ReturnType<typeof configSnapshot>;
  return patched.tools.filter((tool) => tool.function.name !== "report_issue");
}

/** The items as patched in the `native_tools` list of a record. */
function patchedNativeTools(items: unknown[]) {
  return (patchHttpRoutes({ native_tools: items }) as { native_tools: unknown[] }).native_tools;
}

/** The items as patched in the `tools` list of an access view. */
function patchedAccessTools(items: unknown[]) {
  return (patchHttpRoutes({ tools: items, mcp: [] }) as { tools: unknown[] }).tools;
}

/** How often each routine tool is named, by any of its spellings, as a whole string anywhere in `value`. */
function countRoutineNames(value: unknown): Map<string, number> {
  const names = new Set<string>([...SCHEDULE_TOOLS, ...ROUTINE_TOOL_ALIASES.keys(), "schedule_create"]);
  const counts = new Map<string, number>();
  JSON.stringify(value, (_key, item: unknown) => {
    if (typeof item === "string" && names.has(item)) counts.set(item, (counts.get(item) ?? 0) + 1);
    return item;
  });
  return counts;
}

function countScheduleIds(value: unknown): number {
  return JSON.stringify(value).split('"schedule_id"').length - 1;
}

describe("HTTP fixture regeneration: upgrade legacy native create discovery", () => {
  const legacy = {
    native_tools: ["schedule_create", "group_post"],
    access: {
      tools: [{ name: "schedule_create", enabled: true, overlay: null }, { name: "group_post", enabled: true }],
      mcp: [],
    },
    bindings: [{ catalog_id: "schedule_create", enabled: true }, { catalog_id: "schedule_list", enabled: true }],
    config_snapshot: configSnapshot("schedule_create", "schedule_list"),
    prompt: `Before.\n${SINGLE_CREATE_GUIDANCE}\nAfter.`,
    unrelated: UNRELATED,
  };
  const patched = patchHttpRoutes(legacy) as typeof legacy;

  it("offers each create tool once under its routines_ name", () => {
    assert.deepEqual(patched.native_tools, [...CREATE_TOOLS, "group_post"]);
    assert.deepEqual(patched.access.tools, [
      ...CREATE_TOOLS.map((name) => ({ name, enabled: true, overlay: null })),
      { name: "group_post", enabled: true },
    ]);
  });

  it("keeps stored catalog ids", () => {
    assert.deepEqual(patched.bindings, [
      { catalog_id: "schedule_create_cron", enabled: true },
      { catalog_id: "schedule_create_window", enabled: true },
      { catalog_id: "schedule_list", enabled: true },
    ]);
  });

  it("gives a config snapshot the registered schemas", () => {
    const tools = patched.config_snapshot.tools.filter((tool) => tool.function.name !== "report_issue");
    assert.deepEqual(
      tools,
      [...CREATE_TOOLS, "routines_list"].map((name) => REGISTRY[name]?.schema),
    );
  });

  it("names the routines_ tools in the guidance of either vintage", () => {
    assert.equal(patched.prompt, `Before.\n${ROUTINES_GUIDANCE}\nAfter.`);
    assert.equal(patchHttpRoutes(SPLIT_CREATE_GUIDANCE), ROUTINES_GUIDANCE);
    assert.equal(patchHttpRoutes(ROUTINES_GUIDANCE), ROUTINES_GUIDANCE);
  });

  it("leaves unrelated data as it is", () => {
    assert.deepEqual(patched.unrelated, UNRELATED);
  });

  it("changes nothing on a second pass", () => {
    assert.deepEqual(patchHttpRoutes(patched), patched);
  });

  it("lists a create tool once when the list already holds it under either spelling", () => {
    for (const cron of ["schedule_create_cron", "routines_create_cron"]) {
      assert.deepEqual(patchedNativeTools([cron, "schedule_create"]), CREATE_TOOLS);
      assert.deepEqual(patchedNativeTools(["schedule_create", cron]), CREATE_TOOLS.toReversed());
      const offers = patchedAccessTools([{ name: "schedule_create", enabled: true }, { name: cron, enabled: false }]);
      assert.deepEqual(offers, [
        { name: "routines_create_window", enabled: true },
        { name: "routines_create_cron", enabled: false },
      ]);
      assert.deepEqual(patchedRoutineTools("schedule_create", cron), CREATE_TOOLS.map((name) => REGISTRY[name]?.schema));
      assert.deepEqual(patchedRoutineTools(cron, "schedule_create"), CREATE_TOOLS.map((name) => REGISTRY[name]?.schema));
    }
    assert.deepEqual(patchedNativeTools(["schedule_create_cron", "routines_create_cron"]), ["routines_create_cron"]);
    assert.deepEqual(patchHttpRoutes([{ catalog_id: "schedule_create" }, { catalog_id: "schedule_create_cron" }]), [
      { catalog_id: "schedule_create_window" },
      { catalog_id: "schedule_create_cron" },
    ]);
  });

  it("splits every stored create binding on its own", () => {
    const bindings = patchHttpRoutes([
      { catalog_id: "schedule_create", scope: "guild" },
      { catalog_id: "schedule_create", scope: "agent" },
    ]);
    assert.deepEqual(bindings, [
      { catalog_id: "schedule_create_cron", scope: "guild" },
      { catalog_id: "schedule_create_window", scope: "guild" },
      { catalog_id: "schedule_create_cron", scope: "agent" },
      { catalog_id: "schedule_create_window", scope: "agent" },
    ]);
    assert.deepEqual(patchHttpRoutes(bindings), bindings);
  });

  it("keeps a create binding of one scope when another scope binds one of the create tools", () => {
    const bindings = patchHttpRoutes([
      { catalog_id: "schedule_create", scope: "guild" },
      { catalog_id: "schedule_create_cron", scope: "agent" },
    ]);
    assert.deepEqual(bindings, [
      { catalog_id: "schedule_create_cron", scope: "guild" },
      { catalog_id: "schedule_create_window", scope: "guild" },
      { catalog_id: "schedule_create_cron", scope: "agent" },
    ]);
    assert.deepEqual(patchHttpRoutes(bindings), bindings);
  });

  it("adds only the create binding the same scope lacks", () => {
    const bindings = patchHttpRoutes([
      { catalog_id: "schedule_create", scope: "guild" },
      { catalog_id: "schedule_create_cron", scope: "guild" },
    ]);
    assert.deepEqual(bindings, [
      { catalog_id: "schedule_create_window", scope: "guild" },
      { catalog_id: "schedule_create_cron", scope: "guild" },
    ]);
    assert.deepEqual(patchHttpRoutes(bindings), bindings);
  });

  it("matches stored bindings by scope and scope_id, whatever their row-level fields", () => {
    const create = { id: "b1", catalog_id: "schedule_create", scope: "guild", scope_id: "g1", enabled: true };
    const cron = { id: "b2", catalog_id: "schedule_create_cron", scope: "guild", scope_id: "g1", enabled: false };
    const splitCron = { ...create, catalog_id: "schedule_create_cron" };
    const splitWindow = { ...create, catalog_id: "schedule_create_window" };
    const sameKey = patchHttpRoutes([create, cron]);
    assert.deepEqual(sameKey, [splitWindow, cron]);
    assert.deepEqual(patchHttpRoutes(sameKey), sameKey);
    for (const other of [{ ...cron, scope_id: "g2" }, { ...cron, scope: "agent" }]) {
      const otherKey = patchHttpRoutes([create, other]);
      assert.deepEqual(otherKey, [splitCron, splitWindow, other]);
      assert.deepEqual(patchHttpRoutes(otherKey), otherKey);
    }
  });

  it("leaves a binding of another catalog kind as it is", () => {
    const bindings = [{ catalog_kind: "mcp_tool", catalog_id: "schedule_create", scope: "guild" }];
    assert.deepEqual(patchHttpRoutes(bindings), bindings);
  });

  it("leaves records and strings outside a native tool list as they are", () => {
    const guilds = [
      { id: "g1", name: "schedule_delete", slug: "one" },
      { id: "g2", name: "routines_delete", slug: "two" },
      { id: "g3", name: "schedule_create", slug: "three" },
    ];
    const labels = ["schedule_create", "schedule_delete", "routines_delete"];
    for (const unrelated of [{ guilds }, guilds, { labels }, labels, { tools: guilds }]) {
      const first = patchHttpRoutes(unrelated);
      assert.deepEqual(first, unrelated);
      assert.deepEqual(patchHttpRoutes(first), unrelated);
    }
  });

  it("renames every aliased tool a list or a snapshot offers", () => {
    const aliases = [...ROUTINE_TOOL_ALIASES.keys()];
    const offered = [...ROUTINE_TOOL_ALIASES.values()];
    assert.deepEqual(patchedNativeTools(aliases), offered);
    assert.deepEqual(patchedAccessTools(aliases.map((name) => ({ name }))), offered.map((name) => ({ name })));
    assert.deepEqual(patchedRoutineTools(...aliases), offered.map((name) => REGISTRY[name]?.schema));
  });

  it("refuses a routine tool without a registered schema", (t) => {
    const tool = REGISTRY.routines_list;
    assert.ok(tool);
    t.after(() => {
      REGISTRY.routines_list = tool;
    });
    delete REGISTRY.routines_list;
    assert.throws(() => patchHttpRoutes(configSnapshot("schedule_list")), MissingRoutineSchemaError);
  });
});

describe("HTTP fixture regeneration: preserve current discovery", () => {
  it("keeps every routine tool under its routines_ name and every schedule_id", () => {
    const current = loadJsonFixture<unknown>("http/routes.json");
    const before = countRoutineNames(current);
    const first = patchHttpRoutes(current);
    const second = patchHttpRoutes(first);
    for (const patched of [first, second]) {
      const after = countRoutineNames(patched);
      for (const name of SCHEDULE_TOOLS) {
        const count = before.get(name) ?? 0;
        assert.ok(count > 0, `the fixture offers ${name}`);
        assert.ok((after.get(name) ?? 0) >= count, `${name} is still offered`);
      }
      assert.deepEqual([...after.keys()].filter((name) => name.startsWith("schedule_")), []);
      assert.equal(countScheduleIds(patched), countScheduleIds(current));
    }
    assert.deepEqual(second, first);
  });
});
