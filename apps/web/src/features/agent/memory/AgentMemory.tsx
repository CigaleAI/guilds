import { useBlocker, useParams } from "@tanstack/react-router";
import { Brain } from "lucide-react";
import { useState, type Dispatch, type ReactNode, type SetStateAction } from "react";
import { ApiError } from "../../../api/client";
import { useAgentMemory, useLiveMemory, useSaveMemory } from "../../../api/queries/notes";
import type { MemoryVersion } from "../../../api/types/notes";
import { relativeTime } from "../../../app/format";
import {
  Button,
  PromptEditor,
  Banner,
  EmptyState,
  SkeletonRows,
  ConfirmDialog,
  toast,
} from "@guildsrun/ui";
import { LatestChange, useOpenRunStep } from "../../notes/LatestChange";
import { DetailHeader, MasterDetail } from "../../../app/MasterDetail";
import {
  MemoryStepButton,
  MemoryVersionRow,
  MemoryVersionView,
  memoryAuthorLabel,
  memoryVersionId,
  memoryVersionName,
} from "./memoryVersions";
import {
  cleanMemoryDraft,
  conflictMemoryDraft,
  editMemoryDraft,
  memoryDraftAfterSave,
  memoryDraftBase,
  memoryDraftIsBehind,
  memoryDraftSaveInput,
  memoryDraftText,
  repinMemoryDraft,
  type MemoryDraft,
  type MemoryFile,
} from "./memoryDraft";

const liveId = "live";

const memoryHint =
  "What the agent writes to remember between runs. The Prompt tab holds the operator's purpose.";

/** A version's caption: who wrote it, and when. */
function versionMeta(entry: MemoryVersion): string {
  const author = memoryAuthorLabel(entry);
  return entry.written_at ? `${author} · ${relativeTime(entry.written_at)}` : author;
}

/**
 * The agent's memory: the live version to edit, and every earlier one, newest first, with what it
 * changed and the run step that wrote it. Saving archives the text it replaces.
 */
export function AgentMemory() {
  const { guildId, agentId } = useParams({ from: "/guilds/$guildId/agents/$agentId" });
  const timeline = useAgentMemory(agentId);
  const openRunStep = useOpenRunStep();
  const [selectedId, setSelectedId] = useState(liveId);
  const [draft, setDraft] = useState<MemoryDraft>(cleanMemoryDraft);
  const unsaved = draft.kind === "dirty";

  const blocker = useBlocker({
    shouldBlockFn: () => unsaved,
    enableBeforeUnload: () => unsaved,
    withResolver: true,
  });

  let content: ReactNode;
  if (!timeline.data) {
    content = timeline.isError ? (
      <div className="p-5">
        <Banner
          tone="error"
          title="Couldn't load the memory"
          meta={timeline.error.message}
          action={
            <Button variant="outline" size="sm" onClick={() => void timeline.refetch()}>
              Retry
            </Button>
          }
        />
      </div>
    ) : (
      <SkeletonRows rows={6} label="Loading memory" className="p-5" />
    );
  } else if (!timeline.data.entries.length) {
    content = (
      <div className="grid flex-1 place-items-center p-6">
        <EmptyState
          icon={Brain}
          title="No memory yet"
          description="The agent writes whatever it wants to remember for future runs."
        />
      </div>
    );
  } else {
    const { entries, display_path } = timeline.data;
    const live = entries.find((entry) => entry.revision_id === null);
    const archived =
      selectedId === liveId ? undefined : entries.find((entry) => entry.revision_id === selectedId);
    content = (
      <MasterDetail
        listLabel="Memory versions"
        toolbar={
          <span className="type-meta text-muted">
            {entries.length} version{entries.length === 1 ? "" : "s"}
          </span>
        }
        list={entries.map((entry) => (
          <MemoryVersionRow
            key={memoryVersionId(entry)}
            entry={entry}
            selected={archived ? entry === archived : entry.revision_id === null}
            meta={versionMeta(entry)}
            onSelect={() => setSelectedId(memoryVersionId(entry))}
          />
        ))}
        detail={
          archived ? (
            <MemoryVersionView
              key={memoryVersionId(archived)}
              entry={archived}
              actions={
                <MemoryStepButton
                  entry={archived}
                  onOpen={({ runId, call }) => openRunStep({ guildId, agentId, runId, call })}
                />
              }
            />
          ) : (
            <LiveMemory
              agentId={agentId}
              guildId={guildId}
              displayPath={display_path}
              entry={live}
              draft={draft}
              onDraft={setDraft}
            />
          )
        }
      />
    );
  }

  return (
    <>
      {content}
      <ConfirmDialog
        kind="destructive"
        open={blocker.status === "blocked"}
        onOpenChange={(openDialog) => !openDialog && blocker.reset?.()}
        title="Leave without saving?"
        description="Unsaved changes to the memory are lost."
        confirmLabel="Discard changes"
        cancelLabel="Keep editing"
        onConfirm={() => blocker.proceed?.()}
      />
    </>
  );
}

