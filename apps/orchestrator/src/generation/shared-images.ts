import { ArtifactError } from "../artifacts/errors.js";
import { mimeForName, type ArtifactFiles } from "../artifacts/files.js";
import { fileReferences } from "../artifacts/references.js";
import type { ArtifactActor } from "../artifacts/types.js";
import { AttachmentError, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS_PER_MESSAGE, sanitizeFilename, sniffImage } from "../attachments/index.js";
import type { MessageRow } from "../db/runs.js";
import type { AttachmentRef } from "../db/schema/index.js";

/** A generation reads each image once, under its agent's current file permissions. */
export type SharedImages = Map<string, { seq: number; ref: AttachmentRef; bytes: Buffer }>;

async function readImage(files: ArtifactFiles, actor: ArtifactActor, path: string) {
  try {
    const row = await files.loadFile(actor, path);
    if (!row.bytes || row.bytes > MAX_ATTACHMENT_BYTES) return null;
    if (!row.mime?.startsWith("image/") && !mimeForName(row.key).startsWith("image/")) return null;
    const bytes = await files.readBytes(row);
    const ref = { ...sniffImage(bytes), id: row.id, filename: sanitizeFilename(row.key) };
    return { ref, bytes };
  } catch (error) {
    // Removed, unreadable and unsupported files remain ordinary text references.
    if ((error instanceof ArtifactError && error.status < 500) || error instanceof AttachmentError) return null;
    throw error;
  }
}

/** Prefer the newest references. Bound both lookups and resident image bytes even in long sessions. */
export async function resolveSharedImages(
  files: ArtifactFiles,
  actor: ArtifactActor,
  rows: readonly MessageRow[],
): Promise<SharedImages> {
  const images: SharedImages = new Map();
  const seen = new Set<string>();
  for (const { seq, payload, metadata } of rows.toReversed()) {
    if (payload.role !== "user") continue;
    const paths = metadata.source === "ui" ? fileReferences(payload.content) : metadata.file_references ?? [];
    let room = MAX_ATTACHMENTS_PER_MESSAGE - (metadata.attachments?.length ?? 0);
    for (const path of paths) {
      if (images.size >= MAX_ATTACHMENTS_PER_MESSAGE || seen.size >= 32) return images;
      if (!room || seen.has(path)) continue;
      seen.add(path);
      const image = await readImage(files, actor, path);
      if (image) {
        images.set(image.ref.id, { seq, ...image });
        room--;
      }
    }
  }
  return images;
}

/** Add transient references only to the model's copy of the history. */
export function withSharedImages(rows: MessageRow[], images?: SharedImages): MessageRow[] {
  if (!images?.size) return rows;
  return rows.map((row) => {
    const extra = [...images.values()].filter((image) => image.seq === row.seq).map((image) => image.ref);
    if (!extra.length) return row;
    const attachments = [...(row.metadata.attachments ?? []), ...extra];
    return { ...row, metadata: { ...row.metadata, attachments } };
  });
}
