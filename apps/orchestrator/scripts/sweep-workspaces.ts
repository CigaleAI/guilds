import { pendingCleanupIds } from "../src/db/machine-cleanup.js";
import { loadToolConfig } from "../src/config/index.js";
import { startErrorReporting } from "../src/error-reporting.js";
import { connect } from "../src/seed/connect.js";
import { applyWorkspaceSweep, keptFolders, parseSweepArgs, planWorkspaceSweep } from "../src/sandbox/sweep.js";
import { listMachineIds } from "../src/db/machines.js";
import { protectedHomes } from "../src/db/instances.js";

startErrorReporting();
const args = parseSweepArgs(process.argv.slice(2));
const config = loadToolConfig();
const database = await connect(config.databaseUrl);
try {
  const db = database.pool;
  const machines = keptFolders(await listMachineIds(db), await protectedHomes(db));
  const pending = await pendingCleanupIds(db);
  const planned = planWorkspaceSweep(config.workspaceRoot, machines, args.ageDays).filter((entry) => !pending.has(entry.machineId));
  if (!planned.length) {
    process.stdout.write("sweep-workspaces: no orphans\n");
  } else {
    for (const entry of planned) {
      const action = args.apply ? "removed" : "would remove";
      process.stdout.write(
        `${action} ${entry.path} (${entry.agentId ? `agent ${entry.agentId} on ` : ""}machine ${entry.machineId}, age ${entry.ageDays}d)\n`,
      );
    }
    if (args.apply) {
      applyWorkspaceSweep(planned);
    }
  }
} finally {
  await database.close();
}
