// The Studio tools for the focused guild: moving the focus, and reading that guild's agents, notes,
// and files as the operator. A focus scopes what these tools read and gives no right of its own.

import { Type, type Static } from "typebox";
import { rowDisplayPath } from "../artifacts/store.js";
import { listAgents } from "../db/agents.js";
import { listGuildArtifacts } from "../db/artifact-lists.js";
import { guildRole } from "../guilds/operators.js";
import { studioActor } from "./actor.js";
import { agentProfileRevision } from "./agent-profiles.js";
import { studioTool } from "./arguments.js";
import { STUDIO_ARTIFACT_LIST_MAX, STUDIO_DEFAULT_LIMIT } from "./constants.js";
import { StudioUnprocessableError } from "./errors.js";
import { requireFileAt } from "./file-access.js";
import { clearLostFocus, requireFocusedGuild, requireOperatorGuild, STUDIO_FOCUS_GUILD_TOOL } from "./guild-focus.js";
import { clampLimit, cursorOffset, sliceStudioBytes, truncatePayload } from "./paging.js";
import { requireGuildAgent } from "./source-guild.js";
import { wrapEvidence } from "./system.js";
import type { StudioTool } from "./tools.js";

const FocusGuildArguments = Type.Object({
  guild_id: Type.Optional(
    Type.String({ description: "A guild id from studio_list_guilds. Null or left out clears the focus." }),
  ),
});
type FocusGuildArguments = Static<typeof FocusGuildArguments>;

export const studioFocusGuild: StudioTool = studioTool({
  name: STUDIO_FOCUS_GUILD_TOOL,
  description:
    "Focus one other guild of the organisation the operator can see, switch to another, or clear the focus with null. The focus scopes studio_list_focused_agents, studio_get_focused_agent, studio_find_focused_files, and studio_get_focused_file; it gives no right and lasts for this session. Changing it makes every pending studio_edit_file_access and studio_edit_agent_profile request inapplicable, so finish those first.",
  parameters: FocusGuildArguments,
  async run(deps, call, input: FocusGuildArguments) {
    await clearLostFocus(deps.db, call, call.session.id);
    if (input.guild_id === undefined) {
      return { focused_guild_id: null };
    }
    if (input.guild_id === call.sourceGuildId) {
      throw new StudioUnprocessableError("this is the source guild; its own tools read it without a focus");
    }
    const guild = await requireOperatorGuild(deps.db, call, input.guild_id);
    const role = guildRole(guild, call.user.id);
    return {
      focused_guild_id: guild.id,
      name: wrapEvidence({ source: "guild_name", coordinates: { guild_id: guild.id }, body: guild.name }),
      operator_role: role ?? "viewer",
      editable: role === "admin",
    };
  },
});

const ListFocusedAgentsArguments = Type.Object({
  cursor: Type.Optional(Type.String()),
  limit: Type.Optional(Type.Integer()),
});
type ListFocusedAgentsArguments = Static<typeof ListFocusedAgentsArguments>;

export const studioListFocusedAgents: StudioTool = studioTool({
  name: "studio_list_focused_agents",
  description: "List the focused guild's agents: each one's id, name, and focus.",
  parameters: ListFocusedAgentsArguments,
  async run(deps, call, input: ListFocusedAgentsArguments) {
    const { guild } = await requireFocusedGuild(deps.db, call, call.session.id);
    const limit = clampLimit(input.limit, STUDIO_DEFAULT_LIMIT, STUDIO_ARTIFACT_LIST_MAX);
    const offset = cursorOffset(input.cursor);
    const agents = await listAgents(deps.db, guild.id);
    const slice = agents.slice(offset, offset + limit);
    return truncatePayload({
      guild_id: guild.id,
      agents: slice.map((agent) => ({
        agent_id: agent.id,
        name: agent.name,
        focus: wrapEvidence({ source: "agent_focus", coordinates: { agent_id: agent.id }, body: agent.focus }),
      })),
      next_cursor: offset + slice.length < agents.length ? String(offset + slice.length) : null,
    });
  },
});

const GetFocusedAgentArguments = Type.Object({
  agent_id: Type.String({ description: "The agent's id from studio_list_focused_agents. Required." }),
  cursor: Type.Optional(Type.String()),
});
type GetFocusedAgentArguments = Static<typeof GetFocusedAgentArguments>;

