import { useAgentLinks } from "../../notes/usePromptLinks";
import { useBlocker, useParams } from "@tanstack/react-router";
import { useMemo, useState, type Dispatch, type SetStateAction } from "react";
import { ApiError } from "../../../api/client";
import {
  useAgentPrompt,
  useEmbedStatus,
  useSavePrompt,
} from "../../../api/queries/notes";
import type { PromptFile, PromptInput } from "../../../api/types/notes";
import {
  Button,
  embedLabel,
  PromptEditor,
  Banner,
  SkeletonRows,
  ConfirmDialog,
  toast,
} from "@guildsrun/ui";
import type { PromptEditorMode } from "@guildsrun/ui";
import {
  NoEarlierVersions,
  PastVersion,
  RestoreVersionDialog,
  VersionConflict,
  VersionPicker,
  type PastView,
} from "../../../app/TextVersions";
import {
  textDraftAfterSave,
  textEdit,
  type TextDraft,
  type TextRevision,
} from "../../../app/versionedText";
import { LatestChange } from "../../notes/LatestChange";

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

/** The agent's Prompt tab: its Prompt, filling the inspector. */
export function AgentPrompt() {
  const { guildId, agentId } = useParams({ from: "/guilds/$guildId/agents/$agentId" });
  const [draft, setDraft] = useState<TextDraft | null>(null);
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
  draft: TextDraft | null;
  onDraftChange: Dispatch<SetStateAction<TextDraft | null>>;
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
  const [restoring, setRestoring] = useState<TextRevision | null>(null);

  const { saved, value, dirty, conflict } = textEdit(draft, prompt.data);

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
      setDraft((current) => textDraftAfterSave(current, value, next));
      toast({
        kind: "success",
        title: next.version ? `Prompt saved as v${next.version}` : "Prompt saved",
      });
    });
  };

  /** Restores a past version as the live Prompt; a failed save rejects, so the dialog stays open. */
  const restore = async (revision: TextRevision, expected: number | undefined) => {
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
  const revisions = current.revisions ?? [];
  const past =
    viewing === null ? undefined : revisions.find((revision) => revision.version === viewing);
  const versioned = current.version !== undefined;

  return (
    <>
      <PromptIntro versioned={versioned} />
      <BrokenEmbeds paths={serverBroken} />

      {conflict ? (
        <VersionConflict
          what="prompt"
          version={current.version}
          saved={saved}
          value={value}
          onKeepMine={() => setDraft({ text: value, base: current.version })}
          onUseTheirs={() => setDraft(null)}
        />
      ) : null}

      {current.version !== undefined ? (
        <VersionPicker
          liveVersion={current.version}
          revisions={revisions}
          viewing={viewing}
          pastView={pastView}
          onView={(next) => {
            setViewing(next);
            setPastView("text");
          }}
          onPastView={setPastView}
          onRestore={setRestoring}
        >
          {current.display_path ? (
            <LatestChange
              className="min-w-0 flex-1"
              displayPath={current.display_path}
              guildId={guildId}
            />
          ) : null}
        </VersionPicker>
      ) : null}

      {past ? (
        <PastVersion
          what="prompt"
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

      {versioned && revisions.length === 0 ? <NoEarlierVersions text="the Prompt" /> : null}

      {links.dialogs}
      <RestoreVersionDialog
        what="Prompt"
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
