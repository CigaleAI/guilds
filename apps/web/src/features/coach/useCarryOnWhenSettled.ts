import { useEffect, useRef } from "react";

/**
 * The requests of a coach's latest turn: the seq of the first, how many wait on the operator, and
 * the reply that answers them all, null until every one is decided.
 */
export type CoachTurn = { key: number | null; open: number; reply: string | null };

/**
 * Sends the reply once the turn's last open request is decided while this page watches. A turn
 * that was already settled when the page opened waits for **Continue** instead.
 */
export function useCarryOnWhenSettled(
  { key, open, reply }: CoachTurn,
  ready: boolean,
  carryOn: () => void,
) {
  const seen = useRef<{ key: number | null; open: number; sent: boolean }>({
    key,
    open,
    sent: false,
  });
  useEffect(() => {
    const previous = seen.current;
    const sameTurn = previous.key === key;
    const settledNow = sameTurn && previous.open > 0 && open === 0;
    const send = settledNow && !previous.sent && reply !== null && ready;
    if (send) carryOn();
    seen.current = {
      key,
      open: send || !settledNow ? open : previous.open,
      sent: (sameTurn && previous.sent) || send,
    };
  });
}
