import { Link, useParams } from "@tanstack/react-router";
import { ArrowDownToLine, Check, Copy, Globe, RotateCw } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type Dispatch } from "react";
import { api } from "../../../api/client";
import { useAgent } from "../../../api/queries/agents";
import type { NovncUi, RfbConnection } from "../../../api/types/agents";
import { isNovncUi } from "../../../api/wire";
import { copyText } from "../../../app/clipboard";
import { Button, IconButton, TextField, EmptyState, StatusBadge } from "@guildsrun/ui";
import { InstancePicker } from "../instances/InstancePicker";
import { instanceViewPath } from "../instances/instances";
import { useViewSession } from "../instances/useViewSession";
import { InstanceRemoved, ViewDisconnected } from "../instances/ViewSessionPanels";
import { startFailure, viewSessionBadge, type ViewSessionEvent } from "../instances/viewSession";
/** The browser desktop is fixed at 1280 × 720 and scales to the pane. */
const desktopRatio = 16 / 9;

const XK_CONTROL_L = 0xffe3;
const XK_C = 0x0063;
const XK_V = 0x0076;
const EXTENDED_CLIPBOARD_NOTIFY = 1 << 27;

/** noVNC's UI module, which the viewer's window exposes once its embed script ran; null before. */
function novncUi(viewer: Window): NovncUi | null {
  const ui: unknown = Reflect.get(viewer, "guildsNovnc");
  return isNovncUi(ui) ? ui : null;
}

/** Hides noVNC's own controls so the desktop fills the pane. */
const embedStyle = `
  #noVNC_control_bar_anchor, #noVNC_control_bar, #noVNC_clipboard, #noVNC_status, #noVNC_hint_anchor {
    display: none !important;
  }
  html, body, #noVNC_container, #noVNC_screen {
    width: 100% !important; height: 100% !important; margin: 0 !important;
    overflow: hidden !important; background: #111018 !important; border-radius: 0 !important;
  }
`;

function viewerUrl(viewPath: string, nonce: number): string {
  const base = `/${viewPath}/browser/vnc`;
  // noVNC opens its socket at the origin root plus `path`, so the path carries no leading slash.
  const socket = encodeURIComponent(`${viewPath}/browser/vnc/websockify`);
  // The tab reconnects the view itself, to the same instance, so noVNC does not.
  return `${base}/vnc.html?autoconnect=1&resize=scale&path=${socket}&_=${nonce}`;
}

