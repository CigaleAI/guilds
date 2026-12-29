import assert from "node:assert/strict";
import { test } from "node:test";
import type { MachineAgent, MachineBox, MachineWithAgents } from "../../src/machines/index.js";
import { parseRecipe } from "../../src/recipes/parse.js";
import { machineFindings } from "../../src/recipes/plan.js";
import type { Harness, RecipeDocument } from "../../src/db/schema/index.js";
import { cryptoThreeRoleRecipe } from "../helpers/recipe-docs.js";

function machineWith(box: MachineBox, agents: number, harnesses: Harness[] | null = null): MachineWithAgents {
  return {
    id: "mach_1",
    org_id: "org_1",
    name: "shared",
    box,
    cpu: box === "custom" ? 2 : null,
    memory_mib: box === "custom" ? 3072 : null,
    max_workspace_mib: 10240,
    workspace_mib: null,
    allocated_workspace_mib: agents * 10240,
    harnesses,
    agents: Array.from(
      { length: agents },
      (_, index): MachineAgent => ({
        id: `a_${index}`,
        name: `agent-${index}`,
        guild_id: "g_1",
        guild_name: "desk",
        tie: "placed",
        instances: 1,
        browser: false,
        model: "deepinfra/zai-org/GLM-5.3-Flash",
        harness: null,
      }),
    ),
  };
}

const ROOMY = { maxAgents: 32, private: false };

/** The three-role recipe with the roles named on a subscription to `harness`. */
function recipeOnSubscription(harness: Harness, ...roles: string[]): RecipeDocument {
  const recipe = cryptoThreeRoleRecipe();
  for (const role of recipe.roles) {
    if (roles.includes(role.role)) {
      const { model: _model, ...config } = role.config;
      role.config = { ...config, harness };
    }
  }
  return recipe;
}

test("a subscription role needs a code machine whose image carries its harness", () => {
  assert.deepEqual(
    machineFindings(recipeOnSubscription("codex", "researcher"), machineWith("standard", 0), ROOMY).map((finding) => finding.code),
    ["machine.size"],
  );
  assert.deepEqual(machineFindings(recipeOnSubscription("codex", "researcher"), machineWith("code", 0, null), ROOMY), []);
  assert.deepEqual(machineFindings(recipeOnSubscription("codex", "researcher"), machineWith("code", 0, ["codex"]), ROOMY), []);
  const missing = machineFindings(recipeOnSubscription("claude-code", "researcher"), machineWith("code", 0, ["codex"]), ROOMY);
  assert.deepEqual(
    missing.map((finding) => [finding.code, finding.severity, finding.path, finding.message]),
    [["machine.harness", "error", "machine_id", "researcher runs on Claude Code, which shared's image does not carry"]],
  );
});

test("a role whose minimum the machine is below is refused once per role, naming both sizes", () => {
  const findings = machineFindings(recipeOnSubscription("codex", "researcher", "fund"), machineWith("standard", 0), ROOMY);
  assert.deepEqual(
    findings.map((finding) => [finding.code, finding.severity, finding.path]),
    [
      ["machine.size", "error", "machine_id"],
      ["machine.size", "error", "machine_id"],
    ],
  );
  assert.equal(
    findings[0]!.message,
    "researcher needs a machine with at least 2 CPUs and 4 GiB; shared has 1 CPU and 2 GiB",
  );
});

test("a custom machine is judged by its size: subscription roles fit a code machine, not a 3 GiB custom one", () => {
  assert.deepEqual(machineFindings(recipeOnSubscription("codex", "researcher"), machineWith("code", 0), ROOMY), []);
  assert.deepEqual(
    machineFindings(recipeOnSubscription("codex", "researcher"), machineWith("custom", 0), ROOMY).map((finding) => finding.code),
    ["machine.size"],
  );
  assert.deepEqual(machineFindings(recipeOnSubscription("codex"), machineWith("standard", 0), ROOMY), []);
});

