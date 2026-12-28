import { insertBuilderSession, listBuilderSessions, listGeneratingBuilderSessions, lockBuilderSession, markBuilderSessionCancelling, updateBuilderSession, type BuilderSessionRow } from "../db/builder.js";
import type { RecipeDocument } from "../db/schema/index.js";
import {
  type ConversationMessageRow,
  type ConversationUsageRow,
  conversationUsageByOrg,
  insertConversationMessage,
  listConversationMessages,
  nextConversationSeq,
  updateConversationMessage,
} from "../db/conversations.js";
import {
  assertModelConnected,
  coreModelCredentials,
  type ModelCredentialsProvider,
  ModelNotConnectedError,
} from "../llm/credentials.js";
import { parseModelId } from "../llm/providers.js";
import { newId } from "../lib/ids.js";
import { EventQueue } from "../lib/event.js";
import { AdmissionCoordinator } from "../admission/coordinator.js";
import { OPEN_POLICY, claimCoachRun, type OrgPolicy } from "../policy/index.js";
import { ConversationRunner, type CoachEvent } from "../conversation/runner.js";
import type { CapabilityService } from "../capabilities/index.js";
import { assignGuildLooks } from "../avatars/looks.js";
import type { AccessCut, AccessEdit } from "../recipes/access-edits.js";
import { emptyRecipe } from "../recipes/minimal.js";
import {
  addRecipeDraft,
  editRecipeAccess,
  linkRecipeToBuilder,
  publishRecipe,
  reviewRecipe,
  validateLibraryRecipe,
  writeRecipe,
  writeRecipeDocument,
  type RecipeValidation,
} from "../recipes/library.js";
import { getRecipe, type RecipeRow } from "../db/recipes.js";
import type { ApplyChoices, RecipeApply } from "../recipes/apply.js";
import type { RecipeApplyRow } from "../db/recipe-applies.js";
import type { ReviewAction } from "../recipes/review.js";
import { createSkeleton } from "../recipes/skeleton.js";
import {
  BUILDER_DEFAULT_TEMPERATURE,
  BUILDER_MAX_STEPS,
  BUILDER_TOOL_RESULT_STUB_HINT,
} from "./constants.js";
import { ConversationConflictError, ConversationError } from "../conversation/errors.js";
import { builderConversationTools, builderToolSchemas, type BuilderToolContext } from "./tools.js";
import type { BuilderMcpClient } from "./connected.js";
import { composeBuilderGenerationContext, composeBuilderSystemMessage, type CoachSettings } from "./system.js";
import { connectedDatabase } from "./connected.js";
import { answerBuilderAccess, type BuilderAccessAnswer } from "./connections.js";
import { CONTINUATION_CARRIES_TEXT } from "../notion-writes/continuation.js";
import { builderContinuationReply } from "./continuation.js";
import { allowBuilderNotionWrite, declineBuilderNotionWrite, readBuilderConversation } from "./notion-writes.js";
import type { NotionWriteProposal } from "../notion-writes/proposal.js";
import { readOwnedBuilderSession } from "./session.js";
import { type Queryable, withTransaction } from "../db/pg.js";
import type { UserRow } from "../db/users.js";
import type { OrgMembershipRow } from "../db/orgs.js";

/** A Builder session's state as the operator app shows it: whose it is, the recipe it writes, and where its generation stands. */
export type BuilderSessionState = Pick<
  BuilderSessionRow,
  | "id"
  | "org_id"
  | "recipe_id"
  | "status"
  | "blocked_reason"
  | "generation_state"
  | "generation_number"
  | "created_at"
  | "updated_at"
>;

/** A Builder session as the operator app opens it: its state and the recipe it writes, null once it is being cancelled. */
export type BuilderSessionView = BuilderSessionState & { recipe: RecipeRow | null };

/** A Builder session as its list shows it: its state, and the name, status and version of its recipe. */
export type BuilderSessionSummary = BuilderSessionState & {
  recipe: { name: RecipeRow["name"] | null; status: RecipeRow["status"] | null; body_version: RecipeRow["body_version"] | null };
};

