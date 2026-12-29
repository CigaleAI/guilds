/**
 * The size of the agents' homes, as last measured. A home is measured in its instance's running
 * container after whatever may have changed it: a generation, an operator's session in its
 * terminal or browser, and all the container did before it stops.
 */
import type { AgentRow } from "../db/agents.js";
import { setInstanceWorkspaceMib } from "../db/instances.js";
import { bindQuery, type BoundQuery, type Queryable } from "../db/pg.js";
import { within } from "../lib/within.js";
import type { SandboxHandle } from "../sandbox/sdk.js";
import { measureWorkspace } from "../toolbox/code.js";
import { createToolHooks } from "../toolbox/index.js";
import type { OperationFailure } from "./errors.js";
import { maintenanceRun } from "./maintenance.js";

/** The db/ function a home's size is stored through. */
export type HomeSizesDatabase = {
  setInstanceWorkspaceMib: BoundQuery<typeof setInstanceWorkspaceMib>;
};

/** The db/ function a home's size is stored through, on `db`. */
export function homeSizesDatabase(db: Queryable): HomeSizesDatabase {
  return { setInstanceWorkspaceMib: bindQuery(db, setInstanceWorkspaceMib) };
}

/** How long a stop, or the end of a session, waits for a home's size. */
const MEASURE_MS = 30_000;

export class HomeSizes {
  constructor(
    private readonly db: HomeSizesDatabase,
    private readonly measureMs: number = MEASURE_MS,
  ) {}

  /**
   * Measures and stores the home of the instance `agent` was loaded as, for the run it is measured
   * after. The caller keeps the home from being replaced meanwhile, by the agent's lifecycle lock
   * or a generation of the instance.
   */
  async measure(runId: string, agent: AgentRow, sandbox: SandboxHandle): Promise<number> {
    const mib = await measureWorkspace(maintenanceRun(runId, agent, sandbox), createToolHooks());
    await this.db.setInstanceWorkspaceMib(agent.instance_id, mib);
    return mib;
  }

  /**
   * As `measure`, outside a run. Returns the failure of a measure that did not go through in time,
   * which leaves the size stored before.
   */
  async record(agent: AgentRow, sandbox: SandboxHandle): Promise<OperationFailure | null> {
    try {
      await within(this.measure("", agent, sandbox), this.measureMs, "the measure of a home");
      return null;
    } catch (error) {
      return {
        message: "home measure failed",
        fields: { agent_id: agent.id, instance_id: agent.instance_id, operation: "workspace.measure" },
        error,
      };
    }
  }
}