function chord(rfb: RfbConnection, keysym: number, code: string) {
  rfb.focus();
  rfb.sendKey(XK_CONTROL_L, "ControlLeft", true);
  rfb.sendKey(keysym, code, true);
  rfb.sendKey(keysym, code, false);
  rfb.sendKey(XK_CONTROL_L, "ControlLeft", false);
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type BrowserOffProps = { guildId: string; agentId: string };

/** An agent without the browser, pointed at the Settings section that turns it on. */
function BrowserOff({ guildId, agentId }: BrowserOffProps) {
  return (
    <div className="grid flex-1 place-items-center p-6">
      <EmptyState
        icon={Globe}
        title="This agent has no browser"
        description="Turn it on in Settings to give the agent a Chromium it can sign in with."
        action={
          <Button asChild size="sm">
            <Link
              to="/guilds/$guildId/agents/$agentId/settings"
              params={{ guildId, agentId }}
              search={{ section: "model" }}
            >
              Open Settings
            </Link>
          </Button>
        }
      />
    </div>
  );
}

type BrowserFailedProps = { detail: string; onRetry: () => void };

/** Why the browser could not start, with another try. */
function BrowserFailed({ detail, onRetry }: BrowserFailedProps) {
  return (
    <div className="grid flex-1 place-items-center">
      <div className="flex max-w-160 flex-col items-center gap-3 text-center">
        <h3 className="text-lg font-semibold">Browser unavailable</h3>
        <pre className="max-h-60 w-full overflow-auto rounded-md bg-surface p-3 text-left font-mono text-xs whitespace-pre-wrap">
          {detail}
        </pre>
        <Button size="sm" onClick={onRetry}>
          Try again
        </Button>
      </div>
    </div>
  );
}

/**
 * The agent's Chromium, live: starting its instance can take up to a minute. Keyboard and mouse go
 * straight to the desktop; the clipboard strip moves text in and out.
 */
export function AgentBrowser() {
  const { guildId, agentId } = useParams({ from: "/guilds/$guildId/agents/$agentId" });
  const agent = useAgent(agentId);
  const enabled = agent.data?.config.browser ?? false;
  const { session, dispatch, options, ready } = useViewSession(agentId, "starting");
  const viewPath = instanceViewPath(agentId, session.instanceId);

  useEffect(() => {
    if (!enabled || session.kind !== "starting") return;
    let current = true;
    api(`/${instanceViewPath(agentId, session.instanceId)}/browser`).then(
      () => current && dispatch({ type: "started", nonce: Date.now() }),
      (error: Error) => current && dispatch(startFailure(error, "Could not start the browser.")),
    );
    return () => {
      current = false;
    };
  }, [session, agentId, enabled, dispatch]);

  const restart = () => dispatch({ type: "start" });
  const onPick = (instanceId: string) => dispatch({ type: "picked", instanceId });

  if (agent.data && !enabled) return <BrowserOff guildId={guildId} agentId={agentId} />;
  const badge = viewSessionBadge(session);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 px-7 py-5">
      <div className="flex flex-wrap items-center gap-3">
        <span className="text-sm text-fg-2">
          Chromium in the instance's own container. Its signed-in profile stays in{" "}
          {`/home/${session.instanceId}/.browser`}.
        </span>
        <span className="flex-1" />
        <InstancePicker instanceId={session.instanceId} options={options} onPick={onPick} />
        <StatusBadge status={badge.status}>{badge.label}</StatusBadge>
        <IconButton
          icon={RotateCw}
          label="Restart the browser view"
          variant="surface"
          disabled={session.kind === "removed"}
          onClick={restart}
        />
      </div>
      {session.kind === "connecting" || session.kind === "live" ? (
        <Viewer
          key={session.nonce}
          viewPath={viewPath}
          name={agent.data?.name ?? "Agent"}
          nonce={session.nonce}
          dispatch={dispatch}
        />
      ) : session.kind === "disconnected" ? (
        <ViewDisconnected what="browser view" reason={session.reason} onReconnect={restart} />
      ) : session.kind === "removed" ? (
        <InstanceRemoved what="browser" ready={ready} onPick={onPick} />
      ) : session.kind === "failed" ? (
        <BrowserFailed detail={session.detail} onRetry={restart} />
      ) : (
        <div className="grid flex-1 place-items-center">
          <div role="status" className="flex flex-col items-center gap-2 text-sm text-muted">
            <StatusBadge status="running">Starting the browser</StatusBadge>
            It can take up to a minute when the instance is stopped.
          </div>
        </div>
      )}
    </div>
  );
}

type ViewerProps = {
  viewPath: string;
  name: string;
  nonce: number;
  /** Takes the opening and the close of the viewer's connection, as the session `nonce` names. */
  dispatch: Dispatch<ViewSessionEvent>;
};

