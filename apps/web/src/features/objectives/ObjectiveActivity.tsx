import { Link } from "@tanstack/react-router";
import { Plus } from "lucide-react";
import { useState } from "react";
import { useAddObjectiveNote, useObjectiveTimeline } from "../../api/queries/objectives";
import type { GroupMessage } from "../../api/types/chat";
import type {
  ObjectiveActivity as Activity,
  ObjectiveDetail,
  ObjectiveTimelineFilter,
} from "../../api/types/objectives";
import { messageTime } from "../../app/format";
import {
  Banner,
  Button,
  DiffView,
  diffLines,
  Icon,
  Markdown,
  Segmented,
  SkeletonRows,
  Tag,
  TextField,
  toast,
} from "@guildsrun/ui";
import { ObjectiveSection } from "./ObjectiveSection";
import { activityLines, byteLength, sizeAgainstLimit } from "./objectives";

const actorKind = { agent: "Agent", user: "Operator", platform: "Platform" } as const;

type ActivityEntryProps = { activity: Activity; guildId: string };

/** The way from an activity entry to the run that made it, at its tool call, and to the message it cites while the chat holds it. */
function ActivitySources({ activity, guildId }: ActivityEntryProps) {
  const agentId = activity.actor.type === "agent" ? activity.actor.id : null;
  const cited = activity.source_in_chat ? activity.source_guild_seq : null;
  return (
    <>
      {agentId && activity.run_id ? (
        <Link
          to="/guilds/$guildId/agents/$agentId"
          params={{ guildId, agentId }}
          search={{
            run: activity.run_id,
            ...(activity.tool_call_id ? { call: activity.tool_call_id } : {}),
          }}
          className="font-semibold text-signal-t underline"
        >
          Open the run
        </Link>
      ) : null}
      {cited !== null ? (
        <Link
          to="/guilds/$guildId"
          params={{ guildId }}
          search={{ seq: cited }}
          className="font-semibold text-signal-t underline"
        >
          Source message
        </Link>
      ) : null}
    </>
  );
}

type BriefTextChangeProps = { before: string | null; after: string | null };

/** The text a change to a brief entry replaced and the text it wrote, shown on demand. */
function BriefTextChange({ before, after }: BriefTextChangeProps) {
  const [showing, setShowing] = useState(false);
  return (
    <>
      <Button variant="ghost" size="xs" className="self-start" onClick={() => setShowing(!showing)}>
        {showing ? "Hide the text" : "Show the text"}
      </Button>
      {showing ? (
        <DiffView
          lines={diffLines(before ?? "", after ?? "")}
          title="brief entry · before → after"
        />
      ) : null}
    </>
  );
}

/**
 * One change to the objective: who made it and when, what changed, the reason given, and the way
 * to the run that made it and to the message it cites.
 */
function ActivityEntry({ activity, guildId }: ActivityEntryProps) {
  const { actor, values } = activity;
  return (
    <li className="flex flex-col gap-1.5 rounded-xl bg-surface px-4 py-3">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted">
        <Tag tone={actor.type === "user" ? "plum" : "well"} font="sans">
          {actorKind[actor.type]}
        </Tag>
        <span className="font-semibold text-fg-2">{actor.name}</span>
        <time dateTime={activity.created_at}>{messageTime(activity.created_at)}</time>
        <span className="flex-1" />
        <ActivitySources activity={activity} guildId={guildId} />
      </div>
      {activityLines(activity).map((line) => (
        <p key={line} className="text-sm break-words text-fg">
          {line}
        </p>
      ))}
      {activity.reason ? (
        <p className="text-sm break-words text-fg-2">
          {values.kind === "note" ? activity.reason : `Reason: ${activity.reason}`}
        </p>
      ) : null}
      {values.kind === "brief_changed" ? (
        <BriefTextChange before={values.before} after={values.after} />
      ) : null}
    </li>
  );
}

type LinkedMessageProps = { message: GroupMessage; guildId: string };

/** A chat message linked to the objective, which opens in the chat. */
function LinkedMessage({ message, guildId }: LinkedMessageProps) {
  return (
    <li className="flex flex-col gap-1.5 rounded-xl bg-paper px-4 py-3">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted">
        <Tag tone="tide" font="sans">
          Message
        </Tag>
        <span className="font-semibold text-fg-2">{message.author_name}</span>
        <time dateTime={message.created_at}>{messageTime(message.created_at)}</time>
        <span className="flex-1" />
        <Link
          to="/guilds/$guildId"
          params={{ guildId }}
          search={{ seq: message.seq }}
          className="font-semibold text-signal-t underline"
        >
          Open in chat
        </Link>
      </div>
      <Markdown density="compact" mentions={message.tagged}>
        {message.content}
      </Markdown>
    </li>
  );
}

