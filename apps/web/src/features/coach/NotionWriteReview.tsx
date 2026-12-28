import type { ReactNode } from "react";
import { Button, Tag } from "@guildsrun/ui";
import type { NotionWriteProposal } from "../../api/types/notionWrites";
import { connectionLabel } from "./decisions";
import {
  notionOperationLabel,
  notionTargetLabel,
  notionWriteStatus,
  notionWriteWarning,
} from "./notionWriteModel";

type NotionWriteReviewProps = {
  proposal: NotionWriteProposal;
  /** Whether the operator may still answer; a request of an earlier turn shows only where it stands. */
  actionable: boolean;
  disabled: boolean;
  /** Allows the write once, or declines it. */
  onAnswer: (allow: boolean) => void;
};

/** A proposed Notion write in full, with how it ended or the buttons to decide it. */
export function NotionWriteReview({
  proposal,
  actionable,
  disabled,
  onAnswer,
}: NotionWriteReviewProps) {
  const pending = proposal.state === "pending";
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <NotionWriteDetails proposal={proposal} />
      <NotionWriteEnd proposal={proposal} />
      {pending && !actionable ? (
        <Tag tone="well" font="sans" className="self-start">
          Not decided
        </Tag>
      ) : null}
      {pending && actionable ? (
        <>
          <p className="text-sm font-medium">{notionWriteWarning[proposal.surface]}</p>
          <div className="flex gap-2">
            <Button size="sm" disabled={disabled} onClick={() => onAnswer(true)}>
              Allow once
            </Button>
            <Button variant="ghost" size="sm" disabled={disabled} onClick={() => onAnswer(false)}>
              Decline
            </Button>
          </div>
        </>
      ) : null}
    </div>
  );
}

type FieldProps = { label: string; children: ReactNode };

function Field({ label, children }: FieldProps) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <dt className="text-xs text-muted">{label}</dt>
      <dd className="text-sm break-words">{children}</dd>
    </div>
  );
}

type NotionWriteDetailsProps = { proposal: NotionWriteProposal };

/** Everything the write would do: the login, the target, and the whole title and content. */
function NotionWriteDetails({ proposal }: NotionWriteDetailsProps) {
  const { connection, write } = proposal;
  return (
    <>
      <dl className="flex flex-col gap-2">
        <Field label="Login">
          {connectionLabel(connection)} · {connection.owner_scope} login
        </Field>
        <Field label="Operation">{notionOperationLabel[write.operation]}</Field>
        <Field label={notionTargetLabel[write.operation]}>
          <span className="font-mono text-xs break-all">{write.target_id}</span>
        </Field>
        <Field label="Reason">{proposal.reason}</Field>
        {write.operation === "create_page" ? <Field label="Title">{write.title}</Field> : null}
      </dl>
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="text-xs text-muted">Content</span>
        <pre
          role="region"
          aria-label="Proposed content"
          tabIndex={0}
          className="max-h-72 overflow-auto rounded-lg bg-paper p-3 font-mono text-xs break-words whitespace-pre-wrap"
        >
          {write.content}
        </pre>
      </div>
    </>
  );
}

/** How a decided write ended: its state, the page Notion named, and Notion's own answer apart from it. */
function NotionWriteEnd({ proposal }: NotionWriteDetailsProps) {
  const status = notionWriteStatus(proposal.state);
  if (!status) return null;
  const { outcome } = proposal;
  return (
    <div role="status" className="flex min-w-0 flex-col items-start gap-2">
      <Tag tone={status.good ? "tide" : "well"} font="sans">
        {status.label}
      </Tag>
      {outcome ? <p className="text-sm text-fg-2">{outcome.message}</p> : null}
      {outcome?.page_url ? (
        <a
          href={outcome.page_url}
          target="_blank"
          rel="noreferrer"
          className="text-sm break-all underline"
        >
          Open the page in Notion
        </a>
      ) : null}
      {outcome?.evidence ? (
        <details className="w-full text-xs text-muted">
          <summary className="cursor-pointer">Notion&apos;s answer (untrusted)</summary>
          <pre className="mt-1 max-h-40 overflow-auto font-mono break-words whitespace-pre-wrap">
            {outcome.evidence}
          </pre>
        </details>
      ) : null}
    </div>
  );
}
