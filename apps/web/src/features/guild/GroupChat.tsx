import { ArrowDown, MessageSquare, Reply, X } from "lucide-react";
import { useNavigate } from "@tanstack/react-router";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import {
  useGroupMessages,
  useMarkGroupChatRead,
  usePostGroupMessage,
} from "../../api/queries/chat";
import { useOrgMembers } from "../../api/queries/org";
import type { Guild } from "../../api/types/guilds";
import type { Agent } from "../../api/types/agents";
import type { GroupChatState, GroupMessage } from "../../api/types/chat";
import type { OperatorRequest } from "../../api/types/requests";
import { agentLook } from "../../app/agents";
import { isoTime, messageTime } from "../../app/format";
import { ObjectiveChip } from "../../app/ObjectiveChip";
import { useIdentity } from "../../app/identity";
import { useFilePicker, useGuildImages } from "../files/fileMentions";
import { downloadLinkedFile } from "../files/download";
import { ComposerObjectiveStrip } from "../objectives/ComposerObjectiveStrip";
import { useObjectiveReferences } from "../objectives/objectiveReferences";
import { useObjectiveTitles } from "../objectives/objectiveTitles";
import { ClearedQuestion } from "../requests/ClearedQuestion";
import { useOpenAnswer } from "../requests/openAnswer";
import { RequestBanner } from "../requests/RequestBanner";
import { RequestControls } from "../requests/RequestControls";
import { awaitsAnswerFrom } from "../requests/requests";
import {
  Button,
  IconButton,
  Markdown,
  Composer,
  AgentMessage,
  OperatorMessage,
  TypingIndicator,
  Banner,
  EmptyState,
  SkeletonRows,
  toast,
  isHandle,
  LabelledDivider,
  Icon,
  Tag,
  cn,
  personTone,
  type SendOutcome,
} from "@guildsrun/ui";
import type { MentionCandidate } from "@guildsrun/ui";
import {
  linkedObjective,
  mentionText,
  objectiveOfPost,
  useComposerObjective,
} from "./chatObjective";
import { useChatRequests } from "./chatRequests";
import { GroupQueue, useWaitsFor } from "./GroupQueue";
import { queueGroupMessage } from "./messageQueue";

type GroupChatProps = {
  guild: Guild;
  agents: readonly Agent[];
  state: GroupChatState | undefined;
  /** A message to open the chat at, lit. */
  focusSeq?: number;
  /** A request to open the chat at: its question lit, and its answer field ready for the operator asked. */
  focusRequestId?: string;
  /** An objective to open the chat with, mentioned in the composer. */
  mentionObjectiveId?: string;
};

/**
 * What the log lights: a message, or a request whose question the chat no longer holds; neither
 * when nothing is lit.
 */
type Lit = { seq?: number; requestId?: string };

/** Where a request's question is lit: its message, or its saved text once the chat was cleared. */
function questionPlace(request: OperatorRequest): Lit {
  return request.question_in_chat ? { seq: request.question_seq } : { requestId: request.id };
}

/** What is lit: where the operator last jumped, else what the chat was opened at. */
function litPlace(
  jumped: Lit | null,
  focusRequest: OperatorRequest | undefined,
  focusSeq: number | undefined,
): Lit {
  if (jumped) return jumped;
  if (focusRequest) return questionPlace(focusRequest);
  return focusSeq === undefined ? {} : { seq: focusSeq };
}

/** The request of an id among the guild's loaded requests; undefined without an id or a match. */
function requestOf(
  byId: ReadonlyMap<string, OperatorRequest>,
  id: string | null | undefined,
): OperatorRequest | undefined {
  return id ? byId.get(id) : undefined;
}

/** How close to the end the log must be to count as "at the bottom". */
const bottomSlack = 48;

function messageAuthorLabel(message: GroupMessage, viewerName: string): string {
  if (message.author_type === "user" && message.author_name === viewerName) {
    return "You";
  }
  return message.author_name;
}

