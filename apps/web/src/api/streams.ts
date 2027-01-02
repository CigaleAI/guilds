import { hashKey, useQueryClient } from "@tanstack/react-query";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import {
  builderEventGuards,
  dispatchLiveEvent,
  guildEventGuards,
  inboxEventGuards,
  runEventGuards,
  studioEventGuards,
  type BuilderEvents,
  type GuildEvents,
  type InboxEvents,
  type LiveEventHandlers,
  type RunEvents,
  type StudioEvents,
} from "./liveEvents";
import { applyLiveDelta, type LiveTurn } from "./liveTurn";
import { agentKeys } from "./queries/agents";
import { builderKeys } from "./queries/builder";
import { chatKeys, showClearedGroupChat } from "./queries/chat";
import { guildKeys } from "./queries/guildKeys";
import { issueKeys } from "./queries/issues";
import { noteKeys } from "./queries/notes";
import { objectiveKeys, rereadObjectives } from "./queries/objectives";
import { recipeKeys } from "./queries/recipes";
import { requestKeys, showRequest } from "./queries/requests";
import { reconcileRun, restartPendingRead, runKeys } from "./queries/runs";
import { scheduleKeys } from "./queries/scheduleKeys";
import { scriptKeys } from "./queries/scripts";
import { studioKeys } from "./queries/studio";
import { tableKeys } from "./queries/tables";
import { applyToolProgress, dropToolProgress, type ToolProgress } from "./toolProgress";
import type { GroupChatState, GroupMessage, MessageNotice } from "./types/chat";
import type { IssueNotice } from "./types/issues";
import type { Run, RunMessage, RunSummary } from "./types/runs";
import type { StudioMessage, StudioSession } from "./types/studio";
import type { BuilderSession } from "./types/builder";
import { isString, parseJson, type JsonValue } from "./wire";

type StreamOptions = {
  /** Event names to listen for. */
  events: readonly string[];
  onEvent: (name: string, data: JsonValue | undefined) => void;
  /** Runs on every (re)connection. The server replays nothing, so this is where to catch up. */
  onOpen?: () => void;
  /** Delay before reconnecting after the stream drops. */
  retryMs?: number;
};

/** An SSE stream held open while the component is mounted, reconnecting after it drops. */
export function useEventStream(url: string | null, options: StreamOptions): void {
  const latest = useRef(options);
  useEffect(() => {
    latest.current = options;
  });
  const eventList = options.events.join(",");
  const retryMs = options.retryMs ?? 1000;

  useEffect(() => {
    if (!url) return;
    let source: EventSource | null = null;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let closed = false;

    const connect = () => {
      source = new EventSource(url, { withCredentials: true });
      source.onopen = () => latest.current.onOpen?.();
      for (const name of eventList.split(",")) {
        source.addEventListener(name, (event) => {
          if (!(event instanceof MessageEvent) || !isString(event.data)) return;
          latest.current.onEvent(name, parseJson(event.data));
        });
      }
      source.onerror = () => {
        source?.close();
        if (!closed) retry = setTimeout(connect, retryMs);
      };
    };
    connect();

    return () => {
      closed = true;
      clearTimeout(retry);
      source?.close();
    };
  }, [url, eventList, retryMs]);
}

const guildEvents = Object.keys(guildEventGuards);

/**
 * Keeps a guild's chat, requests, objectives, agents, open issues, files and routines current:
 * committed messages are added to the cached history, a changed request replaces the cached one, a
 * cleared chat empties it, chat state changes re-read the state and who is generating, a changed
 * objective is re-read with the guild's lists of them, a file change refreshes every file read,
 * and a routine or script change refreshes that agent's. A message linked to an objective joins
 * that objective's timeline, and a clear takes the linked messages out of every timeline.
 */
