import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { useAssignRequest } from "../../api/queries/requests";
import type { GuildOperator } from "../../api/types/guilds";
import type { InboxRequest } from "../../api/types/requests";
import { agentLook } from "../../app/agents";
import { relativeTime } from "../../app/format";
import { ObjectiveChip } from "../../app/ObjectiveChip";
import { Avatar, Button, Markdown, Select, Tag, cn, toast } from "@guildsrun/ui";
import { AnswerField } from "./AnswerField";

type RequestCardProps = {
  request: InboxRequest;
  /** The operators of the request's guild, whom an admin assigns it to when it needs assignment. */
  operators: readonly GuildOperator[];
  className?: string;
};

type AssignRequestProps = Pick<RequestCardProps, "request" | "operators">;

/** The operator a guild admin picks for a request whose recipient left the roster. */
function AssignRequest({ request, operators }: AssignRequestProps) {
  const assign = useAssignRequest();
  return (
    <Select
      aria-label="Assign to an operator"
      placeholder="Assign to…"
      className="w-44"
      disabled={assign.isPending}
      value=""
      options={operators.map((operator) => ({ value: operator.user_id, label: operator.name }))}
      onValueChange={(userId) =>
        assign.mutate(
          { request, userId },
          {
            onError: (error) =>
              toast({
                kind: "error",
                title: "Couldn't assign the request",
                description: error.message,
              }),
          },
        )
      }
    />
  );
}

/**
 * An open request in the Inbox: its guild, the objective its question is linked to, the agent that
 * asked, its age and the whole question.
 * The operator asked answers it on the card. A request whose recipient left the roster is shown to
 * the guild's admins, who assign it before anyone answers.
 */
export function RequestCard({ request, operators, className }: RequestCardProps) {
  const [answering, setAnswering] = useState(false);
  const agentName = request.agent?.name ?? request.agent_name;
  return (
    <article className={cn("flex flex-col gap-2 rounded-xl p-4", className)}>
      <div className="flex flex-wrap items-center gap-2.5">
        {request.agent ? (
          <Avatar name={agentName} size={28} {...agentLook(request.agent)} />
        ) : (
          <Avatar name={agentName} tone="dusk" size={28} />
        )}
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="text-md font-semibold">
            {request.needs_assignment
              ? `${agentName} asked ${request.recipient_name}`
              : `${agentName} asks you`}
          </span>
          <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted">
            {request.guild_name}
            {request.objective_id ? (
              <ObjectiveChip
                objective={{ guild_id: request.guild_id, id: request.objective_id }}
                title={request.objective_title}
              />
            ) : null}
          </span>
        </div>
        {request.needs_assignment ? (
          <Tag tone="ochre" font="sans">
            Needs assignment
          </Tag>
        ) : null}
        <span className="font-mono text-2xs text-muted">{relativeTime(request.created_at)}</span>
        {request.needs_assignment ? (
          <AssignRequest request={request} operators={operators} />
        ) : answering ? null : (
          <Button variant="accent" size="sm" onClick={() => setAnswering(true)}>
            Answer
          </Button>
        )}
        <Button asChild variant="outline" size="sm">
          <Link
            to="/guilds/$guildId"
            params={{ guildId: request.guild_id }}
            search={{ request: request.id }}
          >
            Open in chat
          </Link>
        </Button>
      </div>
      <Markdown density="compact">{request.question}</Markdown>
      {answering && !request.needs_assignment ? (
        <AnswerField request={request} onClose={() => setAnswering(false)} />
      ) : null}
    </article>
  );
}