type NoteFieldProps = {
  limit: number;
  saving: boolean;
  onAdd: (reason: string) => void;
  onCancel: () => void;
};

/** A note being written: one line, with its size against its limit. */
function NoteField({ limit, saving, onAdd, onCancel }: NoteFieldProps) {
  const [reason, setReason] = useState("");
  return (
    <form
      className="flex flex-wrap items-start gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (reason.trim()) onAdd(reason.trim());
      }}
    >
      <TextField
        className="min-w-60 flex-1"
        aria-label="Note"
        autoFocus
        autoComplete="off"
        placeholder="One line worth recording"
        hint={sizeAgainstLimit(byteLength(reason.trim()), limit)}
        value={reason}
        onChange={(event) => setReason(event.currentTarget.value)}
      />
      <Button variant="ghost" onClick={onCancel}>
        Cancel
      </Button>
      <Button type="submit" disabled={saving || !reason.trim()}>
        Add note
      </Button>
    </form>
  );
}

type ObjectiveActivityProps = { objective: ObjectiveDetail };

/**
 * One timeline, newest first, of the objective's activity entries and the chat messages linked to
 * it, filtered to either. Add a note adds a line to the activity.
 */
export function ObjectiveActivity({ objective }: ObjectiveActivityProps) {
  const key = { guild_id: objective.guild_id, id: objective.id };
  const [show, setShow] = useState<ObjectiveTimelineFilter>("all");
  const [noting, setNoting] = useState(false);
  const timeline = useObjectiveTimeline(key, show);
  const addNote = useAddObjectiveNote(key);
  const rows = timeline.data?.pages.flatMap((page) => page.rows) ?? [];

  return (
    <ObjectiveSection
      title="Activity"
      actions={
        <>
          <Segmented
            size="sm"
            label="Timeline rows"
            value={show}
            onValueChange={setShow}
            options={[
              { value: "all", label: "All" },
              { value: "changes", label: "Changes" },
              { value: "messages", label: "Messages" },
            ]}
          />
          <Button variant="ghost" size="sm" disabled={noting} onClick={() => setNoting(true)}>
            <Icon icon={Plus} size={14} />
            Add a note
          </Button>
        </>
      }
    >
      {noting ? (
        <NoteField
          limit={objective.limits.reason_bytes}
          saving={addNote.isPending}
          onCancel={() => setNoting(false)}
          onAdd={(reason) =>
            addNote.mutate(reason, {
              onSuccess: () => setNoting(false),
              onError: (error) =>
                toast({
                  kind: "error",
                  title: "Couldn't add the note",
                  description: error.message,
                }),
            })
          }
        />
      ) : null}
      {timeline.isPending ? (
        <SkeletonRows rows={4} label="Loading the activity" />
      ) : timeline.isError ? (
        <Banner
          tone="error"
          title="Couldn't load the activity"
          meta={timeline.error.message}
          action={
            <Button variant="outline" size="sm" onClick={() => void timeline.refetch()}>
              Retry
            </Button>
          }
        />
      ) : rows.length === 0 ? (
        <p className="text-sm text-muted">
          {show === "messages" ? "No chat message is linked to this objective." : "Nothing yet."}
        </p>
      ) : (
        <ol className="flex flex-col gap-2">
          {rows.map((row) =>
            row.kind === "activity" ? (
              <ActivityEntry
                key={`activity-${row.activity.id}`}
                activity={row.activity}
                guildId={objective.guild_id}
              />
            ) : (
              <LinkedMessage
                key={`message-${row.message.seq}`}
                message={row.message}
                guildId={objective.guild_id}
              />
            ),
          )}
        </ol>
      )}
      {timeline.hasNextPage ? (
        <Button
          variant="outline"
          size="sm"
          className="self-start"
          disabled={timeline.isFetchingNextPage}
          onClick={() => void timeline.fetchNextPage()}
        >
          {timeline.isFetchingNextPage ? "Loading…" : "Show older"}
        </Button>
      ) : null}
    </ObjectiveSection>
  );
}
