import { listAgents } from "../db/agents.js";
import { markGroupChatSeen } from "../db/group-chat.js";
import { getGuild, type GuildOperatorRow, type GuildRow } from "../db/guilds.js";
import {
  answerOperatorRequest,
  getOperatorRequest,
  getOperatorRequestByCall,
  listGuildRequests,
  reassignOperatorRequest,
  withdrawOperatorRequest,
  type OperatorRequestRow,
  type RequestActor,
  type RequestKey,
} from "../db/operator-requests.js";
import type { ObjectiveKey } from "../db/objectives.js";
import { bindQuery, isUniqueViolation, type Queryable } from "../db/pg.js";
import { groupMessageItem, operatorRequestItem, type OperatorRequestView } from "../db/views.js";
import type { GroupChat } from "../groupchat/index.js";
import { USER_TAG } from "../groupchat/tags.js";
import { newId } from "../lib/ids.js";
import type { RunQuestion, RunRequests } from "../toolbox/types.js";

/** A refused request action, with the HTTP status it answers with. */
export class RequestError extends Error {
  status: 403 | 404 | 409 | 422 | 503;
  detail: string;

  constructor(status: RequestError["status"], detail: string) {
    super(detail);
    this.name = "RequestError";
    this.status = status;
    this.detail = detail;
  }
}

/** The db/ functions operator requests are read and written through, on `db`. */
function requestsDatabase(db: Queryable) {
  return {
    getGuild: bindQuery(db, getGuild),
    listAgents: bindQuery(db, listAgents),
    getOperatorRequest: bindQuery(db, getOperatorRequest),
    getOperatorRequestByCall: bindQuery(db, getOperatorRequestByCall),
    listGuildRequests: bindQuery(db, listGuildRequests),
    answerOperatorRequest: bindQuery(db, answerOperatorRequest),
    withdrawOperatorRequest: bindQuery(db, withdrawOperatorRequest),
    reassignOperatorRequest: bindQuery(db, reassignOperatorRequest),
    markGroupChatSeen: bindQuery(db, markGroupChatSeen),
  };
}

export type RequestsDatabase = ReturnType<typeof requestsDatabase>;

/** What `group_post` answers a question with: the message it posted and the request it opened. */
export function askedResult(request: Pick<OperatorRequestRow, "id" | "question_message_id" | "question_seq">): string {
  return `posted id=${request.question_message_id} seq=${request.question_seq} request_id=${request.id}`;
}

/**
 * The operator of the guild a question names, with or without a leading `@`. A name that is no
 * operator's, an agent's name, and `user`, which names every operator, are refused with the
 * operators the question can go to.
 */
export function requestRecipient(
  name: string,
  operators: readonly GuildOperatorRow[],
  agentNames: ReadonlySet<string>,
): GuildOperatorRow {
  const asked = name.trim().replace(/^@/, "");
  const operator = operators.find((candidate) => candidate.name === asked);
  if (operator !== undefined) {
    return operator;
  }
  const available = operators.length
    ? `Operators of this guild: ${operators.map((candidate) => candidate.name).join(", ")}.`
    : "This guild has no operator.";
  const why =
    asked === USER_TAG
      ? "a request goes to one operator, not to every operator"
      : agentNames.has(asked)
        ? `${asked} is an agent; a request goes to an operator`
        : `${asked || "(empty)"} is not an operator of this guild`;
  throw new RequestError(422, `request_answer_from: ${why}. Nothing was posted. ${available}`);
}

/**
 * The questions agents ask operators in a guild's chat: asking one, answering it, withdrawing it,
 * and moving it to another operator. Each change is committed first, then published on the
 * guild's stream as `group.request.changed`.
 */
export class OperatorRequests implements RunRequests {
  constructor(
    readonly db: RequestsDatabase,
    private readonly chat: GroupChat,
  ) {}

  /** The guild's open requests, and the settled ones whose question is still in its chat, oldest first. */
  async list(guildId: string): Promise<OperatorRequestView[]> {
    return (await this.db.listGuildRequests(guildId)).map(operatorRequestItem);
  }

  /**
   * Posts the run's question to the guild's chat as an open request to the operator it names, and
   * answers with the message's id and seq and the request's id. A call that already asked answers
   * as it did then. A name that is not one operator's is refused before anything is posted. The
   * request keeps the objective the question is linked to.
   */
  async askFromRun(question: RunQuestion): Promise<string> {
    const replayed = await this.db.getOperatorRequestByCall(question.runId, question.toolCallId);
    if (replayed !== null) {
      return askedResult(replayed);
    }
    const guild = await this.db.getGuild(question.guildId);
    if (guild === null) {
      throw new RequestError(404, "guild is not available");
    }
    const members = await this.db.listAgents(question.guildId);
    const recipient = requestRecipient(question.recipient, guild.operators, new Set(members.map((member) => member.name)));
    const request = {
      id: newId("req"),
      orgId: guild.org_id,
      recipientUserId: recipient.user_id,
      recipientName: recipient.name,
      toolCallId: question.toolCallId,
    };
    try {
      const outcome = await this.chat.postRunMessage({ ...question, request });
      if ("refused" in outcome) {
        return outcome.refused;
      }
    } catch (error) {
      // The same call, made twice at once: the other one asked.
      const first = isUniqueViolation(error) ? await this.db.getOperatorRequestByCall(question.runId, question.toolCallId) : null;
      if (first === null) {
        throw error;
      }
      return askedResult(first);
    }
    return askedResult(await this.published({ guild_id: question.guildId, id: request.id }));
  }

