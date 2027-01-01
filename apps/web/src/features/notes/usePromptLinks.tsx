import { useMemo, useRef, useState } from "react";
import type { InsertKind } from "@guildsrun/ui";
import { useAgentEmbeddableNotes } from "../../api/queries/notes";
import { useCollections } from "../../api/queries/tables";
import type { EmbeddableNotes } from "../../api/types/notes";
import { useIdentity } from "../../app/identity";
import { EmbedPreview } from "./EmbedPreview";
import { embedIsBroken } from "./embeds";
import { InsertPicker } from "./InsertPicker";

type NoteSource = { data: EmbeddableNotes | undefined; error: Error | null };

/** A prompt's picker and previews share the same view of the available notes and tables. */
export function usePromptLinks(
  notes: NoteSource,
  serverBroken: readonly string[] = [],
  exclude?: string,
) {
  const { org } = useIdentity();
  const collections = useCollections();
  const [picking, setPicking] = useState<InsertKind | null>(null);
  const resolvePick = useRef<((markup: string | null) => void) | null>(null);
  const [previewPath, setPreviewPath] = useState<string | null>(null);
  const choices = useMemo(
    () =>
      notes.data?.kind === "list" && exclude
        ? { ...notes.data, notes: notes.data.notes.filter((note) => note.display_path !== exclude) }
        : notes.data,
    [notes.data, exclude],
  );
  const source = {
    notes: notes.data,
    notesError: notes.error,
    collections: collections.data,
    collectionsError: collections.error,
    orgId: org.id,
  };
  const preview = {
    onOpenEmbed: setPreviewPath,
    isBrokenEmbed: (path: string) => embedIsBroken(path, { ...source, serverBroken }),
  };
  const editor = {
    ...preview,
    onPickInsert: (kind: InsertKind) =>
      new Promise<string | null>((resolve) => {
        resolvePick.current = resolve;
        setPicking(kind);
      }),
  };
  const dialogs = (
    <>
      <InsertPicker
        {...source}
        kind={picking}
        notes={choices}
        onPick={(markup) => {
          setPicking(null);
          resolvePick.current?.(markup);
          resolvePick.current = null;
        }}
      />
      <EmbedPreview {...source} path={previewPath} onClose={() => setPreviewPath(null)} />
    </>
  );
  return { editor, preview, dialogs };
}

/** Prompts and routine instructions use the waking agent's note permissions. */
export function useAgentLinks(agentId: string, serverBroken?: readonly string[]) {
  const notes = useAgentEmbeddableNotes(agentId);
  return usePromptLinks(notes, serverBroken);
}
