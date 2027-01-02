import { Link } from "@tanstack/react-router";
import { Pencil, Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import {
  useAddBriefEntry,
  useRemoveBriefEntry,
  useWriteBriefEntry,
} from "../../api/queries/objectives";
import type { ObjectiveBriefEntry, ObjectiveDetail } from "../../api/types/objectives";
import { relativeTime } from "../../app/format";
import { Button, ConfirmDialog, Icon, IconButton, Markdown, Tag, toast } from "@guildsrun/ui";
import { downloadLinkedFile } from "../files/download";
import { useGuildImages } from "../files/fileMentions";
import { BriefEditor } from "./BriefEditor";
import { ObjectiveSection } from "./ObjectiveSection";
import { briefSize, byteLength, sizeAgainstLimit, wasChanged, writerKind } from "./objectives";

/** Reports a refused write to the brief; the server's message carries the limit and the sizes. */
function reportBriefFailure(error: Error): void {
  toast({ kind: "error", title: "Couldn't save the brief", description: error.message });
}

type EntryFieldProps = {
  objective: ObjectiveDetail;
  /** The text the field opens with: the entry's, or none for a new one. */
  text: string;
  limit: number;
  saving: boolean;
  saveLabel: string;
  onSave: (text: string) => void;
  onCancel: () => void;
};

/** The text of one brief entry being written, with its size against the entry limit. */
function EntryField({
  objective,
  text,
  limit,
  saving,
  saveLabel,
  onSave,
  onCancel,
}: EntryFieldProps) {
  const [value, setValue] = useState(text);
  const [files, setFiles] = useState<File[]>([]);
  const images = useGuildImages(objective.guild_id);
  async function save() {
    const content = files.length ? await images.withImages(value, files) : value;
    if (content !== null) onSave(content);
  }
  return (
    <div className="flex flex-col gap-2">
      <BriefEditor
        entry
        guildId={objective.guild_id}
        agentId={objective.agent.id}
        hint={sizeAgainstLimit(byteLength(value), limit)}
        disabled={saving || images.uploading}
        value={value}
        onChange={setValue}
        onFilesChange={setFiles}
      />
      <div className="flex justify-end gap-2">
        <Button variant="ghost" size="sm" onClick={onCancel}>
          Cancel
        </Button>
        <Button
          size="sm"
          disabled={saving || images.uploading || (!value.trim() && !files.length)}
          onClick={save}
        >
          {saveLabel}
        </Button>
      </div>
    </div>
  );
}

type EntryWritersProps = { entry: ObjectiveBriefEntry; guildId: string };

/** Who wrote a brief entry, an agent or an operator, who changed it last, and the message it cites. */
function EntryWriters({ entry, guildId }: EntryWritersProps) {
  const { created_by: writer, updated_by: editor } = entry;
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted">
      <Tag tone={writer.type === "agent" ? "well" : "plum"} font="sans">
        {writerKind(writer)}
      </Tag>
      <span>
        <span className="font-semibold text-fg-2">{writer.name}</span> wrote it{" "}
        {relativeTime(entry.created_at)}
      </span>
      {wasChanged(entry) ? (
        <span>
          · {writerKind(editor).toLowerCase()}{" "}
          <span className="font-semibold text-fg-2">{editor.name}</span> changed it last,{" "}
          {relativeTime(entry.updated_at)}
        </span>
      ) : null}
      {entry.source_guild_seq !== null && entry.source_in_chat ? (
        <Link
          to="/guilds/$guildId"
          params={{ guildId }}
          search={{ seq: entry.source_guild_seq }}
          className="font-semibold text-signal-t underline"
        >
          Source message
        </Link>
      ) : null}
    </div>
  );
}

type ObjectiveBriefProps = { objective: ObjectiveDetail };

/**
 * The brief: what is asked for, as a list of entries. Each shows whether an agent or an operator
 * wrote it and who changed it last. Entries are added, edited and removed here.
 */
export function ObjectiveBrief({ objective }: ObjectiveBriefProps) {
  const key = { guild_id: objective.guild_id, id: objective.id };
  const add = useAddBriefEntry(key);
  const write = useWriteBriefEntry();
  const remove = useRemoveBriefEntry();
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [removing, setRemoving] = useState<ObjectiveBriefEntry | null>(null);
  const { brief, limits } = objective;

  return (
    <ObjectiveSection
      title="Brief"
      size={briefSize(brief, limits)}
      actions={
        <Button
          variant="ghost"
          size="sm"
          disabled={adding || brief.length >= limits.brief_entries}
          onClick={() => setAdding(true)}
        >
          <Icon icon={Plus} size={14} />
          Add an entry
        </Button>
      }
    >
      {brief.length === 0 && !adding ? (
        <p className="text-sm text-muted">
          The brief has no entry: nothing says what is asked for.
        </p>
      ) : null}
      {brief.map((entry) => (
        <article key={entry.id} className="flex flex-col gap-2 rounded-xl bg-surface px-4 py-3">
          {editing === entry.id ? (
            <EntryField
              objective={objective}
              text={entry.text}
              limit={limits.brief_entry_bytes}
              saving={write.isPending}
              saveLabel="Save"
              onCancel={() => setEditing(null)}
              onSave={(text) =>
                write.mutate(
                  { entry: { objective: key, id: entry.id }, text },
                  { onSuccess: () => setEditing(null), onError: reportBriefFailure },
                )
              }
            />
          ) : (
            <div className="flex items-start gap-2">
              <div className="min-w-0 flex-1">
                <Markdown density="compact" onOpenFile={downloadLinkedFile}>
                  {entry.text}
                </Markdown>
              </div>
              <IconButton
                icon={Pencil}
                label="Edit this entry"
                variant="ghost"
                size={24}
                onClick={() => setEditing(entry.id)}
              />
              <IconButton
                icon={Trash2}
                label="Remove this entry"
                variant="ghost"
                size={24}
                onClick={() => setRemoving(entry)}
              />
            </div>
          )}
          <EntryWriters entry={entry} guildId={objective.guild_id} />
        </article>
      ))}
      {adding ? (
        <EntryField
          objective={objective}
          text=""
          limit={limits.brief_entry_bytes}
          saving={add.isPending}
          saveLabel="Add entry"
          onCancel={() => setAdding(false)}
          onSave={(text) =>
            add.mutate({ text }, { onSuccess: () => setAdding(false), onError: reportBriefFailure })
          }
        />
      ) : null}
      <ConfirmDialog
        kind="destructive"
        open={removing !== null}
        onOpenChange={(open) => !open && setRemoving(null)}
        title="Remove this brief entry?"
        description="The activity keeps its text."
        confirmLabel="Remove entry"
        onConfirm={() =>
          removing
            ? remove
                .mutateAsync({ objective: key, id: removing.id })
                .then(() => setRemoving(null))
                .catch((error: Error) => {
                  reportBriefFailure(error);
                  throw error;
                })
            : undefined
        }
      />
    </ObjectiveSection>
  );
}
