// The Studio tools for what a source-guild agent is offered: its native tools, scripts, secrets, and
// connections, one script's source, and a proposed change to its access.

import { Type, type Static } from "typebox";
import type { AgentScript } from "../scripts/catalog.js";
import { ScriptError } from "../scripts/validation.js";
import { NATIVE_TOOLS } from "../seed/catalog.js";
import { studioTool } from "./arguments.js";
import { EditAccessArguments } from "./edit-arguments.js";
import { reachableConnection, sessionReadGrants } from "./connections.js";
import { accessEditRequest } from "./edits.js";
import { StudioUnprocessableError } from "./errors.js";
import { sliceStudioBytes, truncatePayload } from "./paging.js";
import { projectAgentAccess } from "./preview.js";
import { editScope, resolveHandle } from "./source-guild.js";
import { wrapEvidence } from "./system.js";
import type { StudioTool } from "./tools.js";

const GetAgentAccessArguments = Type.Object({
  agent_id: Type.String({ description: "Source-guild agent id or name. Required." }),
});
type GetAgentAccessArguments = Static<typeof GetAgentAccessArguments>;

export const studioGetAgentAccess: StudioTool = studioTool({
  name: "studio_get_agent_access",
  description:
    "Inspect what one source-guild agent is offered at run start: native tools, scripts, secret names, and MCP connections with their listed tools. Withheld lists name what the agent could be offered but is not. Each connection says whether you may read through it now (studio_granted).",
  parameters: GetAgentAccessArguments,
  async run(deps, call, input: GetAgentAccessArguments) {
    const agent = await resolveHandle(deps, call, input.agent_id);
    const access = await projectAgentAccess(deps.preview, agent);
    const holdsGrant = await sessionReadGrants(deps.db, call.session, call.user);
    const granted = new Set<string>();
    for (const { id } of access.connections) {
      const login = await reachableConnection(deps.db, call.orgId, call.sourceGuildId, id);
      if (login && holdsGrant(login)) {
        granted.add(id);
      }
    }
    return truncatePayload({
      agent_id: agent.id,
      name: agent.name,
      native_tools: access.native_tools,
      withheld_native_tools: NATIVE_TOOLS.filter((name) => !access.native_tools.includes(name)),
      scripts: access.scripts,
      secrets: access.secrets,
      connections: access.connections.map((connection) => ({
        id: connection.id,
        server: connection.server,
        owner_scope: connection.owner_scope,
        account_hint: connection.account_hint,
        status: connection.status,
        server_enabled: connection.server_enabled,
        offered_tools: connection.offered_tools,
        withheld_tools: connection.tools
          .map((tool) => tool.name)
          .filter((name) => !connection.offered_tools.includes(name)),
        studio_granted: granted.has(connection.id),
        studio_readable_tools: connection.tools.filter((tool) => tool.read_only).map((tool) => tool.name),
      })),
    });
  },
});

const GetScriptArguments = Type.Object({
  agent_id: Type.String({ description: "Source-guild agent id or name. Required." }),
  name: Type.String({ description: "Script name. Required." }),
  cursor: Type.Optional(Type.String()),
});
type GetScriptArguments = Static<typeof GetScriptArguments>;

export const studioGetScript: StudioTool = studioTool({
  name: "studio_get_script",
  description:
    "Read the source of one script owned by a source-guild agent. Script names come from the State projection or studio_get_agent_access.",
  parameters: GetScriptArguments,
  async run(deps, call, input: GetScriptArguments) {
    const agent = await resolveHandle(deps, call, input.agent_id);
    let script: AgentScript;
    try {
      script = await deps.preview.scripts.get(agent.id, input.name);
    } catch (error) {
      if (error instanceof ScriptError) {
        throw new StudioUnprocessableError(error.message);
      }
      throw error;
    }
    const sliced = sliceStudioBytes(script.source, input.cursor);
    return {
      agent_id: agent.id,
      name: script.name,
      description: script.description,
      parameters: script.parameters,
      source_hash: script.source_hash,
      ownership: "agent-owned",
      editable: false,
      content: wrapEvidence({
        source: "script",
        coordinates: { agent_id: agent.id, name: script.name, source_hash: script.source_hash },
        body: sliced.text,
      }),
      ...(sliced.next_cursor ? { next_cursor: sliced.next_cursor } : {}),
      ...(sliced.truncated ? { truncated: true } : {}),
    };
  },
});

export const studioEditAccess: StudioTool = studioTool({
  name: "studio_edit_access",
  description:
    "Propose what one source-guild agent is offered: native tools, whole connections, and single connection tools. Each entry sets the agent's own overlay: on, off, or inherit (drop the overlay and take the guild's setting). Entries left out stay as they are. Nothing is written: the turn pauses and the operator applies or declines. Read the agent with studio_get_agent_access first. The browser, harness, scripting, and memory switches are agent configuration, not access.",
  parameters: EditAccessArguments,
  async run(deps, call, input: EditAccessArguments) {
    const agent = await resolveHandle(deps, call, input.agent_id);
    return accessEditRequest(deps, editScope(call), agent.id, input);
  },
});