type LiveMemoryProps = {
  agentId: string;
  guildId: string;
  /** The memory's display path, for who changed it last. */
  displayPath: string;
  /** The live version in the timeline. */
  entry: MemoryVersion | undefined;
  draft: MemoryDraft;
  /** Sets the draft; an update reads the draft as it stands. */
  onDraft: Dispatch<SetStateAction<MemoryDraft>>;
};

/** The live memory in an editor, with who changed it last and the run step that did it. */
function LiveMemory({ agentId, guildId, displayPath, entry, draft, onDraft }: LiveMemoryProps) {
  const file = useLiveMemory(agentId);
  const save = useSaveMemory(agentId);
  const live: MemoryFile = file.data ?? { content: "" };
  const base = memoryDraftBase(draft, live);

  const saveDraft = (toSave: MemoryDraft) =>
    save.mutate(memoryDraftSaveInput(toSave, live), {
      onSuccess: (saved) => {
        onDraft((current) => memoryDraftAfterSave(current, saved));
        toast({ kind: "success", title: "Memory saved" });
      },
      onError: (error) => {
        if (error instanceof ApiError && error.status === 409) {
          onDraft(conflictMemoryDraft);
          void file.refetch();
          return;
        }
        toast({
          kind: "error",
          title: "Couldn't save the memory",
          description: error.message,
        });
      },
    });

  const overwrite = () => {
    const repinned = repinMemoryDraft(draft, live);
    onDraft(repinned);
    saveDraft(repinned);
  };

  return (
    <>
      <DetailHeader title={entry ? `Memory ${memoryVersionName(entry)}` : "Memory"} />
      <p className="text-sm text-fg-2">{memoryHint}</p>
      <LatestChange displayPath={displayPath} guildId={guildId} />
      {draft.kind === "dirty" && draft.conflict ? (
        <Banner
          tone="warning"
          title="The memory changed while you were editing"
          action={
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" size="sm" onClick={() => onDraft(cleanMemoryDraft)}>
                Load latest (discard my draft)
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={save.isPending || file.isFetching}
                onClick={overwrite}
              >
                Overwrite with my draft
              </Button>
            </div>
          }
        >
          Your draft is kept. It was based on {versionLabel(base)}; the live memory is{" "}
          {versionLabel(live)}.
        </Banner>
      ) : memoryDraftIsBehind(draft, live) ? (
        <Banner tone="info" title={`A newer version, ${versionLabel(live)}, was saved`}>
          Your draft is still based on {versionLabel(base)}.
        </Banner>
      ) : null}
      {file.isPending ? (
        <SkeletonRows rows={6} label="Loading the memory" />
      ) : file.isError ? (
        <Banner tone="error" title="Couldn't read the memory" meta={file.error.message} />
      ) : (
        <PromptEditor
          className="min-h-80 flex-1"
          label="Memory"
          emptyText="The memory is empty."
          placeholder="Write in markdown…"
          defaultMode="preview"
          sourceKey={displayPath}
          value={memoryDraftText(draft, live)}
          savedValue={base.content}
          onChange={(text) => onDraft((current) => editMemoryDraft(current, text, live))}
          onDiscard={() => onDraft(cleanMemoryDraft)}
          onSave={() => saveDraft(draft)}
          {...(base.version !== undefined ? { revision: base.version } : {})}
          saving={save.isPending}
        />
      )}
    </>
  );
}

/** A memory version as the editor names it, such as `v3`. */
function versionLabel(file: MemoryFile): string {
  return file.version === undefined ? "the live version" : `v${file.version}`;
}
