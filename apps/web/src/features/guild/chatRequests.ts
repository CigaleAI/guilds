import { useMemo } from "react";
import { useNotifications } from "../../api/queries/chat";
import { useGuildRequests } from "../../api/queries/requests";
import type { Guild, GuildOperator } from "../../api/types/guilds";
import type { InboxRequest, OperatorRequest } from "../../api/types/requests";
import { clearedQuestions, requestsAwaiting } from "../requests/requests";
import { isGuildAdmin } from "./permissions";

/** A guild's requests as its group chat shows them to one viewer. */
export type ChatRequests = {
  byId: ReadonlyMap<string, OperatorRequest>;
  /** The open requests whose question the chat no longer holds, the oldest first. */
  cleared: OperatorRequest[];
  /** The open requests that wait for the viewer's answer, the oldest first, as the Inbox lists them. */
  awaiting: InboxRequest[];
  /** The guild's operators when the viewer administers it, so they can manage a request. */
  manageWith: readonly GuildOperator[] | undefined;
};

const noRequests: readonly OperatorRequest[] = [];
const noInboxRequests: readonly InboxRequest[] = [];

/**
 * The guild's requests for its group chat. What waits for the viewer is read from the Inbox, so it
 * holds whatever the chat has loaded, read or filtered.
 */
export function useChatRequests(guild: Guild, viewerId: string): ChatRequests {
  const requests = useGuildRequests(guild.id);
  const inbox = useNotifications();
  const listed = requests.data ?? noRequests;
  const inboxRequests = inbox.data?.requests ?? noInboxRequests;
  const byId = useMemo(() => new Map(listed.map((request) => [request.id, request])), [listed]);
  const cleared = useMemo(() => clearedQuestions(listed), [listed]);
  const awaiting = useMemo(
    () => requestsAwaiting(inboxRequests, guild.id, viewerId),
    [inboxRequests, guild.id, viewerId],
  );
  return {
    byId,
    cleared,
    awaiting,
    manageWith: isGuildAdmin(guild, viewerId) ? guild.operators : undefined,
  };
}
