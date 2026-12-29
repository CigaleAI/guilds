// The Studio tools that change what another guild reads or how its agents are described: reading who a
// note or a file is shared with, and the two edits the operator applies or declines.

import { Type, type Static } from "typebox";
import { rowDisplayPath } from "../artifacts/store.js";
import { agentProfileEditRequest, STUDIO_AGENT_PROFILE_TOOL } from "./agent-profiles.js";
import { studioTool } from "./arguments.js";
import { EditAgentProfileArguments, EditFileAccessArguments } from "./edit-arguments.js";
import { fileAccessEditRequest, fileReachOperators, loadFileAccess, requireFileAt, STUDIO_FILE_ACCESS_TOOL } from "./file-access.js";
import { truncatePayload } from "./paging.js";
import { editScope } from "./source-guild.js";
import { wrapEvidence } from "./system.js";
import type { StudioTool } from "./tools.js";

const GetFileAccessArguments = Type.Object({
  display_path: Type.String({
    description: "Display path of a note or file from studio_find_artifacts or studio_find_focused_files. Required.",
  }),
});
type GetFileAccessArguments = Static<typeof GetFileAccessArguments>;

export const studioGetFileAccess: StudioTool = studioTool({
  name: "studio_get_file_access",
  description:
    "Read who one note or file of the source guild or the focused guild is shared with: its stable id, its home guild, each grant, and the access_revision studio_edit_file_access takes. Grants of guilds the operator cannot see are left out.",
  parameters: GetFileAccessArguments,
  async run(deps, call, input: GetFileAccessArguments) {
    const operators = await fileReachOperators(deps.db, call, call.session.id);
    const file = await requireFileAt(deps, operators, input.display_path);
    const { entries, revision } = await loadFileAccess(deps.db, operators[0] ?? call, file);
    return truncatePayload({
      file_id: file.target.id,
      kind: file.target.kind,
      display_path: rowDisplayPath(file.row),
      version: file.row.version,
      home_guild_id: file.row.origin_guild_id,
      grants: entries.map((entry) => ({
        type: entry.type,
        id: entry.id,
        mode: entry.mode,
        guild_id: entry.guild_id,
        name: wrapEvidence({ source: "access_subject", coordinates: { id: entry.id }, body: entry.name }),
      })),
      access_revision: revision,
    });
  },
});

export const studioEditFileAccess: StudioTool = studioTool({
  name: STUDIO_FILE_ACCESS_TOOL,
  description:
    "Propose sharing one existing note or file with other guilds, or revoking a guild's grant. Nothing is written: the turn pauses and the operator applies or declines. Read the file with studio_get_file_access first and pass its file_id, kind, and access_revision. The operator must administer every guild named. Only the named guilds' grants change: nothing is copied, no other file is shared, and the home guild's grant is never lowered.",
  parameters: EditFileAccessArguments,
  async run(deps, call, input: EditFileAccessArguments) {
    return fileAccessEditRequest(deps, editScope(call), input);
  },
});

export const studioEditAgentProfile: StudioTool = studioTool({
  name: STUDIO_AGENT_PROFILE_TOOL,
  description:
    "Propose a new name, focus, or Task for one agent of the focused guild; a field left out stays as it is. Nothing is written: the turn pauses and the operator applies or declines. The operator must administer the guild. Read the agent with studio_get_focused_agent first and pass its guild_id, agent_id, and revision. An agent of the source guild takes its Task from studio_create_task_draft instead.",
  parameters: EditAgentProfileArguments,
  async run(deps, call, input: EditAgentProfileArguments) {
    return agentProfileEditRequest(deps, editScope(call), input);
  },
});