export function useGuildStream(guildId: string): void {
  const client = useQueryClient();
  const showChatState = (state: GroupChatState) => {
    client.setQueryData<GroupChatState>(chatKeys.chatState(guildId), (previous) => ({
      ...state,
      seen_through_seq: previous?.seen_through_seq ?? null,
    }));
    void client.invalidateQueries({ queryKey: agentKeys.agents(guildId) });
  };
  const refreshChatState = () => {
    void client.invalidateQueries({ queryKey: chatKeys.chatState(guildId) });
    void client.invalidateQueries({ queryKey: agentKeys.agents(guildId) });
  };
  const handlers: LiveEventHandlers<GuildEvents> = {
    "group.message.committed": (message) => {
      client.setQueryData<GroupMessage[]>(chatKeys.chatMessages(guildId), (messages) =>
        messages && !messages.some((known) => known.seq === message.seq)
          ? [...messages, message].sort((a, b) => a.seq - b.seq)
          : messages,
      );
      void client.invalidateQueries({ queryKey: chatKeys.chatState(guildId) });
      if (message.objective_id !== null) {
        const objective = { guild_id: guildId, id: message.objective_id };
        void client.invalidateQueries({ queryKey: objectiveKeys.timelines(objective) });
      }
    },
    // A cleared chat no longer holds the questions of its open requests, which stay answerable.
    "group.cleared": (state) => {
      showClearedGroupChat(client, guildId, state);
      void client.invalidateQueries({ queryKey: requestKeys.guildRequests(guildId) });
      void client.invalidateQueries({ queryKey: objectiveKeys.guildObjectives(guildId) });
    },
    "group.limit_reached": showChatState,
    "group.idle": showChatState,
    "group.delivery.started": refreshChatState,
    "group.delivery.finished": refreshChatState,
    "group.delivery.failed": refreshChatState,
    "group.request.changed": (request) => showRequest(client, request),
    "guild.issues.changed": () =>
      void client.invalidateQueries({ queryKey: issueKeys.issues(guildId) }),
    "guild.artifacts.changed": () =>
      void client.invalidateQueries({ queryKey: noteKeys.artifacts }),
    "guild.objectives.changed": (change) => rereadObjectives(client, guildId, change),
    "agent.routines.changed": (change) => {
      void client.invalidateQueries({ queryKey: scheduleKeys.agentSchedules(change.agent_id) });
      void client.invalidateQueries({ queryKey: guildKeys.guildSchedules(guildId) });
    },
    "agent.scripts.changed": (change) =>
      void client.invalidateQueries({ queryKey: scriptKeys.agentScripts(change.agent_id) }),
  };
  useEventStream(`/api/guilds/${encodeURIComponent(guildId)}/group-chat/stream`, {
    events: guildEvents,
    onOpen: () => {
      void client.invalidateQueries({ queryKey: chatKeys.chatMessages(guildId) });
      void client.invalidateQueries({ queryKey: chatKeys.chatState(guildId) });
      void client.invalidateQueries({ queryKey: requestKeys.guildRequests(guildId) });
      void client.invalidateQueries({ queryKey: objectiveKeys.guildObjectives(guildId) });
      void client.invalidateQueries({ queryKey: agentKeys.agents(guildId) });
    },
    onEvent: (name, data) => dispatchLiveEvent(guildEventGuards, handlers, name, data),
  });
}

const inboxEvents = Object.keys(inboxEventGuards);

/** What the shell does with what the inbox stream announces. */
export type InboxAnnouncements = {
  /** A message was posted in a guild the operator can see. */
  onMessage: (notice: MessageNotice) => void;
  /** An agent reported an issue in a guild the operator operates. */
  onIssue: (notice: IssueNotice) => void;
};

/**
 * Keeps the inbox current: its counts, and the request and issue counts of each guild. Bursts of
 * changes collapse into one refetch. A message posted in a guild the operator can see, and an
 * issue reported in one they operate, also reach `announcements`.
 */
export function useInboxStream(announcements: InboxAnnouncements): void {
  const client = useQueryClient();
  const pending = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(pending.current), []);
  const refetch = () => {
    clearTimeout(pending.current);
    pending.current = setTimeout(() => {
      void client.invalidateQueries({ queryKey: chatKeys.notifications });
    }, 150);
  };
  const handlers: LiveEventHandlers<InboxEvents> = {
    "notifications.changed": refetch,
    "notifications.message": (notice) => {
      refetch();
      announcements.onMessage(notice);
    },
    "notifications.issue": (notice) => {
      refetch();
      announcements.onIssue(notice);
    },
  };
  useEventStream("/api/notifications/stream", {
    events: inboxEvents,
    onOpen: refetch,
    onEvent: (name, data) => dispatchLiveEvent(inboxEventGuards, handlers, name, data),
    retryMs: 5000,
  });
}

const runEvents = Object.keys(runEventGuards);

/** What a run's stream shows before it is committed: the turn being written, and running calls' progress. */
export type RunStreamState = { live: LiveTurn | null; progress: ToolProgress };

/** Calls `onEnd` when a read of the run, such as its poll, finds that its generation has ended. */
function useGenerationEndRead(runId: string | undefined, onEnd: () => void): void {
  const client = useQueryClient();
  const reportEnd = useEffectEvent(onEnd);
  useEffect(() => {
    if (!runId) return;
    const queryKey = runKeys.run(runId);
    const queryHash = hashKey(queryKey);
    const isCachedGenerating = () => client.getQueryData<Run>(queryKey)?.generating ?? false;
    let wasGenerating = isCachedGenerating();
    return client.getQueryCache().subscribe((event) => {
      if (event.type !== "updated" || event.query.queryHash !== queryHash) return;
      const ended = wasGenerating && !isCachedGenerating();
      wasGenerating = isCachedGenerating();
      // A manual update is one the app wrote itself, such as a stream event's.
      if (ended && event.action.type === "success" && !event.action.manual) reportEnd();
    });
  }, [client, runId]);
}