type ReplyQuoteProps = {
  seq: number;
  target: GroupMessage | undefined;
  viewerName: string;
  onSelect: (seq: number) => void;
};

/** Compact quote of the earlier message a post replies to; clicking it jumps to that message. */
function ReplyQuote({ seq, target, viewerName, onSelect }: ReplyQuoteProps) {
  const label = target ? `${messageAuthorLabel(target, viewerName)} · seq ${seq}` : `seq ${seq}`;
  return (
    <button
      type="button"
      onClick={() => onSelect(seq)}
      title={`Jump to message ${seq}`}
      className="flex max-w-full cursor-pointer items-center gap-2 rounded-lg bg-well/80 px-2.5 py-1.5 text-left text-xs text-fg-2 hover:bg-well"
    >
      <Icon icon={Reply} size={14} className="shrink-0 text-muted" />
      <span className="shrink-0 font-mono font-medium text-fg">{label}</span>
      {target ? <span className="truncate text-muted">{target.content}</span> : null}
    </button>
  );
}

type ReplyBannerProps = {
  target: GroupMessage;
  viewerName: string;
  /** The target is the question of an open request, which a reply does not settle. */
  leavesRequestOpen: boolean;
  onCancel: () => void;
};

/** The message pinned above the composer while the operator writes a reply to it. */
function ReplyBanner({ target, viewerName, leavesRequestOpen, onCancel }: ReplyBannerProps) {
  const author = messageAuthorLabel(target, viewerName);
  return (
    <div className="mb-2 flex items-start gap-2 rounded-xl bg-well px-3 py-2 text-sm">
      <Icon icon={Reply} size={14} className="mt-0.5 shrink-0 text-muted" />
      <div className="min-w-0 flex-1">
        <p className="type-label text-muted">
          Replying to {author} · seq {target.seq}
        </p>
        <p className="line-clamp-1 break-words text-fg-2">{target.content}</p>
        {leavesRequestOpen ? (
          <p className="text-xs text-muted">
            A reply leaves the request open. Only an answer settles it.
          </p>
        ) : null}
      </div>
      <IconButton
        icon={X}
        label="Cancel reply"
        variant="ghost"
        size={24}
        onClick={onCancel}
      />
    </div>
  );
}

type GroupChatReadMarker = {
  /** Marks the chat read through its latest message while the operator is at its visible end. */
  markIfRead: () => void;
  /** Marks the chat read through a message, unless it already is. */
  markReadThrough: (seq: number) => void;
  /** Whether messages past the read marker have arrived. */
  unread: boolean;
};

/**
 * Moves the guild's read marker: through the latest message whenever the operator is at the end
 * of a visible chat, including when the page becomes visible again.
 */
function useGroupChatRead(
  guildId: string,
  messages: readonly GroupMessage[] | undefined,
  state: GroupChatState | undefined,
  atBottom: RefObject<boolean>,
): GroupChatReadMarker {
  const markRead = useMarkGroupChatRead(guildId);
  const lastSeq = messages?.at(-1)?.seq;
  const seenThrough = state?.seen_through_seq ?? -1;
  const markPending = markRead.isPending;
  const mutateRead = markRead.mutate;
  const markReadThrough = useCallback(
    (seq: number) => {
      if (seq > seenThrough && !markPending) mutateRead(seq);
    },
    [seenThrough, markPending, mutateRead],
  );
  const markIfRead = useCallback(() => {
    if (lastSeq === undefined || !atBottom.current || document.visibilityState !== "visible")
      return;
    markReadThrough(lastSeq);
  }, [lastSeq, atBottom, markReadThrough]);

  useEffect(() => {
    markIfRead();
    document.addEventListener("visibilitychange", markIfRead);
    return () => document.removeEventListener("visibilitychange", markIfRead);
  }, [markIfRead]);

  return { markIfRead, markReadThrough, unread: lastSeq !== undefined && lastSeq > seenThrough };
}