/** `session`'s state as the operator app shows it. */
function sessionState(session: BuilderSessionRow): BuilderSessionState {
  return {
    id: session.id,
    org_id: session.org_id,
    recipe_id: session.recipe_id,
    status: session.status,
    blocked_reason: session.blocked_reason,
    generation_state: session.generation_state,
    generation_number: session.generation_number,
    created_at: session.created_at,
    updated_at: session.updated_at,
  };
}

/**
 * What an operator's turn is taken from: a message that makes a new request, or a continuation,
 * whose words are derived from the operator's decisions as it is recorded.
 */
type BuilderOperatorMessage = { source: "ui"; content: string } | { source: "continuation" };

/**
 * An operator's turn as it is recorded under the session's lock: the session as it now generates,
 * the generation's number, the system message it runs under, the recipe and the body version the
 * generation starts from, and the stored message.
 */
type BuilderTurn = {
  session: BuilderSessionRow;
  generation: number;
  systemContent: string;
  recipe: RecipeRow["body"];
  expectedBodyVersion: RecipeRow["body_version"];
  userMessage: ConversationMessageRow;
};

export type BuilderServiceDeps = {
  db: Queryable;
  capabilities: CapabilityService;
  apply: RecipeApply;
  admission?: AdmissionCoordinator;
  policy?: OrgPolicy;
  /** What the coach's model provider is called with; core's own rows when absent. */
  credentials?: ModelCredentialsProvider;
  mcp?: BuilderMcpClient | null;
  /** The agent Guidelines template the coach is shown; the repository's own when absent. */
  guidelinesPath?: string;
};

export class BuilderService {
  runner: ConversationRunner;
  admission: AdmissionCoordinator;
  policy: OrgPolicy;
  credentials: ModelCredentialsProvider;

  constructor(public deps: BuilderServiceDeps) {
    this.admission = deps.admission ?? new AdmissionCoordinator();
    this.policy = deps.policy ?? OPEN_POLICY;
    this.credentials = deps.credentials ?? coreModelCredentials(deps.db);
    this.runner = new ConversationRunner({
      db: deps.db,
      kind: "builder",
      admission: this.admission,
      stubHint: BUILDER_TOOL_RESULT_STUB_HINT,
      credentials: this.credentials,
      policy: this.policy,
      onToolResult: async (sessionId, name, result, publish) => {
        if (name === "builder_write_recipe" && result.ok) {
          await publish(sessionId, "recipe.changed", result);
        }
      },
    });
  }

  async reconcile(): Promise<void> {
    for (const row of await listGeneratingBuilderSessions(this.deps.db)) {
      await this.runner.reconcile(row);
    }
  }

  async getOwnedSession(
    sessionId: string,
    user: UserRow,
    org: OrgMembershipRow,
  ): Promise<BuilderSessionRow> {
    return readOwnedBuilderSession(this.deps.db, sessionId, user.id, org.id);
  }

  async listSessions(orgId: string, userId: string): Promise<BuilderSessionSummary[]> {
    const rows = await listBuilderSessions(this.deps.db, orgId, userId);
    return rows.map((row) => ({
      ...sessionState(row),
      recipe: { name: row.recipe_name, status: row.recipe_status, body_version: row.recipe_body_version },
    }));
  }

  /** The coach's model: a `{provider}/{model}` id whose provider the organisation has connected. */
  async validateModel(orgId: string, model: string): Promise<string> {
    const id = model.trim();
    if (!id) {
      throw new ConversationError(422, "model is required");
    }
    if (parseModelId(id) === null) {
      throw new ConversationError(422, "model must be {provider}/{model}");
    }
    try {
      await assertModelConnected(this.credentials, orgId, id);
    } catch (error) {
      if (error instanceof ModelNotConnectedError) {
        throw new ConversationError(422, error.message);
      }
      throw error;
    }
    return id;
  }

