/**
 * The db/ functions a generation loop and each of its parts read and write through, each bound
 * to the loop's connection.
 */
import { deleteAgent, getAgent, listAgents } from "../db/agents.js";
import { deleteGuild, getGuild } from "../db/guilds.js";
import { listAgentOpenRequests } from "../db/operator-requests.js";
import { listDeletingAgents, markAgentDeleting } from "../db/instances.js";
import { bindQuery, type Queryable } from "../db/pg.js";
import {
  appendRunError,
  completeGroupDelivery,
  completeRun,
  getRun,
  insertMessage,
  listActiveRuns,
  listRuns,
  listRunSummaries,
  nextGeneration,
  nextSeq,
  reopenRun,
} from "../db/runs.js";
import { getPendingRunWake } from "../db/wakes.js";
import { activeGenerationsDatabase, type ActiveGenerationsDatabase } from "./active-generations.js";
import { codingRunsDatabase, type CodingRunsDatabase } from "./coding.js";
import { modelCompletionDatabase, type ModelCompletionDatabase } from "./completion.js";
import { runEventsDatabase, type RunEventsDatabase } from "./events.js";
import { runGeneratorDatabase, type RunGeneratorDatabase } from "./generate.js";
import { harnessLoopDatabase, type HarnessLoopDatabase } from "./harness-loop.js";
import { harnessMcpDatabase, type HarnessMcpDatabase } from "./harness-mcp.js";
import { homeSizesDatabase, type HomeSizesDatabase } from "./home-sizes.js";
import { instanceLifecycleDatabase, type InstanceLifecycleDatabase } from "./instance-lifecycle.js";
import { agentMachinesDatabase, type AgentMachinesDatabase } from "./machines.js";
import { memoryPressureDatabase, type MemoryPressureDatabase } from "./memory-pressure.js";
import { instanceRuntimesDatabase, type InstanceRuntimesDatabase } from "./runtimes.js";
import { runPreparationDatabase, type RunPreparationDatabase } from "./prepare.js";
import { runSecretsDatabase, type RunSecretsDatabase } from "./run-secrets.js";
import { runsDatabase, type RunsDatabase } from "./runs.js";
import { toolCallsDatabase, type ToolCallsDatabase } from "./tool-calls.js";
import { runVideosDatabase, type RunVideosDatabase } from "./videos.js";
import { runWakesDatabase, type RunWakesDatabase } from "./wakes.js";
import { workspaceLimitsDatabase, type WorkspaceLimitsDatabase } from "./workspace.js";

/** The db/ functions the loop's own run and delete operations read and write through, on `db`. */
function loopDatabase(db: Queryable) {
  return {
    getRun: bindQuery(db, getRun),
    getAgent: bindQuery(db, getAgent),
    getGuild: bindQuery(db, getGuild),
    listAgents: bindQuery(db, listAgents),
    listRuns: bindQuery(db, listRuns),
    listRunSummaries: bindQuery(db, listRunSummaries),
    listActiveRuns: bindQuery(db, listActiveRuns),
    nextGeneration: bindQuery(db, nextGeneration),
    nextSeq: bindQuery(db, nextSeq),
    insertMessage: bindQuery(db, insertMessage),
    appendRunError: bindQuery(db, appendRunError),
    completeRun: bindQuery(db, completeRun),
    reopenRun: bindQuery(db, reopenRun),
    completeGroupDelivery: bindQuery(db, completeGroupDelivery),
    deleteAgent: bindQuery(db, deleteAgent),
    listAgentOpenRequests: bindQuery(db, listAgentOpenRequests),
    deleteGuild: bindQuery(db, deleteGuild),
    getPendingRunWake: bindQuery(db, getPendingRunWake),
    markAgentDeleting: bindQuery(db, markAgentDeleting),
    listDeletingAgents: bindQuery(db, listDeletingAgents),
  };
}

/** The db/ functions a generation loop and each of its parts read and write through. */
export type GenerationDatabase = ActiveGenerationsDatabase &
  RunEventsDatabase &
  AgentMachinesDatabase &
  InstanceRuntimesDatabase &
  MemoryPressureDatabase &
  RunPreparationDatabase &
  ModelCompletionDatabase &
  CodingRunsDatabase &
  WorkspaceLimitsDatabase &
  HomeSizesDatabase &
  ToolCallsDatabase &
  RunSecretsDatabase &
  RunsDatabase &
  RunWakesDatabase &
  RunVideosDatabase &
  HarnessLoopDatabase &
  HarnessMcpDatabase &
  RunGeneratorDatabase &
  ReturnType<typeof loopDatabase> &
  Omit<InstanceLifecycleDatabase, "getAgent">;

/** The db/ functions a generation loop and each of its parts read and write through, on `db`. */
export function generationDatabase(db: Queryable): GenerationDatabase {
  return {
    ...activeGenerationsDatabase(db),
    ...runEventsDatabase(db),
    ...agentMachinesDatabase(db),
    ...instanceRuntimesDatabase(db),
    ...memoryPressureDatabase(db),
    ...runPreparationDatabase(db),
    ...modelCompletionDatabase(db),
    ...codingRunsDatabase(db),
    ...workspaceLimitsDatabase(db),
    ...homeSizesDatabase(db),
    ...toolCallsDatabase(db),
    ...runSecretsDatabase(db),
    ...runsDatabase(db),
    ...runWakesDatabase(db),
    ...runVideosDatabase(db),
    ...harnessLoopDatabase(db),
    ...harnessMcpDatabase(db),
    ...runGeneratorDatabase(db),
    ...loopDatabase(db),
    ...instanceLifecycleDatabase(db),
  };
}
