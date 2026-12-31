import { useState } from "react";
import type { OperatorRequest } from "../../api/types/requests";
import { awaitsAnswerFrom } from "./requests";

/** The answer field that is open: its request, and how many times the operator was brought back to it. */
export type OpenAnswer = { requestId: string; focusRequest: number };

/** The open answer field of a view, and the ways to open and close it. */
export type OpenAnswerControls = {
  answering: OpenAnswer | null;
  /** Opens the request's answer field, or brings the focus back to it when it is open. */
  startAnswer: (requestId: string) => void;
  closeAnswer: () => void;
};

/**
 * The answer field a view opens with, before the operator opens or closes one: that of the request
 * the view was opened at, when it waits for the viewer's answer.
 */
export function initialAnswer(
  opened: OperatorRequest | undefined,
  viewerId: string,
): OpenAnswer | null {
  return opened && awaitsAnswerFrom(opened, viewerId)
    ? { requestId: opened.id, focusRequest: 0 }
    : null;
}

/** The answer field after the operator asks for a request's: opened, or focused again when it is open. */
export function answerStarted(open: OpenAnswer | null, requestId: string): OpenAnswer {
  return {
    requestId,
    focusRequest: open?.requestId === requestId ? open.focusRequest + 1 : 0,
  };
}

/**
 * Which answer field is open in a view: one at a time. A view opened at a request that waits for
 * the viewer starts with that request's field open.
 */
export function useOpenAnswer(
  opened: OperatorRequest | undefined,
  viewerId: string,
): OpenAnswerControls {
  // Undefined until the operator opens or closes a field: the view's own opening then stands.
  const [chosen, setChosen] = useState<OpenAnswer | null | undefined>(undefined);
  const answering = chosen === undefined ? initialAnswer(opened, viewerId) : chosen;
  return {
    answering,
    startAnswer: (requestId) => setChosen(answerStarted(answering, requestId)),
    closeAnswer: () => setChosen(null),
  };
}