/**
 * Follows one open run: streamed reasoning and text arrive as `live`, the lines a running tool
 * call reports arrive as `progress` until its result is committed, committed rows go straight
 * into the cached transcript, each replacing the row of its seq, and the end of a generation,
 * streamed or found by a read, leaves the cached run idle, drops what was streamed and re-reads the
 * run. Deltas that arrive after that are ignored until the run generates again. Each (re)connect
 * drops what was streamed and re-reads the run.
 */
export function useRunStream(agentId: string, runId: string | undefined): RunStreamState {
  const client = useQueryClient();
  const [live, setLive] = useState<LiveTurn | null>(null);
  const [progress, setProgress] = useState<ToolProgress>(() => new Map());
  const [trackedRun, setTrackedRun] = useState(runId);
  if (trackedRun !== runId) {
    setTrackedRun(runId);
    setLive(null);
    setProgress(new Map());
  }

  /** Drops the streamed turn and the progress lines, and re-reads the run. */
  const resetToServer = () => {
    setLive(null);
    setProgress(new Map());
    if (runId) reconcileRun(client, agentId, runId);
  };

  // Only an observed stop makes an idle cache trustworthy: on mount or reconnect it may be stale.
  const settled = useRef(false);
  useEffect(() => {
    settled.current = false;
  }, [runId]);
  const settleGeneration = () => {
    settled.current = true;
    resetToServer();
  };
  useGenerationEndRead(runId, settleGeneration);

  /** Whether the run was seen to stop and still reads idle, so a delta belongs to a finished turn. */
  const isSettled = (id: string) =>
    settled.current && client.getQueryData<Run>(runKeys.run(id))?.generating === false;

  /** Writes whether the run generates into its cached view and its agent's cached run list. */
  const cacheGenerating = (id: string, generating: boolean) => {
    client.setQueryData<Run>(runKeys.run(id), (run) => (run ? { ...run, generating } : run));
    client.setQueryData<RunSummary[]>(runKeys.agentRuns(agentId), (runs) =>
      runs?.map((run) => (run.id === id ? { ...run, generating } : run)),
    );
  };

  useEventStream(runId ? `/api/runs/${encodeURIComponent(runId)}/stream` : null, {
    events: runEvents,
    onOpen: resetToServer,
    onEvent: (name, data) => {
      if (!runId) return;
      const handlers: LiveEventHandlers<RunEvents> = {
        "generation.started": () => {
          cacheGenerating(runId, true);
          restartPendingRead(client, runKeys.run(runId));
          restartPendingRead(client, runKeys.agentRuns(agentId));
        },
        "assistant.reasoning.delta": (delta) => {
          if (isSettled(runId)) return;
          setLive((turn) => applyLiveDelta(turn, "assistant.reasoning.delta", delta));
        },
        "assistant.delta": (delta) => {
          if (isSettled(runId)) return;
          setLive((turn) => applyLiveDelta(turn, "assistant.delta", delta));
        },
        "message.committed": (message) => {
          client.setQueryData<RunMessage[]>(runKeys.runMessages(runId), (messages) =>
            messages
              ? [...messages.filter((known) => known.seq !== message.seq), message].sort(
                  (a, b) => a.seq - b.seq,
                )
              : messages,
          );
          restartPendingRead(client, runKeys.runMessages(runId));
          const { payload } = message;
          if (payload.role === "assistant") setLive(null);
          // Files, scripts and routines follow the guild's stream; records follow the run's tools.
          if (payload.role === "tool") {
            const callId = payload.tool_call_id;
            setProgress((current) => dropToolProgress(current, callId));
            void client.invalidateQueries({ queryKey: tableKeys.databases });
          }
        },
        "tool.progress": (event) => setProgress((current) => applyToolProgress(current, event)),
        "run.error": resetToServer,
        "generation.finished": () => {
          cacheGenerating(runId, false);
          settleGeneration();
        },
        "run.wake.changed": ({ pending_wake }) => {
          client.setQueryData<Run>(runKeys.run(runId), (run) =>
            run ? { ...run, pending_wake } : run,
          );
          restartPendingRead(client, runKeys.run(runId));
        },
      };
      dispatchLiveEvent(runEventGuards, handlers, name, data);
    },
  });

  return { live, progress };
}

