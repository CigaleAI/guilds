import type { InferSelectModel } from "drizzle-orm";
import { tableColumns } from "./columns.js";
import { RowMissing } from "./errors.js";
import { insertUserGroupMessage, type GroupMessageRow } from "./group-chat.js";
import { endRequestWaits, type ObjectiveKey } from "./objectives.js";
import { type Queryable, stamp, withTransaction } from "./pg.js";
import { agents, guilds, objectives, operatorRequests } from "./schema/index.js";

type Agent = InferSelectModel<typeof agents>;

/**
 * An operator request with what its guild says of it now: whether its recipient has left the
 * roster while it is open, so an admin must assign it, whether its question's message is still in
 * the chat, and the title of the objective its question is linked to, null when it is linked to none.
 */
export type OperatorRequestRow = InferSelectModel<typeof operatorRequests> & {
  needs_assignment: boolean;
  question_in_chat: boolean;
  objective_title: InferSelectModel<typeof objectives>["title"] | null;
};

/** A request as an inbox lists it: with its guild's name and its agent's look, null once the agent is gone. */
export type InboxRequestRow = OperatorRequestRow & {
  guild_name: InferSelectModel<typeof guilds>["name"];
  avatar_shape: Agent["avatar_shape"] | null;
  avatar_color: Agent["avatar_color"] | null;
};

/** One of an agent's open requests as its State lists it. */
export type AgentOpenRequestRow = Pick<
  OperatorRequestRow,
  "id" | "recipient_name" | "question" | "question_seq" | "created_at"
>;

const ON_ROSTER = `EXISTS (
  SELECT 1 FROM guild_operators ro WHERE ro.guild_id = q.guild_id AND ro.user_id = q.recipient_user_id
)`;

const REQUEST_COLUMNS = `
  ${tableColumns(operatorRequests, "q")},
  (q.state = 'open' AND NOT ${ON_ROSTER}) AS needs_assignment,
  EXISTS (
    SELECT 1 FROM group_messages qm WHERE qm.guild_id = q.guild_id AND qm.seq = q.question_seq
  ) AS question_in_chat,
  (SELECT qo.title FROM objectives qo WHERE qo.id = q.objective_id) AS objective_title`;

/** A request, by its guild and its id. */
export type RequestKey = Pick<OperatorRequestRow, "guild_id" | "id">;

export async function getOperatorRequest(pool: Queryable, key: RequestKey): Promise<OperatorRequestRow | null> {
  const result = await pool.query<OperatorRequestRow>(
    `SELECT ${REQUEST_COLUMNS} FROM operator_requests q WHERE q.guild_id = $1 AND q.id = $2`,
    [key.guild_id, key.id],
  );
  return result.rows[0] ?? null;
}

/** The request one tool call of a run asked; null when that call asked none. */
export async function getOperatorRequestByCall(
  pool: Queryable,
  runId: string,
  toolCallId: string,
): Promise<OperatorRequestRow | null> {
  const result = await pool.query<OperatorRequestRow>(
    `SELECT ${REQUEST_COLUMNS} FROM operator_requests q WHERE q.source_run_id = $1 AND q.tool_call_id = $2`,
    [runId, toolCallId],
  );
  return result.rows[0] ?? null;
}

/** The guild's open requests, and the settled ones whose question is still in its chat, oldest first. */
export async function listGuildRequests(pool: Queryable, guildId: string): Promise<OperatorRequestRow[]> {
  const result = await pool.query<OperatorRequestRow>(
    `SELECT ${REQUEST_COLUMNS}
     FROM operator_requests q
     WHERE q.guild_id = $1
       AND (q.state = 'open' OR EXISTS (
         SELECT 1 FROM group_messages m WHERE m.guild_id = q.guild_id AND m.seq = q.question_seq
       ))
     ORDER BY q.created_at, q.id`,
    [guildId],
  );
  return result.rows;
}

