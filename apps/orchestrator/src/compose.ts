import { startCleanup } from "./machines/cleanup.js";
import { startReconciling } from "./generation/runtimes.js";
import type { Queryable } from "./db/pg.js";
import { SandboxError } from "./sandbox/sdk.js";
import type { FastifyInstance } from "fastify";
import { buildApp, buildHarnessMcpApp } from "./app.js";
import { ArtifactFiles } from "./artifacts/files.js";
import { artifactStore } from "./artifacts/store.js";
import { attachmentService } from "./attachments/index.js";
import { FileBlobStore, MemoryBlobStore } from "./lib/blob-store.js";
import { BuilderService } from "./builder/index.js";
import { CapabilityService } from "./capabilities/index.js";
import { decodeMasterKey, type AppConfig } from "./config/index.js";
import { connect } from "./seed/connect.js";
import { setOperatorEmail } from "./seed/operator.js";
import {
  extensionBlobStore,
  extensionConnectors,
  extensionModelCredentials,
  extensionPolicy,
  extensionSandboxes,
  type SandboxProvider,
  type ServerExtension,
} from "./extension.js";
import { AdmissionCoordinator } from "./admission/coordinator.js";
import { generationLoop } from "./generation/index.js";
import { coreModelCredentials } from "./llm/credentials.js";
import { modelsService } from "./llm/models.js";
import { closeTokenCounter } from "./llm/tokens.js";
import { layOutAgentHomes } from "./machines/layout.js";
import { mcpPool, TOOLS_TTL_MS } from "./mcp/pool.js";
import { loginRetirement } from "./mcp/service.js";
import { NotesStore } from "./notes/store.js";
import { startRuntimeMetrics } from "./observability/runtime.js";
import { openPolicy } from "./policy/index.js";
import { recipeApply } from "./recipes/apply.js";
import { RunSandboxes } from "./sandbox/index.js";
import type { RoutineChange } from "./schedules/operator.js";
import { agentSchedules } from "./schedules/service.js";
import { agentScripts } from "./scripts/catalog.js";
import { StudioService } from "./studio/index.js";
import { installConnectors } from "./connectors/index.js";
import { syncCodeConnectors } from "./registry/code.js";
import { installIntegrations } from "./instance/integrations.js";
import { InstanceKeys } from "./instance/keys.js";
import { installHarnessesOff } from "./coding/harnesses.js";
import { refreshConnectorIntegrations, syncInstanceLogins } from "./connectors/instance.js";
import { installId } from "./db/install.js";
import { protectedHomes } from "./db/instances.js";

export type Server = {
  app: FastifyInstance;
  /** The listener of the MCP server subscription agents' harnesses call their tools on, apart from the API. */
  harnessMcp: FastifyInstance;
  /** Closes the app, the MCP listener, running generations, sandbox managers, and the database, in that order. */
  close(): Promise<void>;
};

/**
 * The composition root: connects, wires every service, reconciles what the previous process
 * left running, and builds the app. A caller passes its extensions here.
 */
