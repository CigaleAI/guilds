import type { ArtifactStore } from "../artifacts/store.js";
import { canSeeGuild } from "../guilds/operators.js";
import {
  assertModelConnected,
  coreModelCredentials,
  type ModelCredentialsProvider,
} from "../llm/credentials.js";
import { parseModelId } from "../llm/providers.js";
import { newId } from "../lib/ids.js";
import type { Scripts } from "../scripts/catalog.js";
import type { Schedules } from "../schedules/service.js";
import { AdmissionCoordinator } from "../admission/coordinator.js";
import { OPEN_POLICY, claimCoachRun, type OrgPolicy } from "../policy/index.js";
import {
  STUDIO_DEFAULT_TEMPERATURE,
  STUDIO_MAX_STEPS,
} from "./constants.js";
import { StudioConflictError, StudioNotFoundError, StudioUnprocessableError } from "./errors.js";
import { StudioDrafts } from "./drafts.js";
import { StudioRunner } from "./runner.js";
import { withLockedSession } from "./session-lock.js";
import {
  composeGenerationContext,
  composeStudioSystemMessage,
  hydrateStudioMember,
  readStudioSystemTemplate,
} from "./system.js";
import { refreshSystemMessage } from "./system-message.js";
import {
  assertLive,
  blockOrphanedSession,
  readOwnedSession,
  sourceGuildSnapshot,
  viewSession,
  type LiveStudioSession,
  type StudioSession,
} from "./session.js";
import { inventoryItem } from "./inventory.js";
import { studioToolSchemas } from "./tools.js";
import { previewDatabase, type PreviewDeps } from "./preview.js";
import type { StudioMcpClient } from "./connections.js";
import { CONTINUATION_CARRIES_TEXT } from "../notion-writes/continuation.js";
import { studioContinuationReply } from "./continuation.js";
import { resolveStudioFocus, STUDIO_FOCUS_SOURCE, type StudioFocusRequest } from "./focus.js";
import type { ResolvedFocus } from "./focus-evidence.js";
import type { RoutineChange } from "../schedules/operator.js";
import { getGuild, hiddenGuildsFor } from "../db/guilds.js";
import { findGuildAgent } from "./source-guild.js";
import type { Queryable } from "../db/pg.js";
import {
  insertConversationMessage,
  nextConversationSeq,
} from "../db/conversations.js";
import {
  getStudioSession,
  insertStudioSession,
  listGeneratingStudioSessions,
  listStudioDraftHeads,
  listStudioSessions,
  markStudioSessionCancelling,
  type StudioInventoryRow,
  type StudioSessionRow,
  studioInventory,
  updateStudioSession,
} from "../db/studio.js";
import type { UserRow } from "../db/users.js";
import type { OrgMembershipRow } from "../db/orgs.js";
import type { StudioOperator } from "./actor.js";

export type StudioServiceDeps = {
  db: Queryable;
  artifacts: ArtifactStore;
  scripts: Scripts;
  schedules: Schedules;
  notesSystemPath: string;
  mcp?: StudioMcpClient | null;
  admission?: AdmissionCoordinator;
  policy?: OrgPolicy;
  /** What the coach's model provider is called with; core's own rows when absent. */
  credentials?: ModelCredentialsProvider;
  publishFilesChanged?: (guildId: string) => Promise<void>;
  publishRoutinesChanged?: (guildId: string, change: RoutineChange) => Promise<void>;
  isAgentBusy?: (agentId: string) => boolean;
};

/**
 * What the Studio's modules read and write through, built once from the service's own: the stores,
 * the drafts, the projection of an agent's next run, the coach's logins, and the channels a change
 * is announced on.
 */
export type StudioDeps = {
  db: Queryable;
  artifacts: ArtifactStore;
  scripts: Scripts;
  schedules: Schedules;
  notesSystemPath: string;
  mcp: StudioMcpClient | null;
  drafts: StudioDrafts;
  preview: PreviewDeps;
  publishFilesChanged?: StudioServiceDeps["publishFilesChanged"];
  publishRoutinesChanged?: StudioServiceDeps["publishRoutinesChanged"];
  isAgentBusy?: StudioServiceDeps["isAgentBusy"];
};

/** The mode Studio opens a session in; a session's other mode, `create`, is not available. */
export type StudioOpenMode = Extract<StudioSessionRow["mode"], "optimize">;

/** The mode a create request names, when Studio opens sessions in it; StudioUnprocessableError for any other. */
export function parseStudioMode(value: string): StudioOpenMode {
  if (value !== "optimize") {
    throw new StudioUnprocessableError("create mode is not available");
  }
  return value;
}

/**
 * What an operator's turn is taken from: a message that makes a new request, with the evidence it
 * pins, or a continuation, whose words are derived from the operator's decisions as it is recorded.
 */