  /** A session on a new draft recipe, coached by `model` at `temperature` (the Builder default when undefined). */
  async createSession(
    user: UserRow,
    org: OrgMembershipRow,
    modelRef: string,
    temperature: number | undefined,
  ): Promise<BuilderSessionView> {
    const model = await this.validateModel(String(org.id), modelRef);
    const coachTemperature = temperature ?? BUILDER_DEFAULT_TEMPERATURE;
    const now = new Date();
    const recipeId = newId("rcp");
    const sessionId = newId("bld");
    const recipeBody = emptyRecipe({
      source: { kind: "builder", session_id: sessionId },
      now,
    });
    const limits = (await this.policy.standing(String(org.id))).limits.coach.builder;
    const coachConfig: CoachSettings = {
      model,
      temperature: coachTemperature,
      max_steps: BUILDER_MAX_STEPS,
      ...limits,
    };
    const system = composeBuilderSystemMessage(
      coachConfig,
      { body: recipeBody, body_version: 1 },
      this.deps.guidelinesPath,
      now,
    );
    const session = await withTransaction(this.deps.db, async (client) => {
      await addRecipeDraft(
        client,
        {
          recipeId,
          orgId: String(org.id),
          createdByUserId: String(user.id),
          name: recipeBody.meta.name,
          description: "",
          body: recipeBody,
          sourceKind: "builder",
        },
        now,
      );
      const created = await insertBuilderSession(
        client,
        {
          sessionId,
          orgId: String(org.id),
          createdByUserId: String(user.id),
          createdByName: user.name,
          recipeId,
          configSnapshot: {
            ...coachConfig,
            system_prompt_hash: system.hash,
            tool_schemas: builderToolSchemas(),
          },
        },
        now,
      );
      await linkRecipeToBuilder(client, recipeId, sessionId, now);
      return created;
    });
    await insertConversationMessage(
      this.deps.db,
      "builder",
      {
        session_id: session.id,
        seq: 0,
        generation: 0,
        payload: { role: "system", content: system.content },
        metadata: { source: "builder_system", system_prompt_hash: system.hash },
      },
      now,
    );
    const recipe = await getRecipe(this.deps.db, recipeId);
    return { ...sessionState(session), recipe };
  }

  private async recipeFor(session: BuilderSessionRow): Promise<RecipeRow> {
    const recipe = await getRecipe(this.deps.db, String(session.recipe_id));
    if (!recipe) {
      throw new ConversationError(404, "recipe not found");
    }
    return recipe;
  }

  /** The session as the operator sees it, with its recipe row. */
  async loadSessionView(session: BuilderSessionRow): Promise<BuilderSessionView> {
    return { ...sessionState(session), recipe: await this.recipeFor(session) };
  }

  toolContext(session: BuilderSessionRow): BuilderToolContext {
    return {
      orgId: session.org_id,
      capabilities: this.deps.capabilities,
      db: connectedDatabase(this.deps.db),
      mcp: this.deps.mcp ?? null,
      recipeId: String(session.recipe_id),
      connection: this.deps.db,
      coachModel: session.config_snapshot.model,
      apply: this.deps.apply,
    };
  }

  /** Takes the operator's message as a turn of a new request. */
  postMessage(session: BuilderSessionRow, user: UserRow, content: string): Promise<BuilderSessionView> {
    return this.takeTurn(session, user, { content, source: "ui" });
  }

  /**
   * Takes the operator's decisions on the last turn's cards as a turn of the request the cards were
   * made in. `content` must be empty: the coach is told the decisions as they are stored.
   */
  async postContinuation(session: BuilderSessionRow, user: UserRow, content: string): Promise<BuilderSessionView> {
    if (content !== "") {
      throw new ConversationError(422, CONTINUATION_CARRIES_TEXT);
    }
    return this.takeTurn(session, user, { source: "continuation" });
  }

