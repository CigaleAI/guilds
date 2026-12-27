// Studio access proposals as the build at commit 04fd976d recorded them, when the routine tools were
// named `schedule_*`: the arguments of each `studio_edit_access` call, and the widget it returned,
// verbatim.
//
// Each was captured by calling `studioEditAccess.handler` in a checkout of 04fd976d on a fresh
// database holding the seed that `openProposalBox` in
// test/integration/studio-routine-proposals.test.ts writes: the guild `guild_rp`; its agent `a_rp`
// named `archivist`; a guild binding that turns `schedule_delete` off; and an organisation login to
// Notion that lists one tool, `notion_schedule_delete`. The hashes bind that seed: a change to it, or
// to the native tools, needs the proposals captured again from 04fd976d with the same seed.

import type { EditAccessArguments } from "../../src/studio/edit-arguments.js";
import type { StudioEditWidget } from "../../src/studio/edit-request.js";

/** One `studio_edit_access` call and the widget it returned. */
export type RecordedAccessProposal = { args: EditAccessArguments; widget: StudioEditWidget };

/** Turns on the routine tool `schedule_delete`. */
export const PRE_UPGRADE_ROUTINE_PROPOSAL: RecordedAccessProposal = {
  args: {
    agent_id: "archivist",
    native_tools: {
      schedule_delete: "on",
    },
    reason: "Its Task needs it.",
  },
  widget: {
    widget: "studio_edit_request",
    await_operator: true,
    status: "awaiting_operator",
    title: "Change archivist's access",
    reason: "Its Task needs it.",
    edit: {
      kind: "access",
      target: {
        agent_id: "a_rp",
        agent_name: "archivist",
      },
      base_hash: "04cfae14c2c2ae51d3b0e8ee28e1be7b111893a156c0688e208f807037ff6f3d",
      proposed_hash: "0cc90d03fe561e8af3a89f325da01109a893cd8600b6252a250cefe4528399db",
      lines: {
        added: 1,
        removed: 1,
      },
      effects: [
        "Takes effect from archivist's next run; a run already going keeps what it started with.",
      ],
      changes: [
        {
          kind: "native_tool",
          id: "schedule_delete",
          label: "schedule_delete",
          setting: "on",
        },
      ],
      widens: true,
    },
    hint: "Nothing is written yet. The operator applies or declines this edit; their reply says which.",
  },
};

/** Turns off `wake_after`, whose name is the same in both builds. */
export const PRE_UPGRADE_WAKE_PROPOSAL: RecordedAccessProposal = {
  args: {
    agent_id: "archivist",
    native_tools: {
      wake_after: "off",
    },
    reason: "Its Task needs it.",
  },
  widget: {
    widget: "studio_edit_request",
    await_operator: true,
    status: "awaiting_operator",
    title: "Change archivist's access",
    reason: "Its Task needs it.",
    edit: {
      kind: "access",
      target: {
        agent_id: "a_rp",
        agent_name: "archivist",
      },
      base_hash: "04cfae14c2c2ae51d3b0e8ee28e1be7b111893a156c0688e208f807037ff6f3d",
      proposed_hash: "8b79bf15474eb001ab14f3e60b6372d2b1b31b6d32876f3ce6bc47f160b83c6a",
      lines: {
        added: 1,
        removed: 1,
      },
      effects: [
        "Takes effect from archivist's next run; a run already going keeps what it started with.",
      ],
      changes: [
        {
          kind: "native_tool",
          id: "wake_after",
          label: "wake_after",
          setting: "off",
        },
      ],
      widens: false,
    },
    hint: "Nothing is written yet. The operator applies or declines this edit; their reply says which.",
  },
};
