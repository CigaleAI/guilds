/**
 * The size of the agents' homes, as last measured. A home is measured in its instance's running
 * container after whatever may have changed it: a generation, an operator's session in its
 * terminal or browser, and all the container did before it stops.
 */
import type { AgentRow } from "../db/agents.js";
import { setInstanceWorkspaceMib } from "../db/instances.js";
import { bindQuery, type BoundQuery, type Queryable } from "../db/pg.js";
import type { InstanceId } from "../lib/instance-ids.js";
import { KeyedLock } from "../lib/lock.js";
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

/** A home's size as this process last stored it, and the measure it is from, by its place in the order they began. */
type StoredSize = { mib: number; measure: number };

export class HomeSizes {
  /** How many measures began. */
  private begun = 0;
  private readonly stored = new Map<InstanceId, StoredSize>();
  /** One write of a home's size at a time, by instance id. */
  private readonly writes = new KeyedLock();

  constructor(private readonly db: HomeSizesDatabase) {}

  /**
   * Measures and stores the home of the instance `agent` was loaded as, for the run it is measured
   * after, or for none when `runId` is empty. Measures of one home may overlap: one that ends after a
   * later one was stored read an older home, and is dropped. Returns the size stored by then. The
   * caller keeps the home from being replaced meanwhile, by the agent's lifecycle lock or a
   * generation of the instance.
   */
  async measure(runId: string, agent: AgentRow, sandbox: SandboxHandle): Promise<number> {
    this.begun += 1;
    const measure = this.begun;
    const mib = await measureWorkspace(maintenanceRun(runId, agent, sandbox), createToolHooks());
    return this.writes.run(agent.instance_id, () => this.store(agent.instance_id, { mib, measure }));
  }

  /** Stores the size unless a later measure's is stored; returns the one that stands. */
  private async store(instanceId: InstanceId, size: StoredSize): Promise<number> {
    const last = this.stored.get(instanceId);
    if (last !== undefined && last.measure > size.measure) {
      return last.mib;
    }
    await this.db.setInstanceWorkspaceMib(instanceId, size.mib);
    this.stored.set(instanceId, size);
    return size.mib;
  }
}