function Viewer({ viewPath, name, nonce, dispatch }: ViewerProps) {
  const area = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const rfb = useRef<RfbConnection | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [clip, setClip] = useState("");
  const [flash, setFlash] = useState<"send" | "copy" | null>(null);
  const [ready, setReady] = useState(false);

  useLayoutEffect(() => {
    const el = area.current;
    if (!el) return;
    const fit = () => {
      const width = Math.min(el.clientWidth, el.clientHeight * desktopRatio);
      setSize({ width, height: width / desktopRatio });
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const flashed = (which: "send" | "copy") => {
    setFlash(which);
    setTimeout(() => setFlash(null), 1500);
  };

  /**
   * Hides noVNC's controls, exposes its RFB connection for the clipboard, and reports the
   * connection's opening and close. noVNC drops the RFB connection as it disconnects, so one that
   * does not show within the wait is reported closed.
   */
  const onLoad = () => {
    const doc = frame.current?.contentDocument;
    const win = frame.current?.contentWindow;
    if (!doc || !win) return;
    if (!doc.getElementById("guilds-novnc-embed")) {
      const style = doc.createElement("style");
      style.id = "guilds-novnc-embed";
      style.textContent = embedStyle;
      doc.head.appendChild(style);
      const script = doc.createElement("script");
      script.type = "module";
      script.textContent = 'import UI from "./app/ui.js"; window.guildsNovnc = UI;';
      doc.head.appendChild(script);
    }
    const started = Date.now();
    const closed = () => dispatch({ type: "closed", nonce, code: null, reason: "" });
    const poll = () => {
      const ui = novncUi(win);
      const found = ui?.rfb;
      if (found) {
        rfb.current = found;
        found.addEventListener("clipboard", (event) => setClip(event.detail.text ?? ""));
        found.addEventListener("connect", () => dispatch({ type: "opened", nonce }));
        found.addEventListener("disconnect", closed);
        if (ui.connected) dispatch({ type: "opened", nonce });
        setReady(true);
        win.dispatchEvent(new Event("resize"));
      } else if (Date.now() - started < 15000) {
        setTimeout(poll, 200);
      } else {
        closed();
      }
    };
    poll();
  };

  const clipRef = useRef(clip);
  useEffect(() => {
    clipRef.current = clip;
  }, [clip]);

  /** Puts the host clipboard, or the field's text, into the browser and pastes it there. */
  const send = async () => {
    const connection = rfb.current;
    if (!connection) return;
    const text = (await navigator.clipboard.readText().catch(() => "")) || clipRef.current;
    if (!text) return;
    setClip(text);
    // TigerVNC advertises the extended clipboard but rarely asks for its payload; send it plainly.
    if (connection._clipboardServerCapabilitiesActions) {
      connection._clipboardServerCapabilitiesActions[EXTENDED_CLIPBOARD_NOTIFY] = false;
    }
    connection.clipboardPasteFrom(text);
    await wait(120);
    chord(connection, XK_V, "KeyV");
    flashed("send");
  };

  /** Copies the browser's selection, which arrives as a clipboard event, to the host clipboard. */
  const copy = async () => {
    const connection = rfb.current;
    if (!connection) return;
    chord(connection, XK_C, "KeyC");
    await wait(400);
    const text = clipRef.current;
    if (!text) return;
    // Unavailable leaves the text in the clipboard field for the operator to copy.
    if ((await copyText(text)) === "copied") flashed("copy");
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <div className="flex items-center gap-2">
        <TextField
          tone="surface"
          aria-label="Clipboard"
          className="min-w-0 flex-1"
          placeholder={
            ready ? "Clipboard: paste here, then send to the browser" : "Browser not ready"
          }
          value={clip}
          onChange={(event) => setClip(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") void send();
          }}
        />
        <IconButton
          icon={flash === "send" ? Check : ArrowDownToLine}
          label="Paste into the browser"
          variant="surface"
          disabled={!ready}
          onClick={() => void send()}
        />
        <IconButton
          icon={flash === "copy" ? Check : Copy}
          label="Copy the browser's selection"
          variant="surface"
          disabled={!ready}
          onClick={() => void copy()}
        />
      </div>
      <div ref={area} className="grid min-h-0 flex-1 place-items-center">
        <iframe
          ref={frame}
          title={`${name} browser`}
          src={viewerUrl(viewPath, nonce)}
          onLoad={onLoad}
          style={{ width: size.width, height: size.height }}
          className="rounded-lg bg-panel"
        />
      </div>
    </div>
  );
}
