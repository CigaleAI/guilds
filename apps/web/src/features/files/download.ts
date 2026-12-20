import { toast } from "@guildsrun/ui";
import { api } from "../../api/client";
import { downloadFile, fileBlob, saveBlob } from "../../api/files";
import type { StoredFile } from "../../api/types/files";

/** How a download ended: the browser has the file to save, or the reason it does not. */
export type FileDownload = { kind: "saved" } | { kind: "failed"; reason: string };

/** Hands a file's bytes to the browser to save under its name, and says whether it could. */
export async function attemptFileDownload(id: string, name: string): Promise<FileDownload> {
  try {
    await downloadFile(id, name);
    return { kind: "saved" };
  } catch (error) {
    return { kind: "failed", reason: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Saves the shared file a display path names: finds it among the files of the organisation the
 * operator reads, then hands its bytes to the browser. Fails, saying so, when no such file is
 * among them.
 */
export async function attemptLinkedFileDownload(displayPath: string): Promise<FileDownload> {
  let files: StoredFile[];
  try {
    files = await api<StoredFile[]>("/api/org/files");
  } catch (error) {
    return { kind: "failed", reason: error instanceof Error ? error.message : String(error) };
  }
  const file = files.find((item) => item.display_path === displayPath);
  if (!file) {
    return { kind: "failed", reason: `No file you can read is at ${displayPath}.` };
  }
  return attemptFileDownload(file.id, file.name);
}

/** Downloads the shared file a link in a message names, and says so when it cannot. */
export function downloadLinkedFile(displayPath: string): void {
  void attemptLinkedFileDownload(displayPath).then((outcome) => {
    if (outcome.kind === "failed") {
      toast({ kind: "error", title: "Couldn't download the file", description: outcome.reason });
    }
  });
}

class ArchiveSizeError extends Error {}

/** Prepare a single archive so the browser only needs to accept one download. */
export async function downloadSelection(files: readonly StoredFile[]) {
  if (files.length === 1 && files[0]) return downloadFile(files[0].id, files[0].name);
  const { zipSync } = await import("fflate");
  const entries: Record<string, Uint8Array> = Object.create(null);
  let total = 0;
  for (const file of files) {
    const limit = 256 * 1024 * 1024;
    if (total + file.bytes > limit)
      throw new ArchiveSizeError("Choose files totaling up to 256 MB per ZIP.");
    const blob = await fileBlob(file.id);
    total += blob.size;
    if (total > limit) throw new ArchiveSizeError("Choose files totaling up to 256 MB per ZIP.");
    const base = file.name.replace(/[\\/:]/g, "_").replace(/^\.+$/, "file");
    let name = base;
    for (let i = 2; Object.hasOwn(entries, name); i++) name = `${i}-${base}`;
    entries[name] = new Uint8Array(await blob.arrayBuffer());
  }
  saveBlob(new Blob([zipSync(entries, { level: 0 })], { type: "application/zip" }), "files.zip");
}