type StudioOperatorMessage =
  | { source: "ui"; content: string; focus: StudioFocusRequest | null }
  | { source: "continuation" };

/**
 * An operator's turn as it is recorded under the session's lock: the session as it now generates,
 * the generation's number, the system message it runs under, and the roster read for it.
 */
export type StudioTurn = {
  session: StudioSessionRow;
  generation: number;
  systemContent: string;
  rows: StudioInventoryRow[];
};

/** What an operator opens a Studio session with: its mode, source guild, coach model, and the session it continues. */
export type StudioSessionRequest = {
  mode: StudioOpenMode;
  sourceGuildId: string;
  model: string;
  temperature?: number;
  parentSessionId?: string | null;
  summary?: string;
  selectedTargetAgentId?: string | null;
};

export class StudioService {
  deps: StudioDeps;
  runner: StudioRunner;
  admission: AdmissionCoordinator;
  policy: OrgPolicy;
  credentials: ModelCredentialsProvider;

  constructor(services: StudioServiceDeps) {
    this.deps = {
      db: services.db,
      artifacts: services.artifacts,
      scripts: services.scripts,
      schedules: services.schedules,
      notesSystemPath: services.notesSystemPath,
      mcp: services.mcp ?? null,
      drafts: new StudioDrafts(services.db, services.artifacts),
      preview: { db: previewDatabase(services.db), artifacts: services.artifacts, scripts: services.scripts },
      publishFilesChanged: services.publishFilesChanged,
      publishRoutinesChanged: services.publishRoutinesChanged,
      isAgentBusy: services.isAgentBusy,
    };
    this.admission = services.admission ?? new AdmissionCoordinator();
    this.policy = services.policy ?? OPEN_POLICY;
    this.credentials = services.credentials ?? coreModelCredentials(services.db);
    this.runner = new StudioRunner({
      db: services.db,
      admission: this.admission,
      policy: this.policy,
      credentials: this.credentials,
    });
  }

  async reconcile(): Promise<void> {
    for (const row of await listGeneratingStudioSessions(this.deps.db)) {
      await this.runner.reconcile(row);
    }
  }

  async createSession(
    user: UserRow,
    org: OrgMembershipRow,
    request: StudioSessionRequest,
  ): Promise<StudioSession> {
    const guild = await getGuild(this.deps.db, request.sourceGuildId);
    if (
      !guild ||
      guild.org_id !== org.id ||
      !canSeeGuild(guild, user.id)
    ) {
      throw new StudioNotFoundError("guild not found");
    }
    const model = await this.validateModel(org.id, request.model);
    const temperature = this.validateTemperature(request.temperature);
    if (request.parentSessionId) {
      const parent = await getStudioSession(this.deps.db, request.parentSessionId);
      if (
        !parent ||
        parent.org_id !== org.id ||
        parent.created_by_user_id !== user.id
      ) {
        throw new StudioNotFoundError("parent studio session not found");
      }
    }
    const template = readStudioSystemTemplate({ guidelinesPath: this.deps.notesSystemPath });
    const limits = (await this.policy.standing(org.id)).limits.coach.studio;
    const coachConfig = {
      model,
      temperature,
      max_steps: STUDIO_MAX_STEPS,
      ...limits,
    };
    const sourceGuild = sourceGuildSnapshot(guild);
    const members = (await studioInventory(this.deps.db, guild.id, null)).map((row) => hydrateStudioMember(row));
    const system = composeStudioSystemMessage(template, { mode: request.mode, config: coachConfig }, { sourceGuild, members });
    const now = new Date();
    const session = await insertStudioSession(
      this.deps.db,
      {
        id: newId("stu"),
        org_id: org.id,
        created_by_user_id: user.id,
        created_by_name: user.name,
        mode: request.mode,
        source_guild_id: guild.id,
        source_guild_snapshot: sourceGuild,
        config_snapshot: {
          ...coachConfig,
          system_prompt_hash: system.hash,
          tool_schemas: studioToolSchemas(),
        },
        parent_session_id: request.parentSessionId ?? null,
        selected_target_agent_id: request.selectedTargetAgentId ?? null,
        status: "active",
      },
      now,
    );
    await insertConversationMessage(
      this.deps.db,
      "studio",
      {
        session_id: session.id,
        seq: 0,
        generation: 0,
        payload: { role: "system", content: system.content },
        metadata: { source: "studio_system", system_prompt_hash: system.hash },
      },
      now,
    );
    if (request.summary) {
      await insertConversationMessage(
        this.deps.db,
        "studio",
        {
          session_id: session.id,
          seq: 1,
          generation: 0,
          payload: { role: "user", content: request.summary },
          metadata: { source: "continuation" },
        },
        now,
      );
    }
    return viewSession(session);
  }