  /**
   * Records the operator's message as a turn and starts the coach's generation of it. The session's
   * generation slot is taken first: a refused slot is a ConversationConflictError and records
   * nothing, and a turn that fails to record or start gives the slot back.
   */
  private async takeTurn(
    session: BuilderSessionRow,
    user: UserRow,
    message: BuilderOperatorMessage,
  ): Promise<BuilderSessionView> {
    if (message.source === "ui" && !message.content.trim()) {
      throw new ConversationError(422, "content must not be empty");
    }
    if (session.status !== "active") {
      throw new ConversationConflictError("session cannot generate");
    }
    await this.runner.admit(session.id, session.org_id);
    let turn: BuilderTurn;
    try {
      turn = await this.recordTurn(session, user, message);
      await this.startGeneration(turn, user);
    } catch (error) {
      this.runner.release(session.id);
      throw error;
    }
    return this.loadSessionView(turn.session);
  }

  /**
   * Records the operator's turn on an idle session under its lock: claims a coach run, refreshes the
   * system message from the recipe, stores the message, marks the session generating, and announces
   * the message. A continuation the turn's cards do not allow is a ConversationConflictError.
   */
  private async recordTurn(session: BuilderSessionRow, user: UserRow, message: BuilderOperatorMessage): Promise<BuilderTurn> {
    const turn = await withTransaction(this.deps.db, async (client): Promise<BuilderTurn> => {
      const locked = await lockBuilderSession(client, session.id);
      if (!locked) {
        throw new ConversationError(404, "builder session not found");
      }
      if (locked.generation_state !== "idle") {
        throw new ConversationConflictError("builder session is already generating");
      }
      const content = message.source === "ui" ? message.content : await builderContinuationReply(client, locked, user);
      const now = new Date();
      await claimCoachRun(this.policy, client, locked.org_id, now);
      const recipe = await getRecipe(client, String(locked.recipe_id));
      if (!recipe) {
        throw new ConversationError(404, "recipe not found");
      }
      const system = composeBuilderSystemMessage(locked.config_snapshot, recipe, this.deps.guidelinesPath);
      await updateConversationMessage(client, "builder", {
        session_id: locked.id,
        seq: 0,
        payload: { role: "system", content: system.content },
        metadata: { source: "builder_system", system_prompt_hash: system.hash, refreshed: true },
      });
      const generation = locked.generation_number + 1;
      const seq = await nextConversationSeq(client, "builder", locked.id);
      const userMessage = await insertConversationMessage(
        client,
        "builder",
        {
          session_id: locked.id,
          seq,
          generation,
          payload: { role: "user", content },
          metadata: { generation, source: message.source },
        },
        now,
      );
      const updated = await updateBuilderSession(
        client,
        locked.id,
        {
          generation_state: "generating",
          generation_number: generation,
          generation_token: newId("btg"),
          generation_started_at: now,
        },
        now,
      );
      return {
        session: updated ?? locked,
        generation,
        systemContent: system.content,
        recipe: recipe.body,
        expectedBodyVersion: recipe.body_version,
        userMessage,
      };
    });
    await this.runner.publish(turn.session.id, "message.committed", { message: turn.userMessage });
    return turn;
  }

  /** Starts the coach's generation of a recorded turn in the session's admitted slot, under the organisation's coach limits now. */
  private async startGeneration(turn: BuilderTurn, user: UserRow): Promise<void> {
    const limits = (await this.policy.standing(turn.session.org_id)).limits.coach.builder;
    const toolContext = this.toolContext(turn.session);
    this.runner.start({
      session: turn.session,
      user,
      generation: turn.generation,
      generationContext: composeBuilderGenerationContext(turn.recipe, turn.expectedBodyVersion),
      systemContent: turn.systemContent,
      tools: builderConversationTools(),
      toolContext: (messageSeq) => ({
        ...toolContext,
        call: { session: turn.session, user, generation: turn.generation, messageSeq },
      }),
      maxTokens: limits.max_tokens,
      maxSteps: BUILDER_MAX_STEPS,
      maxToolCalls: limits.max_tool_calls,
      maxInput: limits.max_input_tokens,
    });
  }

