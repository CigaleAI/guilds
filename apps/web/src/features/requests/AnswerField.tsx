import { useEffect, useRef, useState } from "react";
import { ApiError } from "../../api/client";
import { useAnswerRequest } from "../../api/queries/requests";
import type { RequestKey } from "../../api/types/requests";
import { Button, TextAreaField } from "@guildsrun/ui";
import { useAnswerDraft } from "./answerDrafts";

type AnswerFieldProps = {
  request: RequestKey;
  /** Changes each time the operator is brought to the field, which takes the focus again. */
  focusRequest?: number;
  /** Closes the field: the operator cancelled, or the server confirmed the answer. */
  onClose: () => void;
};

/** Why an answer was not recorded, as the field says it under the text it keeps. */
export function answerFailure(error: Error): string {
  if (error instanceof ApiError && error.status === 409) {
    return "This request was settled before your answer arrived. Your text is kept.";
  }
  return `Couldn't send the answer: ${error.message}`;
}

/**
 * The field an operator answers a request in, in the chat and in the Inbox. The answer is posted
 * in the guild's chat, so the field says who reads it. The draft is kept by request until the
 * server confirms the answer.
 */
export function AnswerField({ request, focusRequest = 0, onClose }: AnswerFieldProps) {
  const [draft, setDraft] = useAnswerDraft(request.id);
  const [failure, setFailure] = useState<string | null>(null);
  const answer = useAnswerRequest();
  const area = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    area.current?.focus();
  }, [focusRequest]);

  const blank = !draft.trim();
  const send = () => {
    if (blank || answer.isPending) return;
    setFailure(null);
    answer.mutate(
      { request, content: draft },
      {
        onSuccess: () => {
          setDraft("");
          onClose();
        },
        onError: (error) => setFailure(answerFailure(error)),
      },
    );
  };

  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        send();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          onClose();
        } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
          event.preventDefault();
          send();
        }
      }}
    >
      <TextAreaField
        ref={area}
        aria-label="Your answer"
        font="sans"
        tone="paper"
        grow
        rows={2}
        value={draft}
        disabled={answer.isPending}
        placeholder="Write your answer"
        hint="Visible to the guild"
        {...(failure ? { error: failure } : {})}
        onChange={(event) => setDraft(event.currentTarget.value)}
      />
      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button variant="ghost" size="sm" disabled={answer.isPending} onClick={onClose}>
          Cancel
        </Button>
        <Button type="submit" variant="accent" size="sm" disabled={blank || answer.isPending}>
          {answer.isPending ? "Sending…" : failure ? "Retry" : "Send answer"}
        </Button>
      </div>
    </form>
  );
}
