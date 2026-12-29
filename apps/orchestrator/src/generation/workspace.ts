import { DEFAULT_MAX_WORKSPACE_MIB } from "../agents/config.js";
import type { AgentRow } from "../db/agents.js";
import { setInstanceWorkspaceMib } from "../db/instances.js";
import { getMachine } from "../db/machines.js";
import { bindQuery, type BoundQuery, type Queryable } from "../db/pg.js";
import { DEFAULT_MACHINE_MAX_WORKSPACE_MIB, type AgentConfig } from "../db/schema/index.js";
import { agentHome } from "../lib/agent-file.js";
import { errorMessage } from "../observability/log.js";
import { agentSandbox, seatEnvironment } from "../sandbox/index.js";
import type { SandboxHandle } from "../sandbox/sdk.js";
import { measureWorkspace } from "../toolbox/code.js";
import { createToolHooks, createToolRun, type ToolRun } from "../toolbox/index.js";
import type { ActiveGenerations } from "./active-generations.js";
import type { OperationFailure } from "./errors.js";
import type { RunEventBus, RunGeneration } from "./events.js";
import { agentSeat } from "./machines.js";

export const DEFAULT_WORKSPACE_MAX_MIB = DEFAULT_MAX_WORKSPACE_MIB;

/** Host-wide workspace cap; an agent's `max_workspace_mib` cannot take effect above this. */
export function workspaceMaxMib(env: NodeJS.ProcessEnv = process.env): number {
  const value = Number(env.WORKSPACE_MAX_MIB ?? DEFAULT_WORKSPACE_MAX_MIB);
  return Number.isInteger(value) && value > 0 ? value : DEFAULT_WORKSPACE_MAX_MIB;
}

/** The workspace cap this agent is held to: its own max, and never above the host cap. */
export function agentWorkspaceMaxMib(
  config: Pick<AgentConfig, "max_workspace_mib">,
  env: NodeJS.ProcessEnv = process.env,
): number {
  return Math.min(config.max_workspace_mib, workspaceMaxMib(env));
}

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

/** The db/ functions the workspace sizes are kept through. */
export type WorkspaceLimitsDatabase = {
  setInstanceWorkspaceMib: BoundQuery<typeof setInstanceWorkspaceMib>;
  getMachine: BoundQuery<typeof getMachine>;
};

/** The db/ functions the workspace sizes are kept through, on `db`. */
export function workspaceLimitsDatabase(db: Queryable): WorkspaceLimitsDatabase {
  return {
    setInstanceWorkspaceMib: bindQuery(db, setInstanceWorkspaceMib),
    getMachine: bindQuery(db, getMachine),
  };
}

/** A size held to its limit: the agent's home, or every home on the machine that stores it. */
type WorkspaceCheck = { limit: number; mib: number | null; what: string };

/**
 * The disk limits of a generation: the agent's home under its `max_workspace_mib` (and the host
 * `WORKSPACE_MAX_MIB`), and every home on the machine that
 * stores it, as last measured, under that machine's `max_workspace_mib`.
 */
export class WorkspaceLimits {
  constructor(
    private readonly db: WorkspaceLimitsDatabase,
    private readonly events: RunEventBus,
    /** The agents' lifecycle locks: a measure takes its agent's shared, so it never reads a home being replaced. */
    private readonly lifecycle: Pick<ActiveGenerations, "withLifecycle">,
  ) {}

  /**
   * Whether the generation may start. The sizes stored after the last generations decide; when one
   * is over, the agent's home is measured again, so space the operator freed from the CLI tab
   * counts. A generation that may not start records why.
   */
  async hasRoom(turn: RunGeneration, agent: AgentRow, sandbox: SandboxHandle): Promise<boolean> {
    if (overLimit(agent) === undefined) {
      return true;
    }
    let measured: AgentRow;
    try {
      measured = await this.measureAgain(turn.runId, agent, sandbox);
    } catch (error) {
      await this.events.recordError(turn, "workspace.measure", error);
      return false;
    }
    const over = overLimit(measured);
    if (over !== undefined) {
      const message = `${over.what} holds ${over.mib} MiB, above the ${over.limit} MiB limit; free space from the CLI tab`;
      await this.events.recordError(turn, "workspace.full", new Error(message));
    }
    return over === undefined;
  }

  /** The agent with its home measured and stored, and the disk of the machine that stores it. */
  private async measureAgain(runId: string, agent: AgentRow, sandbox: SandboxHandle): Promise<AgentRow> {
    const mib = await measureWorkspace(maintenanceRun(runId, agent, sandbox), createToolHooks());
    await this.db.setInstanceWorkspaceMib(agent.instance_id, mib);
    const machine = await this.db.getMachine(agent.org_id, agent.home_machine_id);
    return { ...agent, instance_workspace_mib: mib, home_machine_workspace_mib: machine?.workspace_mib ?? null };
  }

  /**
   * Measures the agent's home and stores its size; returns the failure of a measure that did not
   * go through, which leaves the size stored before.
   */
  async recordSize(runId: string, agent: AgentRow, sandbox: SandboxHandle): Promise<OperationFailure | null> {
    const run = maintenanceRun(runId, agent, sandbox);
    try {
      await this.lifecycle.withLifecycle(agent.id, "shared", async () => {
        await this.db.setInstanceWorkspaceMib(agent.instance_id, await measureWorkspace(run, createToolHooks()));
      });
      return null;
    } catch (error) {
      return {
        message: errorMessage(error),
        fields: { run_id: runId, agent_id: agent.id, operation: "workspace.measure" },
        error,
      };
    }
  }
}

/** The first size over its limit, when one is; a size never measured is over none. */
function overLimit(agent: AgentRow): WorkspaceCheck | undefined {
  const checks: WorkspaceCheck[] = [
    { limit: agentWorkspaceMaxMib(agent.config), mib: agent.instance_workspace_mib, what: "the agent's home" },
    {
      limit: agent.home_machine_max_workspace_mib ?? DEFAULT_MACHINE_MAX_WORKSPACE_MIB,
      mib: agent.home_machine_workspace_mib,
      what: `machine ${agent.home_machine_name}`,
    },
  ];
  return checks.find((check) => check.mib !== null && check.mib > check.limit);
}
