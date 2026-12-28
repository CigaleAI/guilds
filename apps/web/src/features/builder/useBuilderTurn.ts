import { useMemo } from "react";
import { useAnswerBuilderLogin, useDecideBuilderNotionWrite } from "../../api/queries/builder";
import type { CoachContinuation, StudioMessage } from "../../api/types/studio";
import { toast } from "@guildsrun/ui";
import { useCarryOnWhenSettled } from "../coach/useCarryOnWhenSettled";
import { builderTurn } from "./turnDecisions";

/** The logins and Notion writes the coach waits on, and how the operator decides them. */
export type BuilderTurn = {
  /** Whether every one is decided and the coach can be carried on now. */
  ready: boolean;
  deciding: boolean;
  /** Grants a login the coach asked to read through, or declines it. */
  answerLogin: (seq: number, accept: boolean) => void;
  /** Allows a Notion write once, or declines it. */
  answerWrite: (seq: number, accept: boolean) => void;
  /** Carries the coach on; the server tells it every answer. */
  carryOn: () => void;
};

const undecided = (error: Error) =>
  toast({ kind: "error", title: "Couldn't record the decision", description: error.message });

/** The messages the turn is read from, and whether they were read since the page opened and are not being read again. */
type Conversation = { messages: readonly StudioMessage[]; loaded: boolean };

/** Decides the turn's logins and Notion writes, and carries the coach on once the last is decided. */
export function useBuilderTurn(
  sessionId: string,
  { messages, loaded }: Conversation,
  idle: boolean,
  send: (message: CoachContinuation) => Promise<unknown>,
): BuilderTurn {
  const login = useAnswerBuilderLogin(sessionId);
  const write = useDecideBuilderNotionWrite(sessionId);
  const turn = useMemo(() => builderTurn(messages), [messages]);
  const carryOn = () => {
    if (turn.ready) void send({ continuation: true });
  };
  useCarryOnWhenSettled(turn, idle, carryOn, loaded);
  return {
    ready: turn.ready && idle,
    deciding: login.isPending || write.isPending,
    answerLogin: (seq, accept) =>
      login.mutate({ seq, decision: accept ? "grant" : "decline" }, { onError: undecided }),
    answerWrite: (seq, accept) =>
      write.mutate({ seq, decision: accept ? "allow_once" : "decline" }, { onError: undecided }),
    carryOn,
  };
}