  /** The coach's model: a `{provider}/{model}` id whose provider the organisation has connected. */
  async validateModel(orgId: string, model: string): Promise<string> {
    const id = model.trim();
    if (!id) {
      throw new StudioUnprocessableError("model is required");
    }
    if (parseModelId(id) === null) {
      throw new StudioUnprocessableError("model must be {provider}/{model}");
    }
    await assertModelConnected(this.credentials, orgId, id);
    return id;
  }

  validateTemperature(value: number | undefined): number {
    const n = value ?? STUDIO_DEFAULT_TEMPERATURE;
    if (!Number.isFinite(n) || n < 0 || n > 2) {
      throw new StudioUnprocessableError("temperature must be between 0 and 2");
    }
    return n;
  }

  async listSessions(orgId: string, userId: string): Promise<StudioSession[]> {
    const rows = await listStudioSessions(this.deps.db, orgId, userId);
    const hidden = new Set<string>();
    for (const guildId of new Set(rows.flatMap((row) => (row.source_guild_id ? [row.source_guild_id] : [])))) {
      const guild = await getGuild(this.deps.db, guildId);
      if (guild && !canSeeGuild(guild, userId)) hidden.add(guildId);
    }
    return rows
      .filter((row) => !hidden.has(row.source_guild_id ?? ""))
      .map((row) => viewSession(row));
  }

  /**
   * The session `user` opens in `org`: their own, on a guild they can still see. An active session
   * whose source guild is gone is recorded blocked as it is opened.
   */
  async openSession(sessionId: string, user: UserRow, org: OrgMembershipRow): Promise<StudioSessionRow> {
    return blockOrphanedSession(this.deps.db, await readOwnedSession(this.deps.db, sessionId, user, org));
  }

  async archive(session: StudioSessionRow): Promise<StudioSession> {
    if (session.generation_state === "generating") {
      throw new StudioConflictError("cannot archive while generating");
    }
    const now = new Date();
    const updated = await updateStudioSession(
      this.deps.db,
      session.id,
      { status: "archived", archived_at: now, generation_state: "idle" },
      now,
    );
    return viewSession(updated ?? session);
  }

  async setTarget(session: StudioSessionRow, agentId: string | null): Promise<StudioSession> {
    return withLockedSession(this.deps.db, session.id, async (client, locked) => {
      if (locked.status !== "active") {
        throw new StudioConflictError("session cannot change inspector");
      }
      if (
        agentId &&
        (!locked.source_guild_id || !(await findGuildAgent(this.deps.db, locked.source_guild_id, locked.org_id, agentId)))
      ) {
        throw new StudioUnprocessableError("agent is not in the source guild");
      }
      const updated = await updateStudioSession(
        client,
        locked.id,
        { selected_target_agent_id: agentId },
        new Date(),
      );
      return viewSession(updated ?? locked);
    });
  }

  /** Takes the operator's message as a turn of a new request, pinned to `focus` when it names evidence. */
  postMessage(
    session: StudioSessionRow,
    user: UserRow,
    content: string,
    focus?: StudioFocusRequest | null,
  ): Promise<StudioSession> {
    return this.takeTurn(session, user, { content, focus: focus ?? null, source: "ui" });
  }

  /**
   * Takes the operator's decisions on the last turn's cards as a turn of the request the cards were
   * made in. `content` must be empty: the coach is told the decisions as they are stored.
   */
  async postContinuation(session: StudioSessionRow, user: UserRow, content: string): Promise<StudioSession> {
    if (content !== "") {
      throw new StudioUnprocessableError(CONTINUATION_CARRIES_TEXT);
    }
    return this.takeTurn(session, user, { source: "continuation" });
  }

  /**
   * Records the operator's message as a turn and starts the coach's generation of it. The session's
   * generation slot is taken first: a refused slot is a ConversationConflictError and records
   * nothing, and a turn that fails to record or start gives the slot back.
   */
  private async takeTurn(session: StudioSessionRow, user: UserRow, message: StudioOperatorMessage): Promise<StudioSession> {
    assertLive(session);
    if (message.source === "ui" && !message.content.trim()) {
      throw new StudioUnprocessableError("content must not be empty");
    }
    // The pin and every tool call of the generation read as the user, without the private guilds
    // hidden from them as it starts.
    const operator: StudioOperator = {
      orgId: session.org_id,
      sourceGuildId: session.source_guild_id,
      user,
      hidden: await hiddenGuildsFor(this.deps.db, session.org_id, user.id),
    };
    // Resolve the pin before taking the lock: it reads guild data only.
    const focus = message.source === "ui" ? await this.resolvePin(operator, message.focus) : null;
    await this.runner.admit(session.id, session.org_id);
    let turn: StudioTurn;
    try {
      turn = await this.recordTurn(session, user, message, focus);
      await this.startGeneration(turn, operator);
    } catch (error) {
      this.runner.release(session.id);
      throw error;
    }
    return viewSession(turn.session);
  }