test("more roles than the machine has room for under the cap is one finding naming the room left", () => {
  const recipe = recipeOnSubscription("codex");
  assert.deepEqual(machineFindings(recipe, machineWith("standard", 1), { maxAgents: 4, private: false }), []);
  const full = machineFindings(recipe, machineWith("standard", 2), { maxAgents: 4, private: false });
  assert.deepEqual(
    full.map((finding) => [finding.code, finding.path, finding.message]),
    [["machine.full", "machine_id", "shared has room for 2 more instances; the recipe needs 3"]],
  );
  const over = machineFindings(recipe, machineWith("standard", 6), { maxAgents: 4, private: false });
  assert.equal(over[0]!.message, "shared has room for 0 more instances; the recipe needs 3", "room is never negative");
});

test("a machine under a plan that caps no machine has room for any number of roles", () => {
  assert.deepEqual(machineFindings(recipeOnSubscription("codex"), machineWith("standard", 40), { maxAgents: null, private: false }), []);
});

test("a machine hosting a guild the operator cannot see is refused, alongside the other findings", () => {
  const findings = machineFindings(recipeOnSubscription("codex", "ta"), machineWith("standard", 3), { maxAgents: 4, private: true });
  assert.deepEqual(
    findings.map((finding) => finding.code),
    ["machine.size", "machine.full", "machine.private"],
  );
  assert.match(findings[2]!.message, /shared hosts agents of a guild you cannot see/);
});

test("a role takes a seat per instance it asks for, and its size findings are named once", () => {
  const recipe = recipeOnSubscription("codex", "researcher");
  recipe.roles[0]!.instances = 3;
  // Three roles, the first with three instances: five seats.
  assert.deepEqual(machineFindings(recipe, machineWith("code", 0), { maxAgents: 5, private: false }), []);
  const full = machineFindings(recipe, machineWith("code", 1), { maxAgents: 5, private: false });
  assert.deepEqual(full.map((finding) => finding.message), ["shared has room for 4 more instances; the recipe needs 5"]);
  const small = machineFindings(recipe, machineWith("standard", 0), { maxAgents: 8, private: false });
  assert.deepEqual(small.map((finding) => finding.code), ["machine.size"], "one finding for the role, not one per instance");
});

/** A machine whose one agent runs `instances` instances. */
function machineWithOneAgentOf(instances: number): MachineWithAgents {
  const machine = machineWith("code", 1);
  machine.agents[0]!.instances = instances;
  return machine;
}

test("room counts the agents' instances, not the agents", () => {
  const recipe = recipeOnSubscription("codex");
  const rules = { maxAgents: 6, private: false };
  // One agent with four instances leaves room for two of six: too few for three roles.
  const full = machineFindings(recipe, machineWithOneAgentOf(4), rules);
  assert.deepEqual(
    full.map((finding) => [finding.code, finding.message]),
    [["machine.full", "shared has room for 2 more instances; the recipe needs 3"]],
  );
  assert.deepEqual(machineFindings(recipe, machineWithOneAgentOf(6), rules)[0]!.message, "shared has room for 0 more instances; the recipe needs 3");
  assert.deepEqual(machineFindings(recipe, machineWithOneAgentOf(3), rules), [], "room for three takes three roles exactly");
});

test("a role's instances are a whole number from 1 to 8, one left unsaid", () => {
  const withInstances = (instances: unknown) => {
    const document = JSON.parse(JSON.stringify(cryptoThreeRoleRecipe())) as { roles: Array<Record<string, unknown>> };
    document.roles[0]!.instances = instances;
    return document;
  };
  assert.equal(parseRecipe(withInstances(3)).roles[0]!.instances, 3);
  assert.equal("instances" in parseRecipe(withInstances(1)).roles[0]!, false);
  for (const bad of [0, 9, 2.5, "2"]) {
    assert.throws(() => parseRecipe(withInstances(bad)), /instances must be a whole number from 1 to 8/);
  }
});