  /**
   * Answers an open request as `user`, the operator it waits on: one public reply to the question,
   * addressed to the asking agent, committed with the request's answer. The same answer sent again
   * by the same operator answers as the first did; any other answer to a settled request is 409.
   */
  async answer(guild: GuildRow, requestId: string, user: RequestActor, content: string): Promise<OperatorRequestView> {
    if (!content.trim()) {
      throw new RequestError(422, "content must contain non-whitespace text");
    }
    const key = { guild_id: guild.id, id: requestId };
    const outcome = await this.db.answerOperatorRequest({ ...key, ...user, content }, new Date());
    if (outcome.kind === "missing") {
      throw new RequestError(404, "request not found");
    }
    if (outcome.kind === "refused") {
      throw new RequestError(403, refusal(outcome.request));
    }
    if (outcome.kind === "settled") {
      const { request } = outcome;
      if (request.state === "answered" && request.closed_by_user_id === user.userId && request.answer === content) {
        return operatorRequestItem(request);
      }
      throw new RequestError(409, settledDetail(request));
    }
    const message = groupMessageItem(outcome.message);
    await this.db.markGroupChatSeen({ guild_id: guild.id, user_id: user.userId, seen_through_seq: message.seq }, new Date());
    const view = operatorRequestItem(outcome.request);
    await this.chat.publish(guild.id, "group.request.changed", view);
    await this.resumed(outcome.resumed);
    await this.chat.committed(guild.id, message);
    return view;
  }

  /** Withdraws an open request as `user`, a guild admin; 409 once it is answered or withdrawn. */
  async withdraw(guild: GuildRow, requestId: string, user: RequestActor): Promise<OperatorRequestView> {
    const key = { guild_id: guild.id, id: requestId };
    const resumed = await this.db.withdrawOperatorRequest(key, user, new Date());
    if (resumed === null) {
      throw await this.notOpen(key);
    }
    await this.resumed(resumed);
    return operatorRequestItem(await this.published(key));
  }

  /** Publishes each objective a settled request returned to its earlier state as changed. */
  private async resumed(objectives: readonly ObjectiveKey[]): Promise<void> {
    for (const objective of objectives) {
      await this.chat.publish(objective.guild_id, "guild.objectives.changed", { objective_id: objective.id });
    }
  }

  /** Moves an open request to another operator of its guild; 422 for a user who is not one, 409 once it is settled. */
  async reassign(guild: GuildRow, requestId: string, recipientUserId: string): Promise<OperatorRequestView> {
    const key = { guild_id: guild.id, id: requestId };
    if (!guild.operators.some((operator) => operator.user_id === recipientUserId)) {
      await this.open(key);
      throw new RequestError(422, "the new recipient must be an operator of this guild");
    }
    if (!(await this.db.reassignOperatorRequest(key, recipientUserId, new Date()))) {
      throw await this.notOpen(key);
    }
    return operatorRequestItem(await this.published(key));
  }

  /** Publishes the request as it now is on its guild's stream. */
  async published(key: RequestKey): Promise<OperatorRequestRow> {
    const request = await this.db.getOperatorRequest(key);
    if (request === null) {
      throw new RequestError(404, "request not found");
    }
    await this.chat.publish(key.guild_id, "group.request.changed", operatorRequestItem(request));
    return request;
  }

  /** The request when it is open; 404 when the guild has none such, 409 once it is settled. */
  private async open(key: RequestKey): Promise<OperatorRequestRow> {
    const request = await this.db.getOperatorRequest(key);
    if (request === null || request.state !== "open") {
      throw await this.notOpen(key);
    }
    return request;
  }

  /** Why a request could not be changed: 404 when the guild has none such, else 409 with how it was settled. */
  private async notOpen(key: RequestKey): Promise<RequestError> {
    const request = await this.db.getOperatorRequest(key);
    if (request === null) {
      return new RequestError(404, "request not found");
    }
    return new RequestError(409, request.state === "open" ? "the request changed; reload it" : settledDetail(request));
  }
}

function refusal(request: OperatorRequestRow): string {
  return request.needs_assignment
    ? `${request.recipient_name} is no longer an operator of this guild; a guild admin must assign the request first`
    : `only ${request.recipient_name} can answer this request`;
}

function settledDetail(request: OperatorRequestRow): string {
  if (request.state === "answered") {
    return `the request was already answered by ${request.closed_by_name ?? "its operator"}`;
  }
  return request.closed_by_name ? `the request was withdrawn by ${request.closed_by_name}` : "the request was withdrawn";
}

/** The operator requests of guilds, read and written on `db` and posted through `chat`. */
export function operatorRequests(db: Queryable, chat: GroupChat): OperatorRequests {
  return new OperatorRequests(requestsDatabase(db), chat);
}