/**
 * Where the "New" divider goes: the first message past the read marker as the chat opened, fixed
 * then so reading does not move it; null when none is past it, undefined until both have loaded.
 */
function useFirstUnseenSeq(
  messages: readonly GroupMessage[] | undefined,
  state: GroupChatState | undefined,
): number | null | undefined {
  const [firstUnseen, setFirstUnseen] = useState<number | null | undefined>(undefined);
  if (firstUnseen === undefined && state && messages) {
    const seen = state.seen_through_seq;
    const next = seen === null || seen === undefined ? null : messages.find((m) => m.seq > seen);
    setFirstUnseen(next ? next.seq : null);
  }
  return firstUnseen;
}

type TurnErrorBannerProps = {
  state: GroupChatState | undefined;
  agentById: ReadonlyMap<string, Agent>;
};

/** The latest agent turn that failed, until the operator dismisses it. */
function TurnErrorBanner({ state, agentById }: TurnErrorBannerProps) {
  const [dismissedError, setDismissedError] = useState<string | null>(null);
  const latestError = state?.errors.at(-1);
  if (!latestError) return null;
  const errorKey = `${latestError.at}-${latestError.agent_id}`;
  if (errorKey === dismissedError) return null;
  return (
    <Banner
      tone="error"
      title={`${agentById.get(latestError.agent_id)?.name ?? "An agent"} couldn't take its turn`}
      meta={latestError.error_type}
      onDismiss={() => setDismissedError(errorKey)}
    >
      {latestError.message}
    </Banner>
  );
}

type RespondingAgentsProps = {
  agents: readonly Agent[];
  state: GroupChatState | undefined;
  onOpenAgent: (agentId: string, runId?: string) => void;
};

/** The agents taking their turn now, the last one saying how many more wait for theirs. */
function RespondingAgents({ agents, state, onOpenAgent }: RespondingAgentsProps) {
  const agentByName = useMemo(() => new Map(agents.map((agent) => [agent.name, agent])), [agents]);
  const responding = (state?.active_agents ?? []).flatMap((active) => {
    const agent = agentByName.get(active.name);
    return agent ? [{ agent, runId: active.run_id }] : [];
  });
  const waiting = Math.max(0, (state?.pending_agent_count ?? 0) - responding.length);
  return responding.map(({ agent, runId }, index) => (
    <button
      key={agent.id}
      type="button"
      title={`Open ${agent.name}`}
      onClick={() => onOpenAgent(agent.id, runId)}
      className="cursor-pointer self-start rounded-2xl text-left"
    >
      <TypingIndicator
        name={agent.name}
        {...agentLook(agent)}
        caption={`${agent.name} is responding…${index === responding.length - 1 && waiting > 0 ? ` ${waiting} more waiting` : ""}`}
        bubble="surface"
      />
    </button>
  ));
}

/** Brings what the selector names a third of the way down the log; false when the log does not hold it. */
function scrollLogTo(el: HTMLDivElement | null, selector: string): boolean {
  if (!el) return false;
  const target = el.querySelector<HTMLElement>(selector);
  if (!target) return false;
  el.scrollTop +=
    target.getBoundingClientRect().top - el.getBoundingClientRect().top - el.clientHeight / 3;
  return true;
}

function scrollLogToSeq(el: HTMLDivElement | null, seq: number): boolean {
  return scrollLogTo(el, `[data-seq="${seq}"]`);
}

/** Brings a request's question into view: its message, or its saved text once the chat was cleared. */
function scrollLogToRequest(el: HTMLDivElement | null, request: OperatorRequest): boolean {
  return request.question_in_chat
    ? scrollLogToSeq(el, request.question_seq)
    : scrollLogTo(el, `[data-request="${CSS.escape(request.id)}"]`);
}

