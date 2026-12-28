import { useEffect, useRef } from "react";

/**
 * The requests of a coach's latest turn: the seq of the first, how many are still to be decided,
 * and whether the coach can continue: one is decided and none is open or sending.
 */
export type CoachTurn = { key: number | null; open: number; ready: boolean };

/** The turn as last loaded, and whether the coach was carried on from it. */
type SeenTurn = { key: number | null; open: number; sent: boolean };

/**
 * Carries the coach on once the turn's last open request is decided while this page watches. A turn
 * already settled when its inputs are first `loaded` waits for **Continue** instead; what a turn
 * reads while they are not is left out of account. Inputs are loaded once each was read since the
 * page opened, and none is being read again.
 */
export function useCarryOnWhenSettled(
  { key, open, ready }: CoachTurn,
  idle: boolean,
  carryOn: () => void,
  loaded: boolean,
) {
  const seen = useRef<SeenTurn>({ key: null, open: 0, sent: false });
  useEffect(() => {
    if (!loaded) return;
    const previous = seen.current.key === key ? seen.current : { key, open, sent: false };
    const settledNow = previous.open > 0 && open === 0;
    const send = settledNow && !previous.sent && ready && idle;
    if (send) carryOn();
    seen.current = {
      key,
      open: send || !settledNow ? open : previous.open,
      sent: previous.sent || send,
    };
  });
}
