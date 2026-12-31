import type { Notifications } from "../../api/types/chat";
import type { InboxIssue } from "../../api/types/issues";
import type { InboxRequest } from "../../api/types/requests";
import { issuesOfSeverity, type SeverityFilter } from "../../app/issues";

export type InboxFilter = "all" | "requests" | "issues";

export type InboxEntry =
  | { kind: "request"; at: string; request: InboxRequest }
  | { kind: "issue"; at: string; issue: InboxIssue };

/** The card ground of each kind of entry: blue for a request, red for an issue. */
export const entryGround: Record<InboxEntry["kind"], string> = {
  request: "bg-signal-wash",
  issue: "bg-alert-wash",
};

/**
 * The inbox's requests and issues the filters keep, newest first. A severity keeps the issues of
 * that level and no request, since a request has none.
 */
export function inboxEntries(
  inbox: Notifications | undefined,
  filter: InboxFilter,
  severity: SeverityFilter,
): InboxEntry[] {
  const requests = filter === "issues" || severity !== "all" ? [] : (inbox?.requests ?? []);
  const issues = filter === "requests" ? [] : issuesOfSeverity(inbox?.issues ?? [], severity);
  return [
    ...requests.map((request) => ({ kind: "request" as const, at: request.created_at, request })),
    ...issues.map((issue) => ({ kind: "issue" as const, at: issue.created_at, issue })),
  ].sort((a, b) => b.at.localeCompare(a.at));
}
