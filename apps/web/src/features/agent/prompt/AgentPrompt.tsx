import { useAgentLinks } from "../../notes/usePromptLinks";
import { useBlocker, useParams } from "@tanstack/react-router";
import { History, RotateCcw } from "lucide-react";
import { useMemo, useState, type Dispatch, type SetStateAction } from "react";
import { ApiError } from "../../../api/client";
import {
  useAgentPrompt,
  useEmbedStatus,
  useSavePrompt,
} from "../../../api/queries/notes";
import type { PromptFile, PromptInput, PromptRevision } from "../../../api/types/notes";
import { messageTime } from "../../../app/format";
import {
  Button,
  DiffView,
  diffLines,
  embedLabel,
  Markdown,
  PromptEditor,
  Segmented,
  Select,
  Banner,
  SkeletonRows,
  ConfirmDialog,
  toast,
  Icon,
} from "@guildsrun/ui";
import type { PromptEditorMode } from "@guildsrun/ui";
import { promptDraftAfterSave, promptEdit, type PromptDraft } from "./promptContext";
import { LatestChange } from "../../notes/LatestChange";

const currentVersion = "current";

/** How a past version reads: its text, or its changes up to the live version. */
type PastView = "text" | "changes";

/** A save of the Prompt that failed and was reported; it rejects a dialog's confirm so it stays open. */
class PromptNotSaved extends Error {
  constructor() {
    super("The Prompt was not saved");
    this.name = "PromptNotSaved";
  }
}

/** A save of the Prompt's text, over the version it started from when it knows one. */
function promptInput(content: string, expected: number | undefined): PromptInput {
  return { content, ...(expected !== undefined ? { expected_version: expected } : {}) };
}

type PromptIntroProps = { versioned: boolean };

/** What the Prompt is, how its embeds and links reach a run, and that saving keeps the version it replaces. */
function PromptIntro({ versioned }: PromptIntroProps) {
  return (
    <p className="text-sm text-fg-2">
      The agent's standing purpose, sent in its system prompt on every run. Notes and tables
      embedded with <code className="font-mono text-xs">![[…]]</code> are added when a run starts; a
      note referenced with <code className="font-mono text-xs">[[…]]</code> is read by the agent
      when it needs it.
      {versioned ? " Saving keeps the previous version, so it can be restored." : null}
    </p>
  );
}

type BrokenEmbedsProps = { paths: readonly string[] };

/** The embeds the server found the agent cannot reach; nothing while it reaches them all. */
function BrokenEmbeds({ paths }: BrokenEmbedsProps) {
  if (!paths.length) return null;
  return (
    <Banner tone="warning" title="The Prompt embeds files this agent can't reach">
      {paths.map((path) => embedLabel(path)).join(", ")}. Each run gets a line saying the file is
      not reachable in its place. Fix or remove {paths.length === 1 ? "the link" : "the links"}, or
      give the agent access.
    </Banner>
  );
}

type PromptConflictProps = {
  /** The version saved while the operator was editing. */
  version: number | undefined;
  saved: string;
  value: string;
  onKeepMine: () => void;
  onUseTheirs: () => void;
};

/** A version saved during the edit: keep the operator's text over it or take it, after comparing the two. */
function PromptConflict({ version, saved, value, onKeepMine, onUseTheirs }: PromptConflictProps) {
  const [compared, setCompared] = useState(false);
  return (
    <>
      <Banner
        tone="warning"
        title={`v${version} was saved while you were editing`}
        action={
          <div className="flex flex-wrap gap-1.5">
            <Button variant="outline" size="sm" onClick={() => setCompared(!compared)}>
              {compared ? "Hide changes" : "Compare"}
            </Button>
            <Button variant="outline" size="sm" onClick={onKeepMine}>
              Keep mine
            </Button>
            <Button variant="ghost" size="sm" onClick={onUseTheirs}>
              Use theirs
            </Button>
          </div>
        }
      >
        Keep your text to save it over theirs, or use theirs and drop your edits.
      </Banner>
      {compared ? (
        <div className="max-h-80 shrink-0 overflow-y-auto">
          <DiffView lines={diffLines(saved, value)} title={`prompt · v${version} → your edits`} />
        </div>
      ) : null}
    </>
  );
}

type PromptVersionsProps = {
  prompt: PromptFile;
  guildId: string;
  /** The past version open; null for the live one. */
  viewing: number | null;
  past: PromptRevision | undefined;
  pastView: PastView;
  onView: (version: number | null) => void;
  onPastView: (view: PastView) => void;
  onRestore: (revision: PromptRevision) => void;
};

