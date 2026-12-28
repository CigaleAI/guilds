import { useMemo, useState } from "react";
import { useCancelBuilder, usePostBuilderMessage } from "../../api/queries/builder";
import type { LiveTurn } from "../../api/liveTurn";
import type { CoachContinuation, StudioMessage } from "../../api/types/studio";
import type { BuilderMessageInput, BuilderSession, BuilderWidget } from "../../api/types/builder";
import { Button, Composer, Banner, toast, type SendOutcome } from "@guildsrun/ui";
import type { FlowSegment } from "../agent/runs/runFlowModel";
import { CoachLog, type CoachRow } from "../coach/CoachLog";
import { answered } from "../coach/coachRows";
import { loginAnswer } from "../coach/decisions";
import { AccessCard, ConnectCard, NotionWriteCard, QuestionCard } from "./BuilderWidgets";
import { useBuilderTurn } from "./useBuilderTurn";
import { pendingQuestions, widgetOf } from "./widgets";

const coach = { name: "coach", tone: "signal" as const };

/** True while a request in the conversation still waits for the operator. */
export function openRequest(messages: readonly StudioMessage[]): boolean {
  return messages.some((message) => {
    const widget = widgetOf(message);
    return widget !== null && widget.await_operator && !answered(messages, message.seq);
  });
}

const noMessages: readonly StudioMessage[] = [];

type BuilderChatProps = {
  session: BuilderSession;
  messages: StudioMessage[] | undefined;
  /** Whether the messages were read since the page opened, and are not being read again. */
  loaded: boolean;
  live: LiveTurn | null;
};

/**
 * The Builder coach: the operator describes the guild, the coach designs it into the draft, asks
 * questions and for logins on the way, and the operator answers before it carries on.
 */
export function BuilderChat({ session, messages, loaded, live }: BuilderChatProps) {
  const post = usePostBuilderMessage(session.id);
  const cancel = useCancelBuilder(session.id);
  const [answeredHere, setAnsweredHere] = useState<ReadonlySet<string>>(() => new Set());
  const generating = session.generation_state !== "idle" || post.isPending;
  const active = session.status === "active";
  const idle = active && !generating && !post.isPending;
  const pending = useMemo(
    () => pendingQuestions(session.recipe.body, answeredHere),
    [session.recipe.body, answeredHere],
  );
  const blocked = openRequest(messages ?? []) || pending !== null;

  const refused = (error: Error) =>
    toast({ kind: "error", title: "Couldn't message the coach", description: error.message });
  /**
   * A message, a card's reply or a continuation: the coach has it once the post succeeds; a refused
   * post shows its error.
   */
  const deliver = (message: BuilderMessageInput | CoachContinuation): Promise<SendOutcome> =>
    post.mutateAsync(message).then(
      (): SendOutcome => "delivered",
      (error: Error): SendOutcome => {
        refused(error);
        return "failed";
      },
    );

  const send = (content: string) => deliver({ content });

  const turn = useBuilderTurn(
    session.id,
    { messages: messages ?? noMessages, loaded },
    idle,
    deliver,
  );

  const widgetOfCall = (result: CoachRow, widget: BuilderWidget, rows: readonly CoachRow[]) => {
    const seq = result.seq;
    const key = `${widget.widget}-${seq}`;
    const done = answered(rows, seq);
    const reply = { answered: done, live: idle, onReply: send };
    const decide = { actionable: !done, disabled: !idle || turn.deciding };
    switch (widget.widget) {
      case "connect":
        return <ConnectCard key={key} {...reply} widget={widget} />;
      case "question":
        return <QuestionCard key={key} {...reply} widget={widget} />;
      case "builder_connection_access":
        return (
          <AccessCard
            key={key}
            {...decide}
            widget={widget}
            login={loginAnswer(result.metadata)}
            onAnswer={(accept) => turn.answerLogin(seq, accept)}
          />
        );
      case "notion_write_proposal":
        return (
          <NotionWriteCard
            key={key}
            {...decide}
            proposal={widget}
            onAnswer={(accept) => turn.answerWrite(seq, accept)}
          />
        );
    }
  };

  const widgetsAfter = (segment: FlowSegment<CoachRow>, rows: readonly CoachRow[]) =>
    segment.steps.flatMap((step) =>
      step.calls.flatMap((call) => {
        const widget = widgetOf(call.result);
        if (!widget || !call.result) return [];
        return [widgetOfCall(call.result, widget, rows)];
      }),
    );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <CoachLog
        messages={messages}
        live={live}
        generating={generating}
        coach={coach}
        empty="Describe the guild you want: what it should do, for whom, with which services. The coach drafts the recipe and asks what it needs."
        widgetsAfter={widgetsAfter}
      />
      <div className="flex flex-col gap-2 px-5 pb-5">
        {session.status === "blocked" ? (
          <Banner tone="info" title="This session reached the coach's input limit">
            It stays readable, and its draft stays in Recipes. Start a new session to keep
            designing.
          </Banner>
        ) : null}
        {pending ? (
          <div className="max-h-72 overflow-y-auto rounded-xl">
            <QuestionCard
              key={pending.questions.map((question) => question.id).join("|")}
              widget={pending}
              kicker="Open questions in the design"
              answered={false}
              live={idle}
              onReply={(message) =>
                send(message).then((outcome) => {
                  if (outcome === "delivered") {
                    setAnsweredHere(
                      (current) =>
                        new Set([...current, ...pending.questions.map((question) => question.id)]),
                    );
                  }
                  return outcome;
                })
              }
            />
          </div>
        ) : null}
        {turn.ready ? (
          <Button size="sm" className="self-start" onClick={turn.carryOn}>
            Continue
          </Button>
        ) : null}
        <Composer
          label="Message the coach"
          placeholder={
            blocked
              ? "Answer the request above to continue…"
              : "Describe what this guild should do…"
          }
          disabled={!active || blocked}
          generating={generating || post.isPending}
          onCancel={() => cancel.mutate()}
          onSend={send}
        />
      </div>
    </div>
  );
}
