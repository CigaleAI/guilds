import { useBlocker } from "@tanstack/react-router";
import { useMemo, useState } from "react";
import { ApiError } from "../../api/client";
import { useSaveObjectiveSpec } from "../../api/queries/objectives";
import type { ObjectiveDetail } from "../../api/types/objectives";
import {
  NoEarlierVersions,
  PastVersion,
  RestoreVersionDialog,
  VersionConflict,
  VersionPicker,
  type PastView,
} from "../../app/TextVersions";
import {
  textDraftAfterSave,
  textEdit,
  type TextDraft,
  type TextRevision,
} from "../../app/versionedText";
import { ConfirmDialog, PromptEditor, toast } from "@guildsrun/ui";
import { ObjectiveSection } from "./ObjectiveSection";
import { byteLength, sizeAgainstLimit } from "./objectives";

/** A save of the spec that failed and was reported; it rejects a dialog's confirm so it stays open. */
class SpecNotSaved extends Error {
  constructor() {
    super("The spec was not saved");
    this.name = "SpecNotSaved";
  }
}

/** The replaced versions of an objective's spec, as the version picker lists them. */
export function specRevisions(objective: Pick<ObjectiveDetail, "revisions">): TextRevision[] {
  return objective.revisions.map((revision) => ({
    version: revision.version,
    content: revision.content,
    replaced_at: revision.replaced_at,
    replaced_by_name: revision.replaced_by.name,
  }));
}

type ObjectiveSpecProps = { objective: ObjectiveDetail };

/**
 * The spec: how the work will be done, one Markdown text. Saving writes the whole text from the
 * version the edit started at and keeps the version it replaces; when another write lands during
 * an edit the operator's text is kept and a banner offers to compare, keep theirs, or take the
 * other. Any earlier version can be read, compared with the live one, and restored.
 */
export function ObjectiveSpec({ objective }: ObjectiveSpecProps) {
  const key = { guild_id: objective.guild_id, id: objective.id };
  const save = useSaveObjectiveSpec(key);
  const [draft, setDraft] = useState<TextDraft | null>(null);
  const [viewing, setViewing] = useState<number | null>(null);
  const [pastView, setPastView] = useState<PastView>("text");
  const [restoring, setRestoring] = useState<TextRevision | null>(null);

  const live = { content: objective.spec, version: objective.spec_version };
  const { saved, value, dirty, conflict } = textEdit(draft, live);
  const revisions = useMemo(() => specRevisions(objective), [objective]);
  const past = viewing === null ? undefined : revisions.find((one) => one.version === viewing);

  const blocker = useBlocker({
    shouldBlockFn: () => dirty,
    enableBeforeUnload: () => dirty,
    withResolver: true,
  });

  /**
   * Saves the whole spec over the version it was made from: the objective as saved, or `null` when
   * the save was refused and the operator was told why. A refusal for size carries the limit and
   * both sizes.
   */
  const saveSpec = async (content: string, expected: number): Promise<ObjectiveDetail | null> => {
    try {
      return await save.mutateAsync({ content, expected_version: expected });
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      const stale = error instanceof ApiError && error.status === 409;
      toast(
        stale
          ? {
              kind: "warning",
              title: "The spec was written while you were editing",
              description: "Your text is kept. Compare it with theirs before saving.",
            }
          : { kind: "error", title: "Couldn't save the spec", description: error.message },
      );
      return null;
    }
  };

  const onSave = () =>
    void saveSpec(value, draft?.base ?? objective.spec_version).then((next) => {
      if (!next) return;
      setDraft((current) =>
        textDraftAfterSave(current, value, { content: next.spec, version: next.spec_version }),
      );
      toast({ kind: "success", title: `Spec saved as v${next.spec_version}` });
    });

  /** Restores a past version as the live spec; a failed save rejects, so the dialog stays open. */
  const restore = async (revision: TextRevision) => {
    const next = await saveSpec(revision.content, objective.spec_version);
    if (!next) throw new SpecNotSaved();
    setViewing(null);
    setRestoring(null);
    toast({ kind: "success", title: `Restored as v${next.spec_version}` });
  };

  return (
    <ObjectiveSection
      title="Spec"
      size={sizeAgainstLimit(byteLength(value), objective.limits.spec_bytes)}
    >
      {conflict ? (
        <VersionConflict
          what="spec"
          version={objective.spec_version}
          saved={saved}
          value={value}
          onKeepMine={() => setDraft({ text: value, base: objective.spec_version })}
          onUseTheirs={() => setDraft(null)}
        />
      ) : null}
      <VersionPicker
        liveVersion={objective.spec_version}
        revisions={revisions}
        viewing={viewing}
        pastView={pastView}
        onView={(next) => {
          setViewing(next);
          setPastView("text");
        }}
        onPastView={setPastView}
        onRestore={setRestoring}
      />
      {past ? (
        <PastVersion
          what="spec"
          past={past}
          view={pastView}
          saved={saved}
          liveVersion={objective.spec_version}
        />
      ) : (
        <PromptEditor
          className="min-h-80"
          label="Spec"
          emptyText="No spec yet. It says how the work will be done."
          placeholder="How the work will be done, in Markdown"
          value={value}
          savedValue={saved}
          onChange={(text) =>
            setDraft((previous) => ({ text, base: previous?.base ?? objective.spec_version }))
          }
          onSave={onSave}
          onDiscard={() => setDraft(null)}
          revision={objective.spec_version}
          saving={save.isPending}
        />
      )}
      {revisions.length === 0 ? <NoEarlierVersions text="the spec" /> : null}
      <RestoreVersionDialog
        what="spec"
        revision={restoring}
        liveVersion={objective.spec_version}
        onClose={() => setRestoring(null)}
        onRestore={restore}
      />
      <ConfirmDialog
        open={blocker.status === "blocked"}
        onOpenChange={(open) => !open && blocker.reset?.()}
        kind="destructive"
        title="Leave without saving?"
        description="Your changes to the spec are lost."
        confirmLabel="Discard changes"
        cancelLabel="Keep editing"
        onConfirm={() => blocker.proceed?.()}
      />
    </ObjectiveSection>
  );
}