/** The version picker; beside it, how a past version reads and restoring it, or the live Prompt's latest change. */
function PromptVersions({
  prompt,
  guildId,
  viewing,
  past,
  pastView,
  onView,
  onPastView,
  onRestore,
}: PromptVersionsProps) {
  return (
    <div className="flex flex-wrap items-end gap-2.5">
      <Select
        tone="surface"
        className="w-72"
        label="Version"
        value={viewing === null ? currentVersion : String(viewing)}
        onValueChange={(next) => onView(next === currentVersion ? null : Number(next))}
        options={[
          { value: currentVersion, label: `v${prompt.version} · live` },
          ...(prompt.revisions ?? []).map((revision) => ({
            value: String(revision.version),
            label: `v${revision.version} · ${messageTime(revision.replaced_at)}`,
            ...(revision.replaced_by_name
              ? { description: `replaced by ${revision.replaced_by_name}` }
              : {}),
          })),
        ]}
      />
      {past ? (
        <>
          <Segmented
            label="Show"
            value={pastView}
            onValueChange={onPastView}
            options={[
              { value: "text", label: "Text" },
              { value: "changes", label: "Compare with live" },
            ]}
          />
          <span className="flex-1" />
          <Button variant="outline" onClick={() => onRestore(past)}>
            <Icon icon={RotateCcw} size={14} />
            Restore v{past.version}
          </Button>
        </>
      ) : prompt.display_path ? (
        <LatestChange
          className="min-w-0 flex-1"
          displayPath={prompt.display_path}
          guildId={guildId}
        />
      ) : null}
    </div>
  );
}

type PastVersionProps = {
  past: PromptRevision;
  view: PastView;
  saved: string;
  liveVersion: number | undefined;
  onOpenEmbed: (path: string) => void;
  isBrokenEmbed: (path: string) => boolean;
};

/** A past version, as its text or as its changes up to the live version. */
function PastVersion({
  past,
  view,
  saved,
  liveVersion,
  onOpenEmbed,
  isBrokenEmbed,
}: PastVersionProps) {
  if (view === "changes") {
    return (
      <div className="min-h-80 flex-1 overflow-y-auto">
        <DiffView
          lines={diffLines(past.content, saved)}
          title={`prompt · v${past.version} → v${liveVersion}`}
        />
      </div>
    );
  }
  return (
    <div className="min-h-80 flex-1 overflow-y-auto rounded-lg bg-paper px-4 py-3">
      {past.content.trim() ? (
        <Markdown onOpenEmbed={onOpenEmbed} isBrokenEmbed={isBrokenEmbed}>
          {past.content}
        </Markdown>
      ) : (
        <p className="text-sm text-muted">This version was empty.</p>
      )}
    </div>
  );
}

type NoEarlierVersionsProps = { prompt: PromptFile };

/** That earlier versions come with the next save, for a versioned Prompt that has none yet. */
function NoEarlierVersions({ prompt }: NoEarlierVersionsProps) {
  if (prompt.version === undefined || (prompt.revisions ?? []).length > 0) return null;
  return (
    <p className="flex items-center gap-1.5 text-xs text-muted">
      <Icon icon={History} size={14} />
      Earlier versions appear here once the Prompt is saved again.
    </p>
  );
}

type RestoreVersionDialogProps = {
  revision: PromptRevision | null;
  liveVersion: number | undefined;
  onClose: () => void;
  onRestore: (revision: PromptRevision) => Promise<void>;
};

/** Restoring a past version as the live Prompt's next version; a failed save keeps it open. */
function RestoreVersionDialog({
  revision,
  liveVersion,
  onClose,
  onRestore,
}: RestoreVersionDialogProps) {
  return (
    <ConfirmDialog
      open={revision !== null}
      onOpenChange={(open) => !open && onClose()}
      title={revision ? `Restore v${revision.version}?` : ""}
      description={`Its text becomes the live Prompt as a new version, v${(liveVersion ?? 0) + 1}. v${liveVersion} stays in the version list.`}
      confirmLabel="Restore"
      onConfirm={() => (revision ? onRestore(revision) : undefined)}
    />
  );
}

/** The agent's Prompt tab: its Prompt, filling the inspector. */
export function AgentPrompt() {
  const { guildId, agentId } = useParams({ from: "/guilds/$guildId/agents/$agentId" });
  const [draft, setDraft] = useState<PromptDraft | null>(null);
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-7 py-6">
      <div className="mx-auto flex min-h-0 w-full max-w-240 flex-1 flex-col gap-4">
        <AgentPromptEditor guildId={guildId} agentId={agentId} draft={draft} onDraftChange={setDraft} />
      </div>
    </div>
  );
}

type AgentPromptEditorProps = {
  guildId: string;
  agentId: string;
  /** What the operator is writing; null while the editor shows the saved Prompt. */
  draft: PromptDraft | null;
  onDraftChange: Dispatch<SetStateAction<PromptDraft | null>>;
  /** The view the editor opens in; Preview unless given. */
  defaultMode?: PromptEditorMode;
};

/**
 * The agent's Prompt: the part of its system prompt an operator writes. Saving keeps the previous
 * version; any earlier version can be read, compared with the live one, and restored. Its blocks
 * stack in the flex column that holds it, and the editor takes the height left.
 */