export const studioGetFocusedAgent: StudioTool = studioTool({
  name: "studio_get_focused_agent",
  description:
    "Read one agent of the focused guild: its name, focus, and Task, and the revision studio_edit_agent_profile takes. Its Memory, configuration, tools, and secrets are not read.",
  parameters: GetFocusedAgentArguments,
  async run(deps, call, input: GetFocusedAgentArguments) {
    const { guild } = await requireFocusedGuild(deps.db, call, call.session.id);
    const agent = await requireGuildAgent(deps.db, guild.id, call.orgId, input.agent_id);
    const task = sliceStudioBytes(agent.task, input.cursor);
    return {
      guild_id: guild.id,
      agent_id: agent.id,
      name: agent.name,
      focus: wrapEvidence({ source: "agent_focus", coordinates: { agent_id: agent.id }, body: agent.focus }),
      task: wrapEvidence({
        source: "task",
        coordinates: { agent_id: agent.id, version: agent.task_version },
        body: task.text,
      }),
      revision: agentProfileRevision(agent),
      editable: guildRole(guild, call.user.id) === "admin",
      next_cursor: task.next_cursor,
    };
  },
});

const FindFocusedFilesArguments = Type.Object({
  query: Type.Optional(Type.String({ description: "Text to find in names, titles, and bodies." })),
  cursor: Type.Optional(Type.String()),
  limit: Type.Optional(Type.Integer()),
});
type FindFocusedFilesArguments = Static<typeof FindFocusedFilesArguments>;

export const studioFindFocusedFiles: StudioTool = studioTool({
  name: "studio_find_focused_files",
  description:
    "Find the notes and files whose access list names the focused guild, one of its agents, or the organisation, and that the operator can read.",
  parameters: FindFocusedFilesArguments,
  async run(deps, call, input: FindFocusedFilesArguments) {
    const { guild, operator } = await requireFocusedGuild(deps.db, call, call.session.id);
    const limit = clampLimit(input.limit, STUDIO_DEFAULT_LIMIT, STUDIO_ARTIFACT_LIST_MAX);
    const offset = cursorOffset(input.cursor);
    const reader = studioActor(operator);
    const rows = [
      ...(await listGuildArtifacts(deps.db, reader, guild.id, "note")),
      ...(await listGuildArtifacts(deps.db, reader, guild.id, "file")),
    ];
    const query = (input.query ?? "").trim().toLowerCase();
    const found = rows.filter((row) =>
      [row.key, row.title, row.content_text].some((text) => (text ?? "").toLowerCase().includes(query)),
    );
    const slice = found.slice(offset, offset + limit);
    return {
      guild_id: guild.id,
      files: slice.map((row) => ({
        display_path: rowDisplayPath(row),
        kind: row.kind,
        version: row.version,
        title: row.title,
        trust: "untrusted",
      })),
      next_cursor: offset + slice.length < found.length ? String(offset + slice.length) : null,
    };
  },
});

const GetFocusedFileArguments = Type.Object({
  display_path: Type.String({ description: "Display path from studio_find_focused_files. Required." }),
  cursor: Type.Optional(Type.String()),
});
type GetFocusedFileArguments = Static<typeof GetFocusedFileArguments>;

export const studioGetFocusedFile: StudioTool = studioTool({
  name: "studio_get_focused_file",
  description: "Read one note or file of the focused guild by display path. A file without text reads as empty.",
  parameters: GetFocusedFileArguments,
  async run(deps, call, input: GetFocusedFileArguments) {
    const { operator } = await requireFocusedGuild(deps.db, call, call.session.id);
    const { row } = await requireFileAt(deps, [operator], input.display_path);
    const displayPath = rowDisplayPath(row);
    const body = sliceStudioBytes(row.content_text ?? "", input.cursor);
    return {
      display_path: displayPath,
      kind: row.kind,
      title: row.title,
      version: row.version,
      content: wrapEvidence({
        source: "artifact",
        coordinates: { display_path: displayPath, version: row.version },
        body: body.text,
      }),
      next_cursor: body.next_cursor,
    };
  },
});
