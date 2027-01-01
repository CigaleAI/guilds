import assert from "node:assert/strict";
import { test } from "node:test";
import { exportFileName, renderGuildExport, type GuildExport } from "../../src/studio/export.js";

const guild: GuildExport = {
  guild: { name: "newsroom", about: "Daily briefings.", description: "Scout finds, writer writes." },
  exported_at: "2026-01-02T03:04:05.000Z",
  agents: [
    {
      name: "scout",
      focus: "Finds stories",
      model: "test/model",
      prompt: { version: 3, content: "# Role\n\nFind stories.\n\n```\nquery\n```\n" },
      memory: { version: 0, content: "" },
      routines: [
        { description: "Morning sweep", label: "Every day at 08:00", cron: "0 8 * * *", paused: true, instruction: "Sweep the feeds." },
      ],
      scripts: [
        { name: "tally", description: "Counts stories", parameters: { type: "object", properties: {} }, source: "print(1)\n" },
      ],
    },
  ],
  notes: [{ display_path: "org/o/notes/rules.md", title: "rules.md", version: 2, content: "Cite sources.\n" }],
  tables: [
    {
      name: "leads",
      display_path: "org/o/tables/leads",
      guild: "newsroom",
      purpose: "Story leads",
      records: 1,
      columns: [{ name: "status", type: "text", values: ["new", "done"], required: true, description: "Where it | stands" }],
    },
  ],
  files: [{ display_path: "org/o/files/logo.png", bytes: 120 }],
};

test("the export prints the guild, each agent's prompts, and its state as one document", () => {
  const text = renderGuildExport(guild);
  assert.ok(text.startsWith("# newsroom\n\nExported from Studio on 2026-01-02T03:04:05.000Z: 1 agent, 1 routine, 1 note, 1 table, 1 file.\n"));
  assert.ok(text.includes("### scout\n\nFinds stories\n\n- **Model:** test/model\n- **Routines:** 1\n- **Scripts:** 1\n"));
  assert.ok(text.includes("#### Memory (version 0)\n\n_Empty._\n"));
  assert.ok(
    text.includes("##### Routine 1: Morning sweep\n\n- **Wakes:** Every day at 08:00 (`0 8 * * *`)\n- **Status:** paused\n\n```markdown\nSweep the feeds.\n```\n"),
  );
  assert.ok(text.includes("##### Script: tally\n\nCounts stories\n\nParameters:\n\n```json\n"));
  assert.ok(text.includes("```python\nprint(1)\n```\n"));
  assert.ok(text.includes("### rules.md\n\n`org/o/notes/rules.md` · version 2\n\n```markdown\nCite sources.\n```\n"));
  assert.ok(text.includes("`org/o/tables/leads` · guild newsroom · 1 record\n\nStory leads\n"));
  assert.ok(text.includes("| status | text: new, done | yes |  | Where it \\| stands |"));
  assert.ok(text.endsWith("## Files\n\n- `org/o/files/logo.png` (120 bytes)\n"));
});

test("a prompt that holds a fence is printed in a longer one", () => {
  const text = renderGuildExport(guild);
  assert.ok(text.includes("#### Prompt (version 3)\n\n````markdown\n# Role\n\nFind stories.\n\n```\nquery\n```\n````\n"));
});

test("a guild with nothing in a section says so", () => {
  const text = renderGuildExport({ ...guild, agents: [], notes: [], tables: [], files: [] });
  assert.ok(text.endsWith("## Agents\n\n_None._\n\n## Notes\n\n_None._\n\n## Tables\n\n_None._\n\n## Files\n\n_None._\n"));
});

test("the export is saved under the guild's name", () => {
  assert.equal(exportFileName("newsroom"), "newsroom prompts.md");
});
