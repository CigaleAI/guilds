import type { ReactNode } from "react";
import type { OperatorRequest } from "../../api/types/requests";
import { isoTime, messageTime } from "../../app/format";
import { Markdown, cn } from "@guildsrun/ui";

type ClearedQuestionProps = {
  request: OperatorRequest;
  /** Whether the operator was just brought to this question. */
  lit: boolean;
  /** Where the request stands, and its answer field while it is open. */
  children?: ReactNode;
};

/**
 * An open request whose message the chat no longer holds, shown from its saved text at the start
 * of the log, so it can still be found and answered after the chat was cleared.
 */
export function ClearedQuestion({ request, lit, children }: ClearedQuestionProps) {
  return (
    <article
      data-request={request.id}
      aria-label={`${request.agent_name}'s question, asked before the chat was cleared`}
      className={cn(
        "flex flex-col gap-2 rounded-xl bg-surface px-5 py-3.5 text-md",
        lit && "ring-2 ring-signal",
      )}
    >
      <header className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
        <span className="text-md font-bold">{request.agent_name}</span>
        <time className="type-meta text-muted" dateTime={isoTime(request.created_at)}>
          {messageTime(request.created_at)}
        </time>
        <span className="type-meta text-muted">asked before the chat was cleared</span>
      </header>
      <Markdown density="compact">{request.question}</Markdown>
      {children}
    </article>
  );
}
