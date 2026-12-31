import type { GroupMessageRow } from "../db/group-chat.js";

/** A public message as the recipient rules read it: where it sits, who wrote it, whom it tags, and what it replies to. */
export type RecipientMessage = Pick<
  GroupMessageRow,
  "seq" | "author_type" | "author_agent_id" | "tagged_agent_ids"
> &
  Partial<Pick<GroupMessageRow, "reply_to_seq">>;

/** A target message as reply routing reads it: whether an agent wrote it, and which agent. */
export type ReplyAuthorRow = Pick<RecipientMessage, "author_type" | "author_agent_id">;

/**
 * The active member ids a public message directly addresses: the members it tags (leaving out an
 * agent's tag of itself), or, for an untagged operator reply to a member agent's post, that agent.
 */
export function addressedAgentIds(
  row: RecipientMessage,
  rowsBySeq: ReadonlyMap<number, ReplyAuthorRow>,
  memberIds: ReadonlySet<string>,
): string[] {
  if (row.author_type === "agent") {
    return row.tagged_agent_ids.filter((id) => id !== row.author_agent_id && memberIds.has(id));
  }
  if (row.tagged_agent_ids.length > 0) {
    return row.tagged_agent_ids.filter((id) => memberIds.has(id));
  }
  const replySeq = row.reply_to_seq;
  if (replySeq === null || replySeq === undefined) {
    return [];
  }
  const target = rowsBySeq.get(Number(replySeq));
  if (target?.author_type === "agent" && target.author_agent_id !== null && memberIds.has(target.author_agent_id)) {
    return [target.author_agent_id];
  }
  return [];
}

/**
 * Whether a public message leaves its recipients to routing: an operator's post that tags no
 * agent and replies to no member agent's post. Any other message names its recipients itself, an
 * agent's post that tags no peer naming none.
 */
export function leavesRecipientsToRouting(
  row: RecipientMessage,
  rowsBySeq: ReadonlyMap<number, ReplyAuthorRow>,
  memberIds: ReadonlySet<string>,
): boolean {
  return (
    row.author_type === "user" &&
    !row.tagged_agent_ids.length &&
    !addressedAgentIds(row, rowsBySeq, memberIds).length
  );
}
