/**
 * The size of the agents' homes, as last measured. A home is measured in its instance's running
 * container after whatever may have changed it: a generation, an operator's session in its
 * terminal or browser, and all the container did before it stops.
 */
import type { AgentRow } from "../db/agents.js";
import { setInstanceWorkspaceMib } from "../db/instances.js";
import { bindQuery, type BoundQuery, type Queryable } from "../db/pg.js";
import type { SandboxHandle } from "../sandbox/sdk.js";
import { measureWorkspace } from "../toolbox/code.js";
import { createToolHooks } from "../toolbox/index.js";
import { maintenanceRun } from "./maintenance.js";

/** The db/ function a home's size is stored through. */
export type HomeSizesDatabase = {
  setInstanceWorkspaceMib: BoundQuery<typeof setInstanceWorkspaceMib>;
};

/** The db/ function a home's size is stored through, on `db`. */
export function homeSizesDatabase(db: Queryable): HomeSizesDatabase {
  return { setInstanceWorkspaceMib: bindQuery(db, setInstanceWorkspaceMib) };
}

export class HomeSizes {
  constructor(private readonly db: HomeSizesDatabase) {}

  /**
   * Measures and stores the home of the instance `agent` was loaded as, for the run it is measured
   * after, or for none when `runId` is empty. The caller keeps the home from being replaced meanwhile, by the agent's lifecycle lock
   * or a generation of the instance.
   */
  async measure(runId: string, agent: AgentRow, sandbox: SandboxHandle): Promise<number> {
    const mib = await measureWorkspace(maintenanceRun(runId, agent, sandbox), createToolHooks());
    await this.db.setInstanceWorkspaceMib(agent.instance_id, mib);
    return mib;
  }
}
