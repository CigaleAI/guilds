import type { AgentRow } from "../db/agents.js";
import { agentHome } from "../lib/agent-file.js";
import { agentSandbox, seatEnvironment } from "../sandbox/index.js";
import type { SandboxHandle } from "../sandbox/sdk.js";
import { createToolRun, type ToolRun } from "../toolbox/index.js";
import { agentSeat } from "./machines.js";

/**
 * A run record for platform work in the sandbox, in the home of the instance `agent` was loaded
 * as: not cancellable, no secrets; its commands run untracked.
 */
export function maintenanceRun(runId: string, agent: AgentRow, sandbox: SandboxHandle): ToolRun {
  const seat = agentSeat(agent);
  return createToolRun({
    run_id: runId,
    agent_id: agent.id,
    guild_id: agent.guild_id,
    instance_id: seat.instanceId,
    sandbox: agentSandbox(sandbox, agentHome(seat.instanceId), seatEnvironment(seat)),
    secrets: {},
  });
}
