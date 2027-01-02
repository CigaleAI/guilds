import { History, RotateCcw } from "lucide-react";
import { useState, type ReactNode } from "react";
import {
  Banner,
  Button,
  ConfirmDialog,
  DiffView,
  diffLines,
  Icon,
  Markdown,
  Segmented,
  Select,
} from "@guildsrun/ui";
import { messageTime } from "./format";
import type { TextRevision } from "./versionedText";

const currentVersion = "current";

/** How a past version reads: its text, or its changes up to the live version. */
export type PastView = "text" | "changes";

type VersionConflictProps = {
  /** What the text is, in a diff's title: "prompt", "spec". */
  what: string;
  /** The version saved while the operator was editing. */
  version: number | undefined;
  saved: string;
  value: string;
  onKeepMine: () => void;
  onUseTheirs: () => void;
};

/** A version saved during the edit: keep the operator's text over it or take it, after comparing the two. */
export function VersionConflict({
  what,
  version,
  saved,
  value,
  onKeepMine,
  onUseTheirs,
}: VersionConflictProps) {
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
          <DiffView lines={diffLines(saved, value)} title={`${what} · v${version} → your edits`} />
        </div>
      ) : null}
    </>
  );
}

type VersionPickerProps = {
  liveVersion: number;
  /** The replaced versions, newest first. */
  revisions: readonly TextRevision[];
  /** The past version open; null for the live one. */
  viewing: number | null;
  pastView: PastView;
  onView: (version: number | null) => void;
  onPastView: (view: PastView) => void;
  onRestore: (revision: TextRevision) => void;
  /** Beside the picker while the live version is open, such as its latest change. */
  children?: ReactNode;
};

/** The version picker; beside it, how a past version reads and restoring it, or what the live version shows there. */
export function VersionPicker({
  liveVersion,
  revisions,
  viewing,
  pastView,
  onView,
  onPastView,
  onRestore,
  children,
}: VersionPickerProps) {
  const past = viewing === null ? undefined : revisions.find((one) => one.version === viewing);
  return (
    <div className="flex flex-wrap items-end gap-2.5">
      <Select
        tone="surface"
        className="w-72"
        label="Version"
        value={viewing === null ? currentVersion : String(viewing)}
        onValueChange={(next) => onView(next === currentVersion ? null : Number(next))}
        options={[
          { value: currentVersion, label: `v${liveVersion} · live` },
          ...revisions.map((revision) => ({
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
      ) : (
        children
      )}
    </div>
  );
}

type PastVersionProps = {
  /** What the text is, in a diff's title: "prompt", "spec". */
  what: string;
  past: TextRevision;
  view: PastView;
  saved: string;
  liveVersion: number | undefined;
  onOpenEmbed?: (path: string) => void;
  isBrokenEmbed?: (path: string) => boolean;
};

/** A past version, as its text or as its changes up to the live version. */
export function PastVersion({
  what,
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
          title={`${what} · v${past.version} → v${liveVersion}`}
        />
      </div>
    );
  }
  return (
    <div className="min-h-80 flex-1 overflow-y-auto rounded-lg bg-paper px-4 py-3">
      {past.content.trim() ? (
        <Markdown
          {...(onOpenEmbed ? { onOpenEmbed } : {})}
          {...(isBrokenEmbed ? { isBrokenEmbed } : {})}
        >
          {past.content}
        </Markdown>
      ) : (
        <p className="text-sm text-muted">This version was empty.</p>
      )}
    </div>
  );
}

type NoEarlierVersionsProps = {
  /** The text as a sentence names it: "the Prompt", "the spec". */
  text: string;
};

/** That earlier versions come with the next save, for a versioned text that has none yet. */
export function NoEarlierVersions({ text }: NoEarlierVersionsProps) {
  return (
    <p className="flex items-center gap-1.5 text-xs text-muted">
      <Icon icon={History} size={14} />
      Earlier versions appear here once {text} is saved again.
    </p>
  );
}

type RestoreVersionDialogProps = {
  /** The text as a sentence names it: "Prompt", "spec". */
  what: string;
  revision: TextRevision | null;
  liveVersion: number | undefined;
  onClose: () => void;
  onRestore: (revision: TextRevision) => Promise<void>;
};

/** Restoring a past version as the live text's next version; a failed save keeps it open. */
export function RestoreVersionDialog({
  what,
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
      description={`Its text becomes the live ${what} as a new version, v${(liveVersion ?? 0) + 1}. v${liveVersion} stays in the version list.`}
      confirmLabel="Restore"
      onConfirm={() => (revision ? onRestore(revision) : undefined)}
    />
  );
}
