import type { GuildOperator } from "../../api/types/guilds";
import type { OperatorRequest } from "../../api/types/requests";
import { isoTime, messageTime } from "../../app/format";
import { Button, Tag } from "@guildsrun/ui";
import { RequestManageMenu } from "./RequestManageMenu";
import { requestStanding, standingLabel, type RequestStanding } from "./requests";

/** The tag ground of each standing: blue while the viewer is awaited, ochre while nobody can answer. */
const standingTone: Record<RequestStanding["kind"], "signal" | "well" | "ochre" | "tide"> = {
  "awaiting-you": "signal",
  awaiting: "well",
  "needs-assignment": "ochre",
  answered: "tide",
  withdrawn: "well",
};

type RequestStatusProps = {
  request: OperatorRequest;
  viewerId: string;
  /** The guild's operators when the viewer administers it, so they can manage the request. */
  manageWith?: readonly GuildOperator[] | undefined;
  /** Opens the answer field; absent while it is open or where the viewer cannot answer. */
  onAnswer?: (() => void) | undefined;
  /** Shows the answer's message in the chat; absent when the chat does not hold it. */
  onShowAnswer?: (() => void) | undefined;
};

/**
 * Where a request stands, shown on its question: who it waits on with **Answer** for the operator
 * asked, or who answered it and when, with a link to the answer. A guild admin manages it here.
 */
export function RequestStatus({
  request,
  viewerId,
  manageWith,
  onAnswer,
  onShowAnswer,
}: RequestStatusProps) {
  const standing = requestStanding(request, viewerId);
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Tag tone={standingTone[standing.kind]} font="sans">
        {standingLabel(standing)}
      </Tag>
      {request.closed_at ? (
        <time className="type-meta text-muted" dateTime={isoTime(request.closed_at)}>
          {messageTime(request.closed_at)}
        </time>
      ) : null}
      {standing.kind === "awaiting-you" && onAnswer ? (
        <Button variant="accent" size="xs" onClick={onAnswer}>
          Answer
        </Button>
      ) : null}
      {standing.kind === "answered" && onShowAnswer ? (
        <Button variant="ghost" size="xs" onClick={onShowAnswer}>
          View answer
        </Button>
      ) : null}
      {request.state === "open" && manageWith ? (
        <RequestManageMenu request={request} operators={manageWith} />
      ) : null}
    </div>
  );
}