/**
 * The open requests that wait on this user in the organisation, oldest first: those addressed to
 * them in the guilds they operate, and, in the guilds they administer, those whose recipient has
 * left the roster.
 */
export async function listInboxRequests(pool: Queryable, orgId: string, userId: string): Promise<InboxRequestRow[]> {
  const result = await pool.query<InboxRequestRow>(
    `SELECT ${REQUEST_COLUMNS}, p.name AS guild_name, a.avatar_shape, a.avatar_color
     FROM operator_requests q
     JOIN guild_operators go ON go.guild_id = q.guild_id AND go.user_id = $2
     JOIN guilds p ON p.id = q.guild_id
     LEFT JOIN agents a ON a.id = q.agent_id
     WHERE q.org_id = $1 AND q.state = 'open'
       AND (q.recipient_user_id = $2 OR (go.role = 'admin' AND NOT ${ON_ROSTER}))
     ORDER BY q.created_at, q.id`,
    [orgId, userId],
  );
  return result.rows;
}

/** The agent's open requests, oldest first. */
export async function listAgentOpenRequests(pool: Queryable, agentId: string): Promise<AgentOpenRequestRow[]> {
  const result = await pool.query<AgentOpenRequestRow>(
    `SELECT id, recipient_name, question, question_seq, created_at
     FROM operator_requests
     WHERE agent_id = $1 AND state = 'open'
     ORDER BY created_at, id`,
    [agentId],
  );
  return result.rows;
}

/** An operator's answer to a request: who answers, and their words. */
export type RequestAnswer = RequestKey & { userId: string; userName: string; content: string };

/**
 * What became of an answer: `answered` with the reply it posted and the objectives whose wait on
 * the request it ended; `settled` when the request was already answered or withdrawn; `refused`
 * when the user is not the operator it waits on; `missing` when the guild has no such request.
 */
export type AnswerOutcome =
  | { kind: "answered"; request: OperatorRequestRow; message: GroupMessageRow; resumed: ObjectiveKey[] }
  | { kind: "settled"; request: OperatorRequestRow }
  | { kind: "refused"; request: OperatorRequestRow }
  | { kind: "missing" };

/** The reply's text: the operator's words, under the saved question when its message left the chat. */
function answerContent(request: OperatorRequestRow, content: string): string {
  if (request.question_in_chat) {
    return content;
  }
  const quoted = request.question.split("\n").map((line) => `> ${line}`).join("\n");
  return `${quoted}\n\n${content}`;
}

/**
 * Answers an open request as the operator it waits on: posts their reply to the guild's chat,
 * addressed to the asking agent by id, and records the answer, in one transaction under the
 * guild's row lock that posts take. The reply links to the question while its message is in the
 * chat, and quotes the saved question once it is not. It is linked to the objective of the
 * question, which the request keeps, and each objective that waits on the request returns to the
 * state it had before.
 */
export async function answerOperatorRequest(pool: Queryable, answer: RequestAnswer, now: Date): Promise<AnswerOutcome> {
  return withTransaction(pool, async (client) => {
    await client.query(`SELECT id FROM guilds WHERE id = $1 FOR UPDATE`, [answer.guild_id]);
    await client.query(`SELECT id FROM operator_requests WHERE guild_id = $1 AND id = $2 FOR UPDATE`, [
      answer.guild_id,
      answer.id,
    ]);
    const request = await getOperatorRequest(client, answer);
    if (request === null) {
      return { kind: "missing" };
    }
    if (request.state !== "open") {
      return { kind: "settled", request };
    }
    if (request.needs_assignment || request.recipient_user_id !== answer.userId) {
      return { kind: "refused", request };
    }
    const message = await insertUserGroupMessage(
      client,
      {
        guildId: answer.guild_id,
        content: answerContent(request, answer.content),
        taggedNames: [],
        taggedAgentIds: request.agent_id === null ? [] : [request.agent_id],
        taggedUserIds: [],
        authorName: answer.userName,
        authorUserId: answer.userId,
        replyToSeq: request.question_in_chat ? request.question_seq : null,
        answerToRequestId: request.id,
        objectiveId: request.objective_id,
      },
      now,
    );
    if (message === null) {
      throw new RowMissing("answer insert failed");
    }
    await client.query(
      `UPDATE operator_requests
       SET state = 'answered', answer = $3, answer_seq = $4, closed_by_user_id = $5, closed_by_name = $6,
           closed_at = $7, updated_at = $7
       WHERE guild_id = $1 AND id = $2`,
      [answer.guild_id, answer.id, answer.content, message.seq, answer.userId, answer.userName, stamp(now)],
    );
    const answered = await getOperatorRequest(client, answer);
    if (answered === null) {
      throw new RowMissing("answered request not found");
    }
    const by = { id: answer.userId, name: answer.userName };
    const resumed = await endRequestWaits(client, answer.id, { outcome: "answered", by }, now);
    return { kind: "answered", request: answered, message, resumed };
  });
}