export function AgentPromptEditor({
  guildId,
  agentId,
  draft,
  onDraftChange: setDraft,
  defaultMode = "preview",
}: AgentPromptEditorProps) {
  const prompt = useAgentPrompt(agentId);
  const save = useSavePrompt(agentId, guildId);
  const embedStatus = useEmbedStatus(guildId);

  const [viewing, setViewing] = useState<number | null>(null);
  const [pastView, setPastView] = useState<PastView>("text");
  const [restoring, setRestoring] = useState<PromptRevision | null>(null);

  const { saved, value, dirty, conflict } = promptEdit(draft, prompt.data);

  const blocker = useBlocker({
    shouldBlockFn: () => dirty,
    enableBeforeUnload: () => dirty,
    withResolver: true,
  });

  const serverBroken = useMemo(
    () => embedStatus.data?.agents.find((agent) => agent.id === agentId)?.broken_embeds ?? [],
    [embedStatus.data, agentId],
  );
  const links = useAgentLinks(agentId, serverBroken);

  /** Tells why the Prompt did not save: someone saved it meanwhile, or the error it failed with. */
  const reportSaveFailure = (error: Error) => {
    if (error instanceof ApiError && error.status === 409) {
      void prompt.refetch();
      toast({
        kind: "warning",
        title: "Someone saved the Prompt while you were editing",
        description: "Your text is kept. Compare it with theirs before saving.",
      });
    } else {
      toast({
        kind: "error",
        title: "Couldn't save the Prompt",
        description: error.message,
      });
    }
  };

  /**
   * Saves the Prompt's text over the version it started from: the saved file, or `null` when the
   * save failed and the operator was told why.
   */
  const savePrompt = async (
    content: string,
    expected: number | undefined,
  ): Promise<PromptFile | null> => {
    try {
      return await save.mutateAsync(promptInput(content, expected));
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      reportSaveFailure(error);
      return null;
    }
  };

  const onSave = () => {
    if (!prompt.data) return;
    void savePrompt(value, draft?.base ?? prompt.data.version).then((next) => {
      if (!next) return;
      setDraft((current) => promptDraftAfterSave(current, value, next));
      toast({
        kind: "success",
        title: next.version ? `Prompt saved as v${next.version}` : "Prompt saved",
      });
    });
  };

  /** Restores a past version as the live Prompt; a failed save rejects, so the dialog stays open. */
  const restore = async (revision: PromptRevision, expected: number | undefined) => {
    const next = await savePrompt(revision.content, expected);
    if (!next) throw new PromptNotSaved();
    setViewing(null);
    setRestoring(null);
    toast({ kind: "success", title: `Restored as v${next.version ?? ""}` });
  };

  if (prompt.isPending) return <SkeletonRows rows={8} label="Loading the Prompt" />;
  if (prompt.isError) {
    return (
      <Banner
        tone="error"
        title="Couldn't load the Prompt"
        meta={prompt.error.message}
        action={
          <Button variant="outline" size="sm" onClick={() => void prompt.refetch()}>
            Retry
          </Button>
        }
      />
    );
  }

  const current = prompt.data;
  const past =
    viewing === null
      ? undefined
      : current.revisions?.find((revision) => revision.version === viewing);
  const versioned = current.version !== undefined;

  return (
    <>
      <PromptIntro versioned={versioned} />
      <BrokenEmbeds paths={serverBroken} />

      {conflict ? (
        <PromptConflict
          version={current.version}
          saved={saved}
          value={value}
          onKeepMine={() => setDraft({ text: value, base: current.version })}
          onUseTheirs={() => setDraft(null)}
        />
      ) : null}

      {versioned ? (
        <PromptVersions
          prompt={current}
          guildId={guildId}
          viewing={viewing}
          past={past}
          pastView={pastView}
          onView={(next) => {
            setViewing(next);
            setPastView("text");
          }}
          onPastView={setPastView}
          onRestore={setRestoring}
        />
      ) : null}

      {past ? (
        <PastVersion
          past={past}
          view={pastView}
          saved={saved}
          liveVersion={current.version}
          {...links.preview}
        />
      ) : (
        <PromptEditor
          className="min-h-80 flex-1"
          value={value}
          savedValue={saved}
          onChange={(text) =>
            setDraft((previous) => ({ text, base: previous?.base ?? current.version }))
          }
          onSave={onSave}
          onDiscard={() => setDraft(null)}
          {...(current.version !== undefined ? { revision: current.version } : {})}
          saving={save.isPending}
          {...links.editor}
          defaultMode={defaultMode}
        />
      )}

      <NoEarlierVersions prompt={current} />

      {links.dialogs}
      <RestoreVersionDialog
        revision={restoring}
        liveVersion={current.version}
        onClose={() => setRestoring(null)}
        onRestore={(revision) => restore(revision, current.version)}
      />
      <ConfirmDialog
        open={blocker.status === "blocked"}
        onOpenChange={(open) => !open && blocker.reset?.()}
        kind="destructive"
        title="Leave without saving?"
        description="Your changes to the Prompt are lost."
        confirmLabel="Discard changes"
        cancelLabel="Keep editing"
        onConfirm={() => blocker.proceed?.()}
      />
    </>
  );
}