type MessageBubbleProps = {
  message: GroupMessage;
  replied: GroupMessage | undefined;
  viewer: { id: string; name: string; color?: string | null };
  agentById: ReadonlyMap<string, Agent>;
  colorByName: ReadonlyMap<string, string | null | undefined>;
  onOpenAgent: (agentId: string, runId?: string) => void;
  onStartReply: (seq: number) => void;
  onJumpToSeq: (seq: number) => void;
  /** The request this post asks, under the question: where it stands, and its answer field. */
  requestStatus?: ReactNode;
  /** The chip of the objective this post is linked to. */
  objective?: ReactNode;
};

function MessageBubble({
  message,
  replied,
  viewer,
  agentById,
  colorByName,
  onOpenAgent,
  onStartReply,
  onJumpToSeq,
  requestStatus,
  objective,
}: MessageBubbleProps) {
  const time = messageTime(message.created_at);
  const dateTime = isoTime(message.created_at);
  const quote =
    message.reply_to_seq !== null ? (
      <ReplyQuote
        seq={message.reply_to_seq}
        target={replied}
        viewerName={viewer.name}
        onSelect={onJumpToSeq}
      />
    ) : undefined;
  const body = (
    <>
      <div className="mb-1 flex empty:hidden">{objective}</div>
      <Markdown density="compact" mentions={message.tagged} cached onOpenFile={downloadLinkedFile}>
        {message.content}
      </Markdown>
    </>
  );
  if (message.author_type === "user") {
    const mine = message.author_name === viewer.name;
    return (
      <OperatorMessage
        author={mine ? "You" : message.author_name}
        tone={personTone(mine ? viewer.color : colorByName.get(message.author_name))}
        time={time}
        dateTime={dateTime}
        seq={message.seq}
        onReply={() => onStartReply(message.seq)}
        {...(quote ? { replyTo: quote } : {})}
      >
        {message.answer_to_request_id !== null ? (
          <Tag tone="tinted" font="sans" className="mb-1">
            Answer
          </Tag>
        ) : null}
        {body}
      </OperatorMessage>
    );
  }
  const agent = message.author_agent_id ? agentById.get(message.author_agent_id) : undefined;
  const look = agent ? agentLook(agent) : { tone: "dusk" as const };
  const agentId = message.author_agent_id;
  const runId = message.source_run_id;
  return (
    <AgentMessage
      name={message.author_name}
      tone={look.tone}
      {...(look.src ? { src: look.src } : {})}
      time={time}
      dateTime={dateTime}
      seq={message.seq}
      bubble="surface"
      onReply={() => onStartReply(message.seq)}
      {...(quote ? { replyTo: quote } : {})}
      {...(requestStatus ? { footer: requestStatus } : {})}
      {...(agentId && runId ? { onInspectRun: () => onOpenAgent(agentId, runId) } : {})}
      {...(agentId ? { onOpenAgent: () => onOpenAgent(agentId) } : {})}
    >
      {body}
    </AgentMessage>
  );
}

/**
 * Opens the log at a request once its question is rendered: brings the question into view, and
 * counts the chat read up to it when the chat holds it.
 */
function useOpenAtRequest(
  log: RefObject<HTMLDivElement | null>,
  request: OperatorRequest | undefined,
  markReadThrough: (seq: number) => void,
): void {
  const opened = useRef(false);
  useLayoutEffect(() => {
    if (!request || opened.current || !scrollLogToRequest(log.current, request)) return;
    opened.current = true;
    if (request.question_in_chat) markReadThrough(request.question_seq);
  }, [log, request, markReadThrough]);
}