/** A user closing or moving a request: who acts. */
export type RequestActor = { userId: string; userName: string };

/**
 * Withdraws the request when it is open, under its row lock, and returns the objectives whose wait
 * on it that ended, each back in the state it had before. Null when the request is not open, or
 * the guild has none such.
 */
export async function withdrawOperatorRequest(
  pool: Queryable,
  key: RequestKey,
  actor: RequestActor,
  now: Date,
): Promise<ObjectiveKey[] | null> {
  return withTransaction(pool, async (client) => {
    await client.query(`SELECT id FROM operator_requests WHERE guild_id = $1 AND id = $2 FOR UPDATE`, [
      key.guild_id,
      key.id,
    ]);
    const result = await client.query<{ id: string }>(
      `UPDATE operator_requests
       SET state = 'withdrawn', closed_by_user_id = $3, closed_by_name = $4, closed_at = $5, updated_at = $5
       WHERE guild_id = $1 AND id = $2 AND state = 'open'
       RETURNING id`,
      [key.guild_id, key.id, actor.userId, actor.userName, stamp(now)],
    );
    if (!result.rows.length) {
      return null;
    }
    const by = { id: actor.userId, name: actor.userName };
    return endRequestWaits(client, key.id, { outcome: "withdrawn", by }, now);
  });
}

/**
 * Moves the request to another operator of its guild when it is open; false when it is not, the
 * guild has none such, or the user is not one of the guild's operators.
 */
export async function reassignOperatorRequest(
  pool: Queryable,
  key: RequestKey,
  recipientUserId: string,
  now: Date,
): Promise<boolean> {
  const result = await pool.query<{ id: string }>(
    `UPDATE operator_requests q
     SET recipient_user_id = u.id, recipient_name = u.name, updated_at = $4
     FROM guild_operators go
     JOIN users u ON u.id = go.user_id
     WHERE q.guild_id = $1 AND q.id = $2 AND q.state = 'open'
       AND go.guild_id = q.guild_id AND go.user_id = $3
     RETURNING q.id`,
    [key.guild_id, key.id, recipientUserId, stamp(now)],
  );
  return result.rows.length > 0;
}

/**
 * Withdraws the agent's open requests, on behalf of no user, each under its row lock, and returns
 * the guild's requests it withdrew. Each objective that waits on one returns to the state it had
 * before. It runs on the transaction of its caller.
 */
export async function withdrawAgentRequests(client: Queryable, agentId: string, now: Date): Promise<RequestKey[]> {
  const open = await client.query<RequestKey>(
    `SELECT guild_id, id FROM operator_requests WHERE agent_id = $1 AND state = 'open' ORDER BY id FOR UPDATE`,
    [agentId],
  );
  for (const request of open.rows) {
    await client.query(
      `UPDATE operator_requests SET state = 'withdrawn', closed_at = $2, updated_at = $2 WHERE id = $1`,
      [request.id, stamp(now)],
    );
    await endRequestWaits(client, request.id, { outcome: "withdrawn", by: null }, now);
  }
  return open.rows;
}
