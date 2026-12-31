import type { GuildOperator } from "../../api/types/guilds";
import type { OperatorRequest } from "../../api/types/requests";
import { AnswerField } from "./AnswerField";
import type { OpenAnswer } from "./openAnswer";
import { RequestStatus } from "./RequestStatus";
import { awaitsAnswerFrom } from "./requests";

type RequestControlsProps = {
  request: OperatorRequest;
  viewerId: string;
  /** The guild's operators when the viewer administers it. */
  manageWith: readonly GuildOperator[] | undefined;
  /** This request's answer field, while it is the one open. */
  answer: OpenAnswer | null;
  onAnswer: () => void;
  onCloseAnswer: () => void;
  /** The seqs of the messages the chat holds, which say whether the answer can be shown. */
  chatSeqs: ReadonlyMap<number, unknown>;
  /** Brings a message of the chat into view. */
  onJumpToSeq: (seq: number) => void;
};

/** A request under its question in the chat: where it stands, and its answer field while open. */
export function RequestControls({
  request,
  viewerId,
  manageWith,
  answer,
  onAnswer,
  onCloseAnswer,
  chatSeqs,
  onJumpToSeq,
}: RequestControlsProps) {
  const open = answer !== null && awaitsAnswerFrom(request, viewerId);
  const answerSeq = request.answer_seq;
  return (
    <div className="flex w-full min-w-0 flex-col gap-2">
      <RequestStatus
        request={request}
        viewerId={viewerId}
        manageWith={manageWith}
        onAnswer={open ? undefined : onAnswer}
        onShowAnswer={
          answerSeq !== null && chatSeqs.has(answerSeq) ? () => onJumpToSeq(answerSeq) : undefined
        }
      />
      {open ? (
        <AnswerField request={request} focusRequest={answer.focusRequest} onClose={onCloseAnswer} />
      ) : null}
    </div>
  );
}
