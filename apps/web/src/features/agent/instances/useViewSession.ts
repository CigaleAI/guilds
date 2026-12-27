import { useEffect, useReducer, useState, type Dispatch } from "react";
import { useAgentInstances } from "../../../api/queries/agents";
import {
  listedEvent,
  removedInstanceIds,
  viewInstanceOptions,
  viewSessionReducer,
  type ViewInstanceOptions,
  type ViewSession,
  type ViewSessionEvent,
} from "./viewSession";

/** A CLI or Browser tab's view, bound to the agent's first instance until the operator picks another. */
export type ViewSessionState = ViewInstanceOptions & {
  session: ViewSession;
  dispatch: Dispatch<ViewSessionEvent>;
};

/**
 * The view of one tab, which starts `idle` (waiting for the operator) or `starting`. Each fetch of
 * the agent's instances checks that the view's instance is still there, and a disconnected or
 * removed view fetches them again. A removed view keeps fetching them every few seconds, so an
 * instance added since is offered. An instance the tab saw removed is never offered again.
 */
export function useViewSession(agentId: string, initial: "idle" | "starting"): ViewSessionState {
  const [session, dispatch] = useReducer(viewSessionReducer, {
    kind: initial,
    instanceId: agentId,
  });
  const instances = useAgentInstances(agentId, session.kind === "removed");
  const [seenRemoved, setSeenRemoved] = useState<ReadonlySet<string>>(() => new Set());
  const removedIds = removedInstanceIds(seenRemoved, session);
  if (removedIds !== seenRemoved) setSeenRemoved(removedIds);
  const listed = instances.data?.instances;
  const { refetch } = instances;

  useEffect(() => {
    if (listed) dispatch(listedEvent(listed));
  }, [listed]);

  const { kind } = session;
  useEffect(() => {
    if (kind === "disconnected" || kind === "removed") void refetch();
  }, [kind, refetch]);

  return { session, dispatch, ...viewInstanceOptions(listed ?? [], removedIds) };
}