  /** Stops the generation running on the session; a session no generation runs on is returned as it is. */
  async cancel(session: BuilderSessionRow): Promise<BuilderSessionView> {
    const cancelling = await markBuilderSessionCancelling(this.deps.db, session.id, new Date());
    if (cancelling === null) {
      return this.loadSessionView(session);
    }
    this.runner.cancel(session.id);
    return { ...sessionState(cancelling), recipe: null };
  }

  /** The session's conversation, in order. */
  messages(session: BuilderSessionRow): Promise<ConversationMessageRow[]> {
    return listConversationMessages(this.deps.db, "builder", session.id);
  }

  /** The conversation as `user` reads it, the Notion writes that can no longer be decided closed first. */
  readConversation(session: BuilderSessionRow, user: UserRow): Promise<ConversationMessageRow[]> {
    return readBuilderConversation(this.deps.db, session, user);
  }

  /** Answers the coach's request to read through a login, at `seq` of the session's log. */
  async answerAccess(session: BuilderSessionRow, seq: number, answer: BuilderAccessAnswer): Promise<BuilderSessionView> {
    await answerBuilderAccess(this.deps.db, session, seq, answer);
    return this.loadSessionView(session);
  }

  /** Allows the Notion write proposed at `seq` once, and says how it ended. */
  allowNotionWrite(session: BuilderSessionRow, user: UserRow, seq: number): Promise<NotionWriteProposal> {
    return allowBuilderNotionWrite({ db: this.deps.db, mcp: this.deps.mcp ?? null }, session, user, seq);
  }

  /** Declines the Notion write proposed at `seq`; nothing is sent. */
  declineNotionWrite(session: BuilderSessionRow, user: UserRow, seq: number): Promise<NotionWriteProposal> {
    return declineBuilderNotionWrite(this.deps.db, session, user, seq);
  }

  /** What Builder sessions spent, per organisation. */
  usageByOrg(): Promise<Map<string, ConversationUsageRow>> {
    return conversationUsageByOrg(this.deps.db, "builder");
  }

  subscribe(sessionId: string): EventQueue<CoachEvent> {
    return this.runner.subscribe(sessionId);
  }

  unsubscribe(sessionId: string, queue: EventQueue<CoachEvent>): void {
    this.runner.unsubscribe(sessionId, queue);
  }

  /** Writes the operator's `document` over the session's recipe at `expectedVersion`, under the name and description it gives itself. */
  async writeRecipe(
    session: BuilderSessionRow,
    expectedVersion: number,
    document: RecipeDocument,
  ): Promise<RecipeRow> {
    return writeRecipeDocument(this.deps.db, { id: session.recipe_id, body_version: expectedVersion }, document);
  }

  async reviewField(
    session: BuilderSessionRow,
    path: string,
    review: ReviewAction,
  ): Promise<RecipeRow> {
    return reviewRecipe(this.deps.db, await this.recipeFor(session), path, review);
  }

  async editAccess(session: BuilderSessionRow, edits: AccessEdit[]): Promise<RecipeRow & { access_cuts: AccessCut[] }> {
    const row = await this.recipeFor(session);
    return editRecipeAccess(this.deps.db, row, edits);
  }

  async validate(session: BuilderSessionRow): Promise<RecipeValidation> {
    return validateLibraryRecipe(this.deps.apply, await this.recipeFor(session));
  }

  /** Gives each role a look of the guild's when it has none, then publishes the recipe. */
  async publish(session: BuilderSessionRow): Promise<RecipeRow> {
    const row = await this.recipeFor(session);
    const recipe = row.body;
    let current = row;
    if (assignGuildLooks(recipe.roles)) {
      current = await writeRecipe(this.deps.db, row, { body: recipe }, new Date());
    }
    return publishRecipe(this.deps.apply, current);
  }

  async deploy(
    session: BuilderSessionRow,
    org: OrgMembershipRow,
    user: UserRow,
    choices: ApplyChoices = {},
  ): Promise<RecipeApplyRow> {
    const recipe = await this.recipeFor(session);
    return createSkeleton(this.deps.apply, { org, user, recipeRow: recipe }, choices);
  }
}
