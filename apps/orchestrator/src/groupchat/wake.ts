import { fileReferences } from "../artifacts/references.js";
import type { GroupMessageRow } from "../db/group-chat.js";
import type { RunMessage } from "../db/runs.js";
import type { RunInputMetadata, UserMessage } from "../db/schema/index.js";
import type { AddressedMessage } from "./delivery.js";
import { historyItem, requiredInput, type GroupHistoryItem } from "./history.js";

/**
 * The seq of the message a group run is linked to: the latest of `addressed` that names the agent
 * itself, else the latest the routing selected it for. Null when the run was addressed with none.
 */
export function wakeSeq(addressed: readonly AddressedMessage[]): number | null {
  const direct = addressed.filter((message) => message.direct);
  return (direct.at(-1) ?? addressed.at(-1))?.seq ?? null;
}

/**
 * What `Group Chat info` tells a woken group run: the messages it must consider, the messages
 * those reply to, the chat's latest message, and whether one of the first tags the agent. The
 * latest message is `{seq}` alone when one of the two lists already carries it.
 */
export type GroupChatWakeInfo = {
  addressedMessages: GroupHistoryItem[];
  replyParents: GroupHistoryItem[];
  latestMessage: GroupHistoryItem | { seq: number } | null;
  youWereTagged: boolean;
};

/**
 * The message a group run opens with, and what it records about the delivery. `rows` are the
 * public rows through the run's snapshot, `addressedSeqs` those of them the agent must consider,
 * `wakeSeq` the one of those the run is linked to, and `recipients` the names that one selected.
 */
export function groupChatUserMessage(args: {
  rows: GroupMessageRow[];
  viewerId?: string;
  addressedSeqs?: readonly number[];
  wakeSeq?: number | null;
  recipients?: string[];
  briefFiles?: readonly string[] | undefined;
}): RunMessage {
  const { addressed, parents } = requiredInput(args.rows, args.addressedSeqs ?? []);
  const supplied = new Set([...addressed, ...parents].map((row) => Number(row.seq)));
  const last = args.rows.at(-1);
  const info: GroupChatWakeInfo = {
    addressedMessages: addressed.map(historyItem),
    replyParents: parents.map(historyItem),
    latestMessage:
      last === undefined ? null : supplied.has(Number(last.seq)) ? { seq: Number(last.seq) } : historyItem(last),
    youWereTagged:
      args.viewerId !== undefined && addressed.some((row) => row.tagged_agent_ids.includes(args.viewerId ?? "")),
  };
  const payload: UserMessage = {
    role: "user",
    content: `Group Chat info: ${JSON.stringify(info, null, 2)}`,
  };
  const woke = addressed.find((row) => Number(row.seq) === args.wakeSeq) ?? addressed.at(-1) ?? last;
  if (woke === undefined) {
    return [payload, { source: "group_chat" }];
  }
  const paths = new Set([
    ...[...addressed, ...parents].flatMap((row) => fileReferences(row.content)),
    ...(args.briefFiles ?? []),
  ]);
  const metadata: RunInputMetadata = {
    ...(paths.size ? { file_references: [...paths] } : {}),
    source: "group_chat",
    group_message_id: woke.id,
    group_seq: woke.seq,
    ...(woke.reply_to_seq !== null && woke.reply_to_seq !== undefined ? { reply_to_seq: Number(woke.reply_to_seq) } : {}),
    author_type: woke.author_type,
    author_name: woke.author_name,
    tagged: woke.tagged_names,
    you_were_tagged: info.youWereTagged,
    recipients: [...(args.recipients ?? [])].sort(),
  };
  return [payload, metadata];
}