const studioEvents = Object.keys(studioEventGuards);

/**
 * Follows a Studio session: the coach's reply as it is written, committed rows into the cached
 * conversation, and a refresh of drafts and state when the coach finishes or proposes a draft.
 * Why the coach stopped reaches `onError`.
 */
export function useStudioStream(
  sessionId: string,
  onError: (detail: string) => void,
): LiveTurn | null {
  const client = useQueryClient();
  const [live, setLive] = useState<LiveTurn | null>(null);
  const [tracked, setTracked] = useState(sessionId);
  if (tracked !== sessionId) {
    setTracked(sessionId);
    setLive(null);
  }
  const refresh = () => void client.invalidateQueries({ queryKey: studioKeys.studio(sessionId) });

  const handlers: LiveEventHandlers<StudioEvents> = {
    "generation.started": () =>
      client.setQueryData<StudioSession>(studioKeys.studio(sessionId), (session) =>
        session ? { ...session, generation_state: "generating" } : session,
      ),
    "assistant.delta": (delta) => setLive((turn) => applyLiveDelta(turn, "assistant.delta", delta)),
    "assistant.reasoning.delta": (delta) =>
      setLive((turn) => applyLiveDelta(turn, "assistant.reasoning.delta", delta)),
    "message.committed": ({ message }) => {
      client.setQueryData<StudioMessage[]>(studioKeys.studioMessages(sessionId), (messages) =>
        messages && !messages.some((known) => known.seq === message.seq)
          ? [...messages, message].sort((a, b) => a.seq - b.seq)
          : messages,
      );
      if (message.payload.role === "assistant") setLive(null);
    },
    "draft.changed": refresh,
    "generation.finished": () => {
      setLive(null);
      client.setQueryData<StudioSession>(studioKeys.studio(sessionId), (session) =>
        session ? { ...session, generation_state: "idle" } : session,
      );
      refresh();
    },
    "session.error": (failure) => {
      onError(failure.detail);
      setLive(null);
      refresh();
    },
  };

  useEventStream(`/api/studio/sessions/${encodeURIComponent(sessionId)}/stream`, {
    events: studioEvents,
    onOpen: refresh,
    onEvent: (name, data) => dispatchLiveEvent(studioEventGuards, handlers, name, data),
  });
  return live;
}

const builderEvents = Object.keys(builderEventGuards);

/**
 * Follows a Builder session: the coach's reply as it is written, committed rows into the cached
 * conversation, and the session and its recipe re-read when the coach writes the draft or stops.
 * Why the coach stopped reaches `onError`.
 */
export function useBuilderStream(
  sessionId: string,
  onError: (detail: string) => void,
): LiveTurn | null {
  const client = useQueryClient();
  const [live, setLive] = useState<LiveTurn | null>(null);
  const [tracked, setTracked] = useState(sessionId);
  if (tracked !== sessionId) {
    setTracked(sessionId);
    setLive(null);
  }
  const refresh = () => {
    void client.invalidateQueries({ queryKey: builderKeys.builder(sessionId) });
    void client.invalidateQueries({ queryKey: recipeKeys.recipes });
  };

  const handlers: LiveEventHandlers<BuilderEvents> = {
    "generation.started": () =>
      client.setQueryData<BuilderSession>(builderKeys.builder(sessionId), (session) =>
        session ? { ...session, generation_state: "generating" } : session,
      ),
    "assistant.delta": (delta) => setLive((turn) => applyLiveDelta(turn, "assistant.delta", delta)),
    "assistant.reasoning.delta": (delta) =>
      setLive((turn) => applyLiveDelta(turn, "assistant.reasoning.delta", delta)),
    "message.committed": ({ message }) => {
      client.setQueryData<StudioMessage[]>(builderKeys.builderMessages(sessionId), (messages) =>
        messages && !messages.some((known) => known.seq === message.seq)
          ? [...messages, message].sort((a, b) => a.seq - b.seq)
          : messages,
      );
      if (message.payload.role === "assistant") setLive(null);
    },
    "recipe.changed": refresh,
    "generation.finished": () => {
      setLive(null);
      client.setQueryData<BuilderSession>(builderKeys.builder(sessionId), (session) =>
        session ? { ...session, generation_state: "idle" } : session,
      );
      refresh();
    },
    "session.error": (failure) => {
      onError(failure.detail);
      setLive(null);
      refresh();
    },
  };

  useEventStream(`/api/builder/sessions/${encodeURIComponent(sessionId)}/stream`, {
    events: builderEvents,
    onOpen: refresh,
    onEvent: (name, data) => dispatchLiveEvent(builderEventGuards, handlers, name, data),
  });
  return live;
}
