import { Type, type Static } from "typebox";
import { getGroupChatSeenThrough, markGroupChatSeen } from "../db/group-chat.js";
import type { Queryable } from "../db/pg.js";
import type { GroupMessageView } from "../db/views.js";
import { GroupChatError, type GroupChat, type GroupChatView, type MessageAuthor, type UserPost } from "./index.js";

/** What an operator reads and posts a guild's group chat through, built once from the app's services. */
export type GroupChatOperatorServices = {
  db: Queryable;
  /** The guilds' group chat; absent on a box without a generation loop. */
  chat: GroupChat | null;
  /** Tells a user's open inboxes that their unread counts changed. */
  inbox: { ping(userIds: string[]): Promise<void> };
};

/**
 * An operator's message to the group chat, the earlier message it replies to, whether it
 * interrupts the runs it targets, and the objective its text mentions. Without `objective_id`, a
 * reply takes the objective of the message it replies to; null links none.
 */
export const OperatorMessageSchema = Type.Object({
  content: Type.String(),
  interrupt: Type.Optional(Type.Boolean()),
  reply_to_seq: Type.Optional(Type.Integer({ minimum: 1 })),
  objective_id: Type.Optional(Type.Union([Type.String({ minLength: 1 }), Type.Null()])),
});

export type OperatorMessage = Static<typeof OperatorMessageSchema>;

/**
 * A guild's group chat as one operator reads it: its state, and the seq they have read it
 * through; null before they have read any of it.
 */
export type OperatorGroupChat = GroupChatView & { seen_through_seq: number | null };

/** The guilds' group chat; a box without a generation loop has none (503). */
export function groupChatOf(services: GroupChatOperatorServices): GroupChat {
  if (services.chat === null) {
    throw new GroupChatError(503, "generation is unavailable");
  }
  return services.chat;
}

/** The guild's group chat with how far the user has read it. */
export async function readGroupChat(
  services: GroupChatOperatorServices,
  guildId: string,
  userId: string,
): Promise<OperatorGroupChat> {
  const chat = await groupChatOf(services).state(guildId);
  return { ...chat, seen_through_seq: await getGroupChatSeenThrough(services.db, guildId, userId) };
}

/** Records that the user has read the group chat through message `seq`; it never moves back. */
export async function markGroupChatRead(
  services: GroupChatOperatorServices,
  guildId: string,
  userId: string,
  seq: number,
): Promise<{ seen_through_seq: number }> {
  if (!Number.isInteger(seq) || seq < 0) {
    throw new GroupChatError(422, "seen_through_seq must be a non-negative integer");
  }
  const seen = await markGroupChatSeen(
    services.db,
    { guild_id: guildId, user_id: userId, seen_through_seq: seq },
    new Date(),
  );
  await services.inbox.ping([userId]);
  return { seen_through_seq: seen };
}

/** Posts the operator's message, interrupting the agents it addresses when asked; their own message counts as read. */
export async function postOperatorMessage(
  services: GroupChatOperatorServices,
  guildId: string,
  author: MessageAuthor,
  message: OperatorMessage,
): Promise<GroupMessageView> {
  const chat = groupChatOf(services);
  const post: UserPost = {
    content: message.content,
    ...(message.reply_to_seq === undefined ? {} : { replyToSeq: message.reply_to_seq }),
    ...(message.objective_id === undefined ? {} : { objectiveId: message.objective_id }),
  };
  const posted =
    message.interrupt === true
      ? await chat.postUserInterruption(guildId, post, author)
      : await chat.postUser(guildId, post, author);
  await markGroupChatSeen(
    services.db,
    { guild_id: guildId, user_id: author.id, seen_through_seq: posted.seq },
    new Date(),
  );
  await services.inbox.ping([author.id]);
  return posted;
}
