import { useEffect, useReducer, type Dispatch } from "react";
import { useAgentInstances } from "../../../api/queries/agents";
import { instanceOptions, readyInstanceOptions, type InstanceOption } from "./instances";
import { viewSessionReducer, type ViewSession, type ViewSessionEvent } from "./viewSession";

/** A CLI or Browser tab's view, bound to the agent's first instance until the operator picks another. */
export type ViewSessionState = {
  session: ViewSession;
  dispatch: Dispatch<ViewSessionEvent>;
  /** The picker's options: empty while fewer than two instances are ready. */
  options: InstanceOption[];
  /** Every ready instance, to pick from once the view's instance is removed. */
  ready: InstanceOption[];
};

/**
 * The view of one tab, which starts `idle` (waiting for the operator) or `starting`. Each fetch of
 * the agent's instances checks that the view's instance is still there, and a disconnected view
 * fetches them again.
 */
export function useViewSession(agentId: string, initial: "idle" | "starting"): ViewSessionState {
  const instances = useAgentInstances(agentId);
  const [session, dispatch] = useReducer(viewSessionReducer, {
    kind: initial,
    instanceId: agentId,
  });
  const listed = instances.data?.instances;
  const { refetch } = instances;

  useEffect(() => {
    if (listed) dispatch({ type: "listed", instanceIds: listed.map((instance) => instance.id) });
  }, [listed]);

  const disconnected = session.kind === "disconnected";
  useEffect(() => {
    if (disconnected) void refetch();
  }, [disconnected, refetch]);

  return {
    session,
    dispatch,
    options: instanceOptions(listed ?? [], false),
    ready: readyInstanceOptions(listed ?? []),
  };
}
