import { pendingCleanupIds } from "../src/db/machine-cleanup.js";
import { loadToolConfig } from "../src/config/index.js";
import { startErrorReporting } from "../src/error-reporting.js";
import { connect } from "../src/seed/connect.js";
import { applyWorkspaceSweepLocked, keptFolders, type SweepOwners, parseSweepArgs, planWorkspaceSweep } from "../src/sandbox/sweep.js";
import { listMachineIds } from "../src/db/machines.js";
import { protectedHomes } from "../src/db/instances.js";

startErrorReporting();
const args = parseSweepArgs(process.argv.slice(2));
const config = loadToolConfig();
const database = await connect(config.databaseUrl);
try {
  const db = database.pool;
  const owners: SweepOwners = async (client) => ({
    kept: keptFolders(await listMachineIds(client), await protectedHomes(client)),
    pending: await pendingCleanupIds(client),
  });
  const { kept: machines, pending } = await owners(db);
  const planned = planWorkspaceSweep(config.workspaceRoot, machines, args.ageDays).filter((entry) => !pending.has(entry.machineId));
  if (!planned.length) {
    process.stdout.write("sweep-workspaces: no orphans\n");
  } else {
    // The plan can go stale before it is applied: each deletion re-reads the owners under the
    // home-ownership lock and skips a folder that gained one.
    const removed = args.apply ? new Set(await applyWorkspaceSweepLocked(planned, { pool: db, owners, ageDays: args.ageDays })) : new Set<string>();
    for (const entry of planned) {
      const action = !args.apply ? "would remove" : removed.has(entry.path) ? "removed" : "kept (owned or changed since the plan)";
      process.stdout.write(
        `${action} ${entry.path} (${entry.agentId ? `agent ${entry.agentId} on ` : ""}machine ${entry.machineId}, age ${entry.ageDays}d)\n`,
      );
    }
  }
} finally {
  await database.close();
}