export async function createServer(
  config: AppConfig,
  options: { extensions?: ServerExtension[] } = {},
): Promise<Server> {
  const extensions = options.extensions ?? [];
  // Process-wide, and read by code that has no handle on this server. An extension's connectors
  // and integrations join core's before anything looks them up.
  installConnectors(extensionConnectors(extensions));
  installIntegrations(extensions.flatMap((extension) => [...(extension.integrations ?? [])]));
  // A harness listed here stays in the image. It is neither offered nor run.
  installHarnessesOff(config.harnessesOff);
  // Core's migrations and seed, then each extension's, before a service reads the database.
  const database = await connect(config.databaseUrl, extensions);
  // Samples until close. The two paths are the disks it reports.
  const stopRuntimeMetrics = startRuntimeMetrics(database.pool, {
    root: "/",
    workspace: config.workspaceRoot,
  });
  // trusted-header auth identifies the box's first user by this address.
  if (config.operatorEmail) {
    await setOperatorEmail(database.pool, config.operatorEmail);
  }
  const notes = new NotesStore(config.notesRoot, config.templatesRoot);
  // The constructor does not touch the file. Boot refuses to start when the template is missing.
  await notes.ensureSystemPrompt();
  await notes.renamePromptFiles();
  const db = database.pool;
  // Code on disk is loaded to match the registry rows. Their manifests are then listed as
  // integrations, which is what Platform keys offers.
  await syncCodeConnectors(db);
  await refreshConnectorIntegrations(db);
  const masterKey = decodeMasterKey(config.secretsMasterKey);
  const instanceKeys = new InstanceKeys(db, masterKey);
  // Filled before the login sync below, which reads this snapshot rather than the table.
  await instanceKeys.load();
  // A connector whose instance key is on gets a platform login. One whose integration is off
  // is disconnected.
  await syncInstanceLogins(db, masterKey);
  // Core caps nothing but an agent's instances, as the box sets. An extension supplies the policy that does.
  const policy = extensionPolicy(extensions, { db }) ?? openPolicy(config.maxInstancesPerAgent);
  const artifacts = artifactStore(db, config.templatesRoot);
  const scripts = agentScripts(db);
  const schedules = agentSchedules(db);
  // Core reads the key stored for each organisation. An extension can answer with its own.
  const modelCredentials =
    extensionModelCredentials(extensions, { db, masterKey }) ?? coreModelCredentials(db, masterKey);
  const models = modelsService(db, { credentials: modelCredentials, masterKey });
  // Tool lists stay cached for their ttl. Calls go through the forward proxy when one is set,
  // and the policy above caps the ones a platform login makes.
  const mcp = mcpPool(db, TOOLS_TTL_MS, process.env.ADAPTER_PROXY_URL ?? "");
  mcp.policy = policy;
  // An extension's manager, or one OpenSandbox manager for this box. Homes are laid out next.
  // Every container names this install, whose id is kept in its database.
  const install = await installId(db);
  const sandboxes: SandboxProvider =
    extensionSandboxes(extensions, { db, config, masterKey, installId: install }) ??
    new RunSandboxes({
      url: config.opensandboxUrl,
      apiKey: config.opensandboxApiKey,
      image: config.sandboxImage,
      workspaceRoot: config.workspaceRoot,
      installId: install,
    });
  await sandboxes.start();
  await prepareMountedHomes(db, sandboxes, config.workspaceRoot);
  // Files when this box has a root for them, memory when it does not. An extension's store
  // replaces either.
  const blobs =
    extensionBlobStore(extensions, { config }) ??
    (config.attachmentsRoot ? new FileBlobStore(config.attachmentsRoot) : new MemoryBlobStore());
  const attachments = attachmentService(db, blobs);
  const files = new ArtifactFiles(artifacts, blobs);
  // Agent runs, Studio sessions and Builder sessions share one cap on the generations in progress.
  const admission = new AdmissionCoordinator(config.maxConcurrentGenerations);
  const generation = generationLoop(db, {
    notes,
    workspaceRoot: config.workspaceRoot,
    harnessMcpUrl: config.harnessMcpUrl,
    sandboxes,
    mcp,
    artifacts,
    files,
    attachments,
    admission,
    policy,
    credentials: modelCredentials,
  });
  // Runs the restart cut off are settled before the scheduler can fire.
  await generation.reconcile();
  generation.runs.startScheduler();
  const stopCleanup = startCleanup(db, generation.machines);
  const stopReconciling = startReconciling(() => generation.inspectInstances());
  // A routine an operator writes, through the API or a Studio edit, is published on its guild's
  // group chat.
  const publishRoutinesChanged = async (guildId: string, change: RoutineChange): Promise<void> => {
    await generation.groupChat.publish(guildId, "agent.routines.changed", {
      agent_id: change.agentId,
      action: change.action,
      schedule_id: change.scheduleId,
    });
  };
  // An edit is published on the guild's group chat, and a session waits while its agent is
  // already generating.
  const studio = new StudioService({
    db,
    artifacts,
    scripts,
    schedules,
    notesSystemPath: notes.systemPath(),
    mcp,
    admission,
    policy,
    credentials: modelCredentials,
    publishFilesChanged: async (guildId) => {
      await generation.groupChat.publish(guildId, "guild.artifacts.changed", {
        scope: "agent",
        path: "prompt.md",
      });
    },
    publishRoutinesChanged,
    isAgentBusy: (agentId) => generation.isAgentBusy(agentId),
  });
  // A studio session left generating is continued by this process.
  await studio.reconcile();
  const capabilities = new CapabilityService(db, policy, models);
  const apply = recipeApply({
    db,
    artifacts,
    notes,
    scripts,
    schedules,
    policy,
    models,
  });
  const builder = new BuilderService({
    db,
    capabilities,
    apply,
    admission,
    policy,
    credentials: modelCredentials,
    mcp,
    guidelinesPath: notes.systemPath(),
  });
  // A builder session left generating is continued by this process.
  await builder.reconcile();
  const app = await buildApp(
    database,
    {
      db,
      notes,
      artifacts,
      files,
      // A shared file an operator uploads or deletes is published on its guild's group chat.
      publishSharedFileChanged: async (guildId, change) => {
        await generation.groupChat.publish(guildId, "guild.artifacts.changed", {
          scope: "files",
          path: change.displayPath,
        });
      },
      // A note's or a file's access list an operator replaces is published on the group chat of
      // each guild `guildsToAnnounce` names, as a write of that item is.
      publishItemAccessChanged: async (guildId, change) => {
        const payload = change.kind === "file" ? { scope: "files" as const, path: change.displayPath } : { path: change.displayPath };
        await generation.groupChat.publish(guildId, "guild.artifacts.changed", payload);
      },
      scripts,
      schedules,
      publishRoutinesChanged,
      // A script an operator writes or deletes is published on its guild's group chat.
      publishScriptsChanged: async (guildId, change) => {
        await generation.groupChat.publish(guildId, "agent.scripts.changed", {
          agent_id: change.agentId,
          action: change.action,
          ...(change.name === null ? {} : { name: change.name }),
        });
      },
      // An issue an operator resolves or reopens is published on its guild's group chat.
      publishIssuesChanged: async (guildId, change) => {
        await generation.groupChat.publish(guildId, "guild.issues.changed", {
          action: change.action,
          ...(change.issueId === null ? {} : { issue_id: change.issueId }),
        });
      },
      config,
      masterKey,
      instanceKeys,
      mcp,
      // A login that stopped working is retired, and the pool forgets it.
      loginRetirement: loginRetirement(mcp, db),
      generation,
      attachments,
      sandboxes,
      studio,
      capabilities,
      apply,
      builder,
      policy,
      modelCredentials,
      models,
    },
    extensions,
  );
  const harnessMcp = await buildHarnessMcpApp(generation.harnessMcp);
  return {
    app,
    harnessMcp,
    async close() {
      await app.close();
      await harnessMcp.close();
      await stopCleanup();
      await stopReconciling();
      await generation.close();
      await closeTokenCounter();
      await sandboxes.close();
      stopRuntimeMetrics();
      await database.close();
    },
  };
}

async function prepareMountedHomes(db: Queryable, sandboxes: SandboxProvider, root: string): Promise<void> {
  // A home left at the workspace root moves into its machine's directory before a generation
  // can start.
  if (!sandboxes.workspace || sandboxes.mountedRoot) {
    await layOutAgentHomes({
      placements: async () =>
        (await protectedHomes(db))
          .filter((home) => home.reason === "instance")
          .map((home) => ({ machineId: home.machineId, agentId: home.folder })),
      workspaceRootFor: async (machineId) => {
        if (sandboxes.mountedRoot) return sandboxes.mountedRoot(machineId);
        if (!sandboxes.machineHost) return root;
        const host = await sandboxes.machineHost(machineId);
        if (!host) throw new SandboxError("machine host is unavailable");
        return host.workspaceRoot;
      },
    });
  }
}
