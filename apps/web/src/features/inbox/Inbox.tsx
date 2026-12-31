import { useNavigate, useSearch } from "@tanstack/react-router";
import { CheckCheck } from "lucide-react";
import { useState } from "react";
import { useNotifications } from "../../api/queries/chat";
import { useGuilds } from "../../api/queries/guilds";
import { useSetAnyIssueStatus } from "../../api/queries/issues";
import type { GuildOperator } from "../../api/types/guilds";
import { agentLook } from "../../app/agents";
import { relativeTime } from "../../app/format";
import { disablesAgent, type SeverityFilter } from "../../app/issues";
import { IssueSeverityFilter } from "../../app/IssueSeverityFilter";
import {
  Button,
  Markdown,
  Segmented,
  IssueCard,
  Banner,
  EmptyState,
  SkeletonRows,
  toast,
} from "@guildsrun/ui";
import { RequestCard } from "../requests/RequestCard";
import { useInvestigateIssue } from "../studio/investigate";
import { entryGround, inboxEntries, type InboxFilter } from "./entries";

const noOperators: readonly GuildOperator[] = [];

/**
 * What needs the operator, across the guilds they operate: the requests agents addressed to them
 * and the issues agents reported. Answering a request clears it; resolving an issue clears it. The
 * address holds the severity the issues are filtered to.
 */
export function Inbox() {
  const navigate = useNavigate();
  const notifications = useNotifications();
  const setStatus = useSetAnyIssueStatus();
  const guilds = useGuilds();
  const { investigate } = useInvestigateIssue();
  const [filter, setFilter] = useState<InboxFilter>("all");
  const severity: SeverityFilter = useSearch({ from: "/inbox" }).severity ?? "all";

  const requests = notifications.data?.requests ?? [];
  const operatorsOf = (guildId: string): readonly GuildOperator[] =>
    guilds.data?.find((guild) => guild.id === guildId)?.operators ?? noOperators;
  const issues = notifications.data?.issues ?? [];
  const entries = inboxEntries(notifications.data, filter, severity);

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-6 py-8 md:px-10">
      <div className="mx-auto flex max-w-240 flex-col gap-5">
        <header className="flex flex-wrap items-end gap-3">
          <div className="flex min-w-60 flex-1 flex-col gap-1">
            <h1 className="type-h1">Inbox</h1>
            <p className="text-sm text-fg-2">
              Requests agents addressed to you and issues they reported, from the guilds you
              operate. Answering a request or resolving an issue clears it.
            </p>
          </div>
          <Segmented
            size="sm"
            label="Show"
            value={filter}
            onValueChange={setFilter}
            options={[
              { value: "all", label: "All", count: requests.length + issues.length },
              { value: "requests", label: "Requests", count: requests.length },
              { value: "issues", label: "Issues", count: issues.length },
            ]}
          />
        </header>
        <IssueSeverityFilter
          issues={issues}
          value={severity}
          onValueChange={(next) =>
            void navigate({
              to: "/inbox",
              search: next === "all" ? {} : { severity: next },
              replace: true,
            })
          }
        />

        {notifications.isPending ? (
          <SkeletonRows rows={5} label="Loading the inbox" />
        ) : notifications.isError ? (
          <Banner
            tone="error"
            title="Couldn't load the inbox"
            meta={notifications.error.message}
            action={
              <Button variant="outline" size="sm" onClick={() => void notifications.refetch()}>
                Retry
              </Button>
            }
          />
        ) : entries.length === 0 ? (
          <EmptyState
            icon={CheckCheck}
            title={severity === "all" ? "Nothing needs you" : "No issue of this severity"}
            description="Agents' requests to you and the issues they report appear here for the guilds you operate."
          />
        ) : (
          <div className="flex flex-col gap-3">
            {entries.map((entry) => {
              if (entry.kind === "request")
                return (
                  <RequestCard
                    key={`request-${entry.request.id}`}
                    className={entryGround.request}
                    request={entry.request}
                    operators={operatorsOf(entry.request.guild_id)}
                  />
                );
              const issue = entry.issue;
              const look = issue.agent ? agentLook(issue.agent) : { tone: "dusk" as const };
              const agentId = issue.agent_id;
              const runId = issue.run_id;
              return (
                <IssueCard
                  key={`issue-${issue.id}`}
                  className={entryGround.issue}
                  summary={issue.summary}
                  kind={issue.kind}
                  severity={issue.severity}
                  status={issue.status}
                  disablesAgent={disablesAgent(issue)}
                  guildName={issue.guild_name}
                  agent={{ name: issue.agent?.name ?? issue.agent_name, ...look }}
                  age={relativeTime(issue.created_at)}
                  {...(issue.tool_name ? { toolName: issue.tool_name } : {})}
                  {...(issue.detail
                    ? { detail: <Markdown density="compact">{issue.detail}</Markdown> }
                    : {})}
                  {...(issue.status === "open"
                    ? { onInvestigate: () => void investigate(issue) }
                    : {})}
                  onStatusChange={(status) =>
                    setStatus.mutate(
                      { guildId: issue.guild_id, issueId: issue.id, status },
                      {
                        onError: (error) =>
                          toast({
                            kind: "error",
                            title: "Couldn't update the issue",
                            description: error.message,
                          }),
                      },
                    )
                  }
                  {...(agentId && runId
                    ? {
                        onOpenRun: () =>
                          void navigate({
                            to: "/guilds/$guildId/agents/$agentId",
                            params: { guildId: issue.guild_id, agentId },
                            search: { run: runId },
                          }),
                      }
                    : {})}
                  pending={setStatus.isPending && setStatus.variables.issueId === issue.id}
                />
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