  /** The evidence `request` pins a turn to, read as `operator`; null when the turn pins none. */
  private async resolvePin(operator: StudioOperator, request: StudioFocusRequest | null): Promise<ResolvedFocus | null> {
    if (request === null) {
      return null;
    }
    return resolveStudioFocus({ db: this.deps.db, artifacts: this.deps.artifacts }, operator, request, new Date());
  }

  /**
   * Records the operator's turn on an active, idle session under its lock: claims a coach run,
   * refreshes the system message from the live roster, stores the pin and the message, and marks
   * the session generating. A continuation the turn's cards do not allow is a StudioConflictError.
   */
  private async recordTurn(
    session: LiveStudioSession,
    user: UserRow,
    message: StudioOperatorMessage,
    focus: ResolvedFocus | null,
  ): Promise<StudioTurn> {
    return withLockedSession(this.deps.db, session.id, async (client, locked) => {
      if (locked.status !== "active") {
        throw new StudioConflictError("session cannot generate");
      }
      if (locked.generation_state !== "idle") {
        throw new StudioConflictError("studio session is already generating");
      }
      const content = message.source === "ui" ? message.content : await studioContinuationReply(client, locked, user);
      const now = new Date();
      await claimCoachRun(this.policy, client, locked.org_id, now);
      const rows = await studioInventory(this.deps.db, session.source_guild_id, locked.id);
      const systemContent = await refreshSystemMessage(this.deps, locked, rows, client);
      const generation = locked.generation_number + 1;
      let seq = await nextConversationSeq(client, "studio", locked.id);
      if (focus) {
        // A stored user row, so the pin stays in the projected history of
        // every later turn of this session.
        await insertConversationMessage(
          client,
          "studio",
          {
            session_id: locked.id,
            seq,
            generation,
            payload: { role: "user", content: focus.content },
            metadata: { generation, source: STUDIO_FOCUS_SOURCE, focus: focus.focus },
          },
          now,
        );
        seq += 1;
      }
      await insertConversationMessage(
        client,
        "studio",
        {
          session_id: locked.id,
          seq,
          generation,
          payload: { role: "user", content },
          metadata: { generation, source: message.source },
        },
        now,
      );
      const token = newId("stg");
      const updated = await updateStudioSession(
        client,
        locked.id,
        {
          generation_state: "generating",
          generation_number: generation,
          generation_token: token,
          generation_started_at: now,
        },
        now,
      );
      return { session: updated ?? locked, generation, systemContent, rows };
    });
  }

  /**
   * Starts the coach's generation of a recorded turn in the session's admitted slot, under the
   * organisation's coach limits now, its tools reading as `operator`.
   */
  private async startGeneration(turn: StudioTurn, operator: StudioOperator): Promise<void> {
    const drafts = await listStudioDraftHeads(this.deps.db, turn.session.id);
    const generationContext = composeGenerationContext(
      operator.sourceGuildId,
      turn.rows.map((row) => inventoryItem(row)),
      drafts[0] ?? null,
    );
    const limits = (await this.policy.standing(turn.session.org_id)).limits.coach.studio;
    this.runner.start(
      this.deps,
      {
        session: {
          ...turn.session,
          config_snapshot: { ...turn.session.config_snapshot, ...limits },
        },
        generation: turn.generation,
        generationContext,
        systemContent: turn.systemContent,
      },
      { ...operator, session: turn.session },
    );
  }

  /** Stops the generation running on the session; a session no generation runs on is returned as it is. */
  async cancel(session: StudioSessionRow): Promise<StudioSession> {
    const cancelling = await markStudioSessionCancelling(this.deps.db, session.id, new Date());
    if (cancelling === null) {
      return viewSession(session);
    }
    this.runner.cancel(session.id);
    return viewSession(cancelling);
  }

  async continueSession(
    session: StudioSessionRow,
    user: UserRow,
    org: OrgMembershipRow,
  ): Promise<StudioSession> {
    if (session.status !== "blocked" || session.blocked_reason !== "input_token_limit") {
      throw new StudioUnprocessableError("session is not blocked on input tokens");
    }
    if (!session.source_guild_id) {
      throw new StudioUnprocessableError("source guild is gone");
    }
    const config = session.config_snapshot;
    const heads = await listStudioDraftHeads(this.deps.db, session.id);
    const summary = `Continue from Studio session ${session.id}. Active draft heads: ${heads.map((row) => row.id).join(", ") || "none"}.`;
    return this.createSession(user, org, {
      mode: "optimize",
      sourceGuildId: session.source_guild_id,
      model: config.model,
      temperature: config.temperature,
      parentSessionId: session.id,
      summary,
      selectedTargetAgentId: session.selected_target_agent_id,
    });
  }
}