/** The guild's public conversation: agents post on paper, people in their own colour. */
export function GroupChat({
  guild,
  agents,
  state,
  focusSeq,
  focusRequestId,
  mentionObjectiveId,
}: GroupChatProps) {
  const { user, org } = useIdentity();
  const members = useOrgMembers(org.id);
  const messages = useGroupMessages(guild.id);
  const requests = useChatRequests(guild, user.id);
  const post = usePostGroupMessage(guild.id);
  const picker = useFilePicker({ type: "guild", id: guild.id });
  const images = useGuildImages(guild.id);
  const log = useRef<HTMLDivElement>(null);
  const composerArea = useRef<HTMLDivElement>(null);
  const atBottom = useRef(focusSeq === undefined && focusRequestId === undefined);
  const focused = useRef(false);
  const [away, setAway] = useState(false);
  const [replyState, setReplyState] = useState<{ guildId: string; seq: number } | null>(null);
  const [jumped, setJumped] = useState<Lit | null>(null);
  const composerObjective = useComposerObjective(guild.id, mentionObjectiveId);
  const objectiveTitles = useObjectiveTitles(guild.id);
  const objectiveReferences = useObjectiveReferences(guild.id);
  const { markIfRead, markReadThrough, unread } = useGroupChatRead(
    guild.id,
    messages.data,
    state,
    atBottom,
  );
  const firstUnseen = useFirstUnseenSeq(messages.data, state);

  const agentById = useMemo(() => new Map(agents.map((agent) => [agent.id, agent])), [agents]);
  const messageBySeq = useMemo(
    () => new Map((messages.data ?? []).map((item) => [item.seq, item])),
    [messages.data],
  );
  const colorByName = useMemo(
    () => new Map((members.data ?? []).map((member) => [member.name, member.color])),
    [members.data],
  );
  const replyTarget =
    replyState && replyState.guildId === guild.id
      ? (messageBySeq.get(replyState.seq) ?? null)
      : null;
  const replyRequest = requestOf(requests.byId, replyTarget?.request_id);
  const linked = linkedObjective(composerObjective.choice, replyTarget);
  const opensWith = mentionText(objectiveTitles, mentionObjectiveId);
  const focusRequest = requestOf(requests.byId, focusRequestId);
  const { answering, startAnswer, closeAnswer } = useOpenAnswer(focusRequest, user.id);
  const lit = litPlace(jumped, focusRequest, focusSeq);
  const answeringId = answering?.requestId;

  // Follow the conversation while the operator is at the end of it and is not writing an answer:
  // the question they answer stays where it is.
  useLayoutEffect(() => {
    const el = log.current;
    if (el && atBottom.current && answeringId === undefined) el.scrollTop = el.scrollHeight;
  }, [messages.data?.length, state?.dispatching, state?.active_agents.length, answeringId]);

  // Opened at a message: bring it into view once, and count the chat read up to it.
  useLayoutEffect(() => {
    if (focusSeq === undefined || focused.current || !messages.data) return;
    if (!scrollLogToSeq(log.current, focusSeq)) return;
    focused.current = true;
    markReadThrough(focusSeq);
  }, [focusSeq, messages.data, markReadThrough]);

  const jumpToLatest = () => {
    const el = log.current;
    if (!el) return;
    atBottom.current = true;
    setAway(false);
    el.scrollTop = el.scrollHeight;
    markIfRead();
  };

  const jumpToSeq = (seq: number) => {
    if (!scrollLogToSeq(log.current, seq)) return;
    setJumped({ seq });
  };

  /**
   * Brings the operator to a request's question and lights it, with its answer field ready when
   * the request waits on them.
   */
  const openRequest = (request: OperatorRequest) => {
    if (!scrollLogToRequest(log.current, request)) return;
    setJumped(questionPlace(request));
    if (awaitsAnswerFrom(request, user.id)) startAnswer(request.id);
  };

  useOpenAtRequest(log, messages.data ? focusRequest : undefined, markReadThrough);

  const startReply = (seq: number) => {
    setReplyState({ guildId: guild.id, seq });
    requestAnimationFrame(() => {
      composerArea.current?.querySelector("textarea")?.focus();
    });
  };

  const mentions = useMemo<MentionCandidate[]>(() => {
    const candidates: MentionCandidate[] = agents.map((agent) => {
      const look = agentLook(agent);
      return { name: agent.name, tone: look.tone, ...(look.src ? { src: look.src } : {}) };
    });
    for (const operator of guild.operators) {
      if (operator.user_id !== user.id && isHandle(operator.name))
        candidates.push({ name: operator.name, hint: "operator" });
    }
    candidates.push({ name: "user", hint: "every operator" });
    return candidates;
  }, [agents, guild.operators, user.id]);

  const navigate = useNavigate();
  const openAgent = (agentId: string, run?: string) =>
    void navigate({
      to: "/guilds/$guildId/agents/$agentId",
      params: { guildId: guild.id, agentId },
      search: run ? { run } : {},
    });

  /** Drops the objective the chat was opened with from the address, once its message is sent. */
  const forgetMention = () => {
    if (mentionObjectiveId === undefined) return;
    void navigate({ to: "/guilds/$guildId", params: { guildId: guild.id }, replace: true });
  };

  const waitsFor = useWaitsFor(agents, state);
  /** Holds the message back while an agent it targets is in a group run; sends it otherwise. */
  const send = async (text: string, files?: File[]): Promise<SendOutcome> => {
    const content = files?.length ? await images.withImages(text, files) : text;
    if (content === null) return "failed";
    const target = replyTarget;
    const objective = objectiveOfPost(composerObjective.choice);
    setReplyState(null);
    composerObjective.reset();
    forgetMention();
    const replyAgent =
      target?.author_type === "agent" && target.author_agent_id && agentById.has(target.author_agent_id)
        ? target.author_name
        : undefined;
    if (waitsFor(content, replyAgent).length) {
      queueGroupMessage(
        guild.id,
        { content, ...objective },
        target ? { seq: target.seq, ...(replyAgent ? { agentName: replyAgent } : {}) } : undefined,
      );
      return Promise.resolve("delivered");
    }
    atBottom.current = true;
    const reply = target ? { reply_to_seq: target.seq } : {};
    return post.mutateAsync({ content, ...reply, ...objective }).then(
      (): SendOutcome => "delivered",
      (error: Error): SendOutcome => {
        toast({ kind: "error", title: "Couldn't post to the guild", description: error.message });
        return "failed";
      },
    );
  };

  /** A request under its question: where it stands, and its answer field while it is the one open. */
  const renderRequest = (request: OperatorRequest) => (
    <RequestControls
      request={request}
      viewerId={user.id}
      manageWith={requests.manageWith}
      answer={answeringId === request.id ? answering : null}
      onAnswer={() => startAnswer(request.id)}
      onCloseAnswer={closeAnswer}
      chatSeqs={messageBySeq}
      onJumpToSeq={jumpToSeq}
    />
  );

  const renderMessage = (message: GroupMessage) => {
    const request = requestOf(requests.byId, message.request_id);
    return (
      <div
        key={message.seq}
        data-seq={message.seq}
        className={cn(
          "flex flex-col rounded-2xl",
          message.seq === lit.seq && "ring-2 ring-signal",
          message.tagged_user_ids.includes(user.id) && "bg-t-sig p-1.5",
        )}
      >
        <MessageBubble
          message={message}
          replied={
            message.reply_to_seq !== null ? messageBySeq.get(message.reply_to_seq) : undefined
          }
          viewer={user}
          agentById={agentById}
          colorByName={colorByName}
          onOpenAgent={openAgent}
          onStartReply={startReply}
          onJumpToSeq={jumpToSeq}
          {...(request ? { requestStatus: renderRequest(request) } : {})}
          {...(message.objective_id
            ? {
                objective: (
                  <ObjectiveChip
                    objective={{ guild_id: guild.id, id: message.objective_id }}
                    title={objectiveTitles.get(message.objective_id)}
                  />
                ),
              }
            : {})}
        />
      </div>
    );
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <RequestBanner requests={requests.awaiting} onOpen={openRequest} />
      <div className="relative flex min-h-0 flex-1 flex-col">
        <div
          ref={log}
          role="log"
          aria-label={`${guild.name} group chat`}
          aria-live="polite"
          onScroll={(event) => {
            const el = event.currentTarget;
            atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < bottomSlack;
            if (away === atBottom.current) setAway(!atBottom.current);
            markIfRead();
          }}
          className="min-h-0 flex-1 overflow-y-auto px-4 py-4 md:px-10 md:py-6"
        >
          <div className="mx-auto flex max-w-240 flex-col gap-5">
            {state?.limit_reached ? (
              <Banner
                tone="warning"
                title={`Agents paused after ${state.agent_message_limit} messages in a row`}
                meta={`${state.agent_message_count} agent messages since an operator last posted`}
              >
                Post a message to let them continue.
              </Banner>
            ) : null}
            <TurnErrorBanner state={state} agentById={agentById} />

            {messages.isPending ? (
              <SkeletonRows rows={5} label="Loading messages" />
            ) : messages.isError ? (
              <Banner
                tone="error"
                title="Couldn't load the conversation"
                meta={messages.error.message}
                action={
                  <Button variant="outline" size="sm" onClick={() => void messages.refetch()}>
                    Retry
                  </Button>
                }
              />
            ) : (
              <>
                {requests.cleared.map((request) => (
                  <ClearedQuestion
                    key={request.id}
                    request={request}
                    lit={request.id === lit.requestId}
                  >
                    {renderRequest(request)}
                  </ClearedQuestion>
                ))}
                {messages.data.length === 0 && requests.cleared.length === 0 ? (
                  <EmptyState
                    icon={MessageSquare}
                    title="No messages yet"
                    description="Post to the guild. Tag an agent with @ to wake it."
                  />
                ) : null}
                {messages.data.map((message) =>
                  message.seq === firstUnseen ? (
                    <div key={message.seq} className="flex flex-col gap-5">
                      <LabelledDivider label="New" />
                      {renderMessage(message)}
                    </div>
                  ) : (
                    renderMessage(message)
                  ),
                )}
              </>
            )}

            <RespondingAgents agents={agents} state={state} onOpenAgent={openAgent} />
          </div>
        </div>
        {away ? (
          <Button
            variant="secondary"
            size="sm"
            className="absolute bottom-3 left-1/2 -translate-x-1/2 shadow-pop"
            onClick={jumpToLatest}
          >
            <Icon icon={ArrowDown} size={14} />
            {unread ? "New messages" : "Jump to latest"}
          </Button>
        ) : null}
      </div>
      <div
        ref={composerArea}
        onKeyDown={(event) => {
          if (!event.defaultPrevented && event.key === "Escape" && replyTarget) {
            setReplyState(null);
          }
        }}
        className="px-4 pb-3 md:px-10 md:pb-6"
      >
        <div className="mx-auto max-w-240">
          <GroupQueue guildId={guild.id} agents={agents} state={state} />
          {replyTarget ? (
            <ReplyBanner
              target={replyTarget}
              viewerName={user.name}
              leavesRequestOpen={replyRequest?.state === "open"}
              onCancel={() => setReplyState(null)}
            />
          ) : null}
          <ComposerObjectiveStrip
            guildId={guild.id}
            linked={linked}
            titles={objectiveTitles}
            onRemove={composerObjective.remove}
          />
        </div>
        <Composer
          // The objective the chat was opened with is written once its title is known.
          key={opensWith}
          className="mx-auto max-w-240"
          variant="inline"
          tone="surface"
          label={`Message ${guild.name}`}
          placeholder={
            replyTarget
              ? `Reply to ${messageAuthorLabel(replyTarget, user.name)} — type @ to mention an agent`
              : "Message the guild — @ agent, # objective, + file"
          }
          defaultValue={opensWith}
          autoFocus={mentionObjectiveId !== undefined}
          onSend={send}
          filePicker={picker}
          acceptAttachments
          attachmentHint="Images will be saved in Files and shared with the guild."
          generating={images.uploading}
          mentions={mentions}
          references={objectiveReferences}
          referencesLabel="Objective"
          onReference={(reference) => composerObjective.choose(reference.id)}
        />
      </div>
    </div>
  );
}
