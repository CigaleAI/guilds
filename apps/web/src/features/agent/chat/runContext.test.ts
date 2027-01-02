import assert from "node:assert/strict";
import { test } from "node:test";
import type { Run } from "../../../api/types/runs";
import { defaultAgentConfig } from "../settings/configForm";
import { offeredToolGroups, promptSectionsOf } from "./runContext";

function runOffering(tools: Run["config_snapshot"]["tools"]): Run {
  return {
    id: "r_1",
    agent_id: "a_1",
    status: "active",
    kind: "direct",
    config_snapshot: {
      ...defaultAgentConfig,
      keep_tool_result_generations: 2,
      tools,
      mcp: [
        {
          connection_id: "c_1",
          server_id: "s_1",
          slug: "github",
          tools: [{ name: "github_search", remote_name: "search" }],
        },
      ],
      secrets: [],
    },
    errors: [],
    generating: false,
    created_at: "2026-10-01T00:00:00Z",
    updated_at: "2026-10-01T00:00:00Z",
    group_chat_through_seq: null,
    instance_id: "a_1",
    instance_ordinal: 1,
  };
}

test("offered tools group under the connected server that serves them, the rest under guilds.run", () => {
  const run = runOffering([
    { type: "function", function: { name: "note_get", description: "Reads a note." } },
    { type: "function", function: { name: "github_search" } },
  ]);
  assert.deepEqual(offeredToolGroups(run), [
    { server: "guilds.run", tools: [{ name: "note_get", description: "Reads a note." }] },
    { server: "github", tools: [{ name: "github_search" }] },
  ]);
});

test("a run about objectives shows its objectives section, between State and Memory", () => {
  const content = [
    "<guidelines>\nBe brief.\n</guidelines>",
    "<agent_prompt>\nFind leads.\n</agent_prompt>",
    '<state>\n{"objectives":[{"id":"o1"}]}\n</state>',
    '<objectives>\nA snapshot.\n\n<objective id="o1">\ntitle: Ship the export\n</objective>\n</objectives>',
    "<memory>\nNotes.\n</memory>",
  ].join("\n\n");
  const sections = promptSectionsOf(content);
  assert.deepEqual(Object.keys(sections), [
    "guidelines",
    "agent_prompt",
    "state",
    "objectives",
    "memory",
  ]);
  assert.equal(
    sections.objectives,
    'A snapshot.\n\n<objective id="o1">\ntitle: Ship the export\n</objective>',
  );
  assert.equal(sections.state, '{"objectives":[{"id":"o1"}]}');
});

test("a system message's Prompt is read from the element it holds, agent_prompt or task", () => {
  const message = (element: string) =>
    `<guidelines>\nBe brief.\n</guidelines>\n\n<${element}>\nFind leads.\n</${element}>\n\n<state>\nNow.\n</state>`;
  assert.deepEqual(promptSectionsOf(message("agent_prompt")), {
    guidelines: "Be brief.",
    agent_prompt: "Find leads.",
    state: "Now.",
  });
  assert.deepEqual(promptSectionsOf(message("task")), {
    guidelines: "Be brief.",
    task: "Find leads.",
    state: "Now.",
  });
});
