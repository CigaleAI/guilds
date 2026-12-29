import { ApiError } from "../../../api/client";
import type { AgentInstance } from "../../../api/types/agents";
import { instanceOptions, readyInstanceOptions, type InstanceOption } from "./instances";

/** The close code the server ends a removed instance's terminal and browser sockets with. */
export const INSTANCE_REMOVED_CLOSE_CODE = 4404;

/**
 * A CLI or Browser tab's view of the one instance it is bound to. Only an operator's pick binds it
 * to another instance; a removed one stays removed until then.
 */
export type ViewSession =
  | { kind: "idle"; instanceId: string }
  | { kind: "starting"; instanceId: string }
  | { kind: "connecting"; instanceId: string; nonce: number }
  | { kind: "live"; instanceId: string; nonce: number }
  | { kind: "disconnected"; instanceId: string; nonce: number; reason: string | null }
  | { kind: "failed"; instanceId: string; detail: string }
  | { kind: "removed"; instanceId: string };

/**
 * What happens to a view: `start` (re)starts it on its own instance; `started`, `opened` and
 * `closed` report its start request and its socket, which `nonce` names; `listed` brings the
 * agent's instance ids as last fetched; `picked` is the operator's choice of instance.
 */
export type ViewSessionEvent =
  | { type: "start" }
  | { type: "started"; nonce: number }
  | { type: "startFailed"; status: number | null; detail: string }
  | { type: "opened"; nonce: number }
  | { type: "closed"; nonce: number; code: number | null; reason: string }
  | { type: "listed"; instanceIds: readonly string[] }
  | { type: "picked"; instanceId: string };

/** The view after `event`; the same object when the event changes nothing. */
export function viewSessionReducer(session: ViewSession, event: ViewSessionEvent): ViewSession {
  const { instanceId } = session;
  switch (event.type) {
    case "start":
      return session.kind === "removed" || session.kind === "starting"
        ? session
        : { kind: "starting", instanceId };
    case "started":
      return session.kind === "starting"
        ? { kind: "connecting", instanceId, nonce: event.nonce }
        : session;
    case "startFailed":
      if (session.kind !== "starting") return session;
      return event.status === 404
        ? { kind: "removed", instanceId }
        : { kind: "failed", instanceId, detail: event.detail };
    case "opened":
      return session.kind === "connecting" && session.nonce === event.nonce
        ? { kind: "live", instanceId, nonce: event.nonce }
        : session;
    case "closed":
      return closedSession(session, event);
    case "listed":
      return session.kind === "removed" || event.instanceIds.includes(instanceId)
        ? session
        : { kind: "removed", instanceId };
    case "picked":
      return session.kind === "idle"
        ? { kind: "idle", instanceId: event.instanceId }
        : { kind: "starting", instanceId: event.instanceId };
  }
}

/** A view's socket closing, or failing with no code. */
type ViewSocketClosed = Extract<ViewSessionEvent, { type: "closed" }>;

/**
 * The view after its socket closed or failed: removed on the server's removal code, else
 * disconnected. A close of an earlier socket changes nothing.
 */
function closedSession(session: ViewSession, event: ViewSocketClosed): ViewSession {
  const { instanceId } = session;
  if (!("nonce" in session) || session.nonce !== event.nonce) return session;
  if (event.code === INSTANCE_REMOVED_CLOSE_CODE) return { kind: "removed", instanceId };
  if (session.kind === "disconnected") return session;
  return { kind: "disconnected", instanceId, nonce: event.nonce, reason: event.reason || null };
}

/** An instance as listed: its id and state. */
type ListedInstance = { id: string; state: string };

/**
 * The `listed` event for the agent's instances as fetched. An instance being removed counts as
 * gone: its view's socket closes before its row does, and a browser view's close carries no code.
 */
export function listedEvent(instances: readonly ListedInstance[]): ViewSessionEvent {
  return {
    type: "listed",
    instanceIds: instances
      .filter((instance) => instance.state !== "removing")
      .map((instance) => instance.id),
  };
}

/**
 * The instances a tab has seen removed, with its own once the view is removed: `seen` itself when
 * that adds nothing.
 */
export function removedInstanceIds(
  seen: ReadonlySet<string>,
  session: ViewSession,
): ReadonlySet<string> {
  if (session.kind !== "removed" || seen.has(session.instanceId)) return seen;
  return new Set([...seen, session.instanceId]);
}

/** What a tab offers to pick: the header's picker, and the removed view's choices. */
export type ViewInstanceOptions = {
  /** The picker's options: empty while fewer than two instances are offered. */
  options: InstanceOption[];
  /** Every ready instance offered, to pick from once the view's instance is removed. */
  ready: InstanceOption[];
};

/**
 * The instances a tab offers, from the agent's instances as listed less those it saw removed: a
 * listing fetched before a removal still holds the removed instance, which is never offered again.
 */
export function viewInstanceOptions(
  listed: readonly Pick<AgentInstance, "id" | "ordinal" | "state" | "running" | "generating">[],
  removedIds: ReadonlySet<string>,
): ViewInstanceOptions {
  const offered = listed.filter((instance) => !removedIds.has(instance.id));
  return { options: instanceOptions(offered), ready: readyInstanceOptions(offered) };
}

/** The event a failed start request is: its status when the server answered, and why. */
export function startFailure(error: Error, fallback: string): ViewSessionEvent {
  return {
    type: "startFailed",
    status: error instanceof ApiError ? error.status : null,
    detail: error.message || fallback,
  };
}

/** How the header's badge shows a view. */
export type ViewSessionBadge = {
  status: "ok" | "running" | "warning" | "failed" | "idle";
  label: string;
};

const VIEW_SESSION_BADGES: Readonly<Record<ViewSession["kind"], ViewSessionBadge>> = Object.freeze({
  idle: { status: "idle", label: "Idle" },
  starting: { status: "running", label: "Starting" },
  connecting: { status: "running", label: "Connecting" },
  live: { status: "ok", label: "Live" },
  disconnected: { status: "warning", label: "Disconnected" },
  failed: { status: "failed", label: "Failed" },
  removed: { status: "failed", label: "Instance removed" },
});

/** The badge of a view: Live only while its socket is open. */
export function viewSessionBadge(session: ViewSession): ViewSessionBadge {
  return VIEW_SESSION_BADGES[session.kind];
}
