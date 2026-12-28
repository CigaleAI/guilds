import { useMemo } from "react";
import { useAnswerBuilderLogin, useDecideBuilderNotionWrite } from "../../api/queries/builder";
import type { BuilderMessageInput } from "../../api/types/builder";
import type { StudioMessage } from "../../api/types/studio";
import { toast } from "@guildsrun/ui";
import { useCarryOnWhenSettled } from "../coach/useCarryOnWhenSettled";
import { builderTurn } from "./turnDecisions";

/** The logins and Notion writes the coach waits on, and how the operator decides them. */
export type BuilderTurn = {
  /** Whether every one is decided and the coach can be told. */
  ready: boolean;
  deciding: boolean;
  /** Grants a login the coach asked to read through, or declines it. */
  answerLogin: (seq: number, accept: boolean) => void;
  /** Allows a Notion write once, or declines it. */
  answerWrite: (seq: number, accept: boolean) => void;
  /** Tells the coach every answer. */
  carryOn: () => void;
};

const undecided = (error: Error) =>
  toast({ kind: "error", title: "Couldn't record the decision", description: error.message });

/** Decides the turn's logins and Notion writes, and carries the coach on once the last is decided. */
export function useBuilderTurn(
  sessionId: string,
  messages: readonly StudioMessage[],
  idle: boolean,
  send: (message: BuilderMessageInput) => Promise<unknown>,
): BuilderTurn {
  const login = useAnswerBuilderLogin(sessionId);
  const write = useDecideBuilderNotionWrite(sessionId);
  const turn = useMemo(() => builderTurn(messages), [messages]);
  const carryOn = () => {
    if (turn.reply !== null) void send({ content: turn.reply, continuation: true });
  };
  useCarryOnWhenSettled(turn, idle, carryOn);
  return {
    ready: turn.reply !== null && idle,
    deciding: login.isPending || write.isPending,
    answerLogin: (seq, accept) =>
      login.mutate({ seq, decision: accept ? "grant" : "decline" }, { onError: undecided }),
    answerWrite: (seq, accept) =>
      write.mutate({ seq, decision: accept ? "allow_once" : "decline" }, { onError: undecided }),
    carryOn,
  };
}
