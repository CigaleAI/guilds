import { useParams } from "@tanstack/react-router";
import { RotateCw, SquareTerminal } from "lucide-react";
import { useEffect, type Dispatch } from "react";
import { api } from "../../../api/client";
import { useAgent } from "../../../api/queries/agents";
import { isWebSocketClass } from "../../../api/wire";
import { Button, IconButton, EmptyState, StatusBadge } from "@guildsrun/ui";
import { InstancePicker } from "../instances/InstancePicker";
import { instanceViewPath } from "../instances/instances";
import { useViewSession } from "../instances/useViewSession";
import { InstanceRemoved, ViewDisconnected } from "../instances/ViewSessionPanels";
import { startFailure, viewSessionBadge, type ViewSessionEvent } from "../instances/viewSession";

function terminalUrl(viewPath: string, nonce: number): string {
  // ttyd opens its socket and its token request next to the page, so the path ends in a slash.
  // The tab reconnects the terminal itself, to the same instance, so ttyd does not.
  return `/${viewPath}/cli/tty/?disableReconnect=true&_=${nonce}`;
}

/**
 * Reports each WebSocket the page in `view` opens from now on, its opening and its close or error,
 * to `dispatch` as the socket of the session `nonce` names.
 */
function watchSockets(view: Window, nonce: number, dispatch: Dispatch<ViewSessionEvent>): void {
  const Native: unknown = Reflect.get(view, "WebSocket");
  if (!isWebSocketClass(Native)) return;
  class Watched extends Native {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols);
      this.addEventListener("open", () => dispatch({ type: "opened", nonce }));
      this.addEventListener("error", () =>
        dispatch({ type: "closed", nonce, code: null, reason: "" }),
      );
      this.addEventListener("close", (event) =>
        dispatch({ type: "closed", nonce, code: event.code, reason: event.reason }),
      );
    }
  }
  Reflect.set(view, "WebSocket", Watched);
}

/**
 * A bash session in the agent's home, on the machine it shares with other agents. Nothing starts
 * until the operator asks: opening the terminal wakes the machine, which then stays up for five
 * minutes after the last input. The shell has the agent's home and port block, and no secrets.
 */
export function AgentCli() {
  const { agentId } = useParams({ from: "/guilds/$guildId/agents/$agentId" });
  const agent = useAgent(agentId);
  const { session, dispatch, options, ready } = useViewSession(agentId, "idle");
  const viewPath = instanceViewPath(agentId, session.instanceId);
  const home = `/home/${session.instanceId}`;
  // Another instance's terminal is another shell: an unstarted tab waits to be started on it.
  const onPick = (instanceId: string) => dispatch({ type: "picked", instanceId });
  const start = () => dispatch({ type: "start" });

  useEffect(() => {
    if (session.kind !== "starting") return;
    let current = true;
    api(`/${instanceViewPath(agentId, session.instanceId)}/cli`, { method: "POST" }).then(
      () => current && dispatch({ type: "started", nonce: Date.now() }),
      (error: Error) => current && dispatch(startFailure(error, "Could not start the terminal.")),
    );
    return () => {
      current = false;
    };
  }, [session, agentId, dispatch]);

  if (session.kind === "idle") {
    return (
      <div className="grid flex-1 place-items-center p-6">
        <EmptyState
          icon={SquareTerminal}
          title="Open a terminal on this agent's machine"
          description={`Starting it wakes the machine, which stays up for five minutes after the last input. The machine is shared with the other agents on it. The shell runs in ${home} with the agent's port block; no secret values reach it.`}
          action={
            <div className="flex flex-wrap items-center justify-center gap-2">
              <InstancePicker instanceId={session.instanceId} options={options} onPick={onPick} />
              <Button size="sm" onClick={start}>
                Start the terminal
              </Button>
            </div>
          }
        />
      </div>
    );
  }

  const badge = viewSessionBadge(session);
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 px-7 py-5">
      <div className="flex flex-wrap items-center gap-3">
        <span className="text-sm text-fg-2">
          Bash in {home}, on the machine the agent shares with the other agents there. It
          stays up for five minutes after the last input; once it stops, the terminal waits until you
          restart it. No secret values reach it.
        </span>
        <span className="flex-1" />
        <InstancePicker instanceId={session.instanceId} options={options} onPick={onPick} />
        <StatusBadge status={badge.status}>{badge.label}</StatusBadge>
        <IconButton
          icon={RotateCw}
          label="Restart the terminal"
          variant="surface"
          disabled={session.kind === "removed"}
          onClick={start}
        />
      </div>
      {session.kind === "connecting" || session.kind === "live" ? (
        <iframe
          key={session.nonce}
          title={`${agent.data?.name ?? "Agent"} terminal`}
          src={terminalUrl(viewPath, session.nonce)}
          // ttyd opens its socket once its token request answers, after the page's load.
          onLoad={(event) => {
            const view = event.currentTarget.contentWindow;
            if (view) watchSockets(view, session.nonce, dispatch);
          }}
          className="min-h-0 w-full flex-1 rounded-lg bg-panel"
        />
      ) : session.kind === "disconnected" ? (
        <ViewDisconnected what="terminal" reason={session.reason} onReconnect={start} />
      ) : session.kind === "removed" ? (
        <InstanceRemoved what="terminal" ready={ready} onPick={onPick} />
      ) : session.kind === "failed" ? (
        <div className="grid flex-1 place-items-center">
          <div className="flex max-w-160 flex-col items-center gap-3 text-center">
            <h3 className="text-lg font-semibold">Terminal unavailable</h3>
            <pre className="max-h-60 w-full overflow-auto rounded-md bg-surface p-3 text-left font-mono text-xs whitespace-pre-wrap">
              {session.detail}
            </pre>
            <Button size="sm" onClick={start}>
              Try again
            </Button>
          </div>
        </div>
      ) : (
        <div className="grid flex-1 place-items-center">
          <div role="status" className="flex flex-col items-center gap-2 text-sm text-muted">
            <StatusBadge status="running">Starting the terminal</StatusBadge>
            It can take up to a minute when the machine is asleep.
          </div>
        </div>
      )}
    </div>
  );
}
