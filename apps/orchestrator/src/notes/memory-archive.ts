/**
 * An agent's Memory archive: the Memory a write replaces is kept in the agent's archive folder
 * under a header that says when it was current and what replaced it, and only the newest
 * `MEMORY_ARCHIVE_KEEP` archived Memories stay.
 */
import { readdirSync, statSync, unlinkSync } from "node:fs";
import path from "node:path";
import { archiveFilename, archiveHeader, MEMORY_ARCHIVE_KEEP, MEMORY_DIR, MEMORY_FILE } from "../memory/index.js";
import { isDir, resolved, statIfFile, writeFileRestoringOnFailure } from "./paths.js";
import type { MemoryWriter } from "./store.js";

/**
 * Archives `previous`, the agent's live Memory that `writer` replaces at `now`, current since its
 * file last changed, then prunes the archive. Returns the archived file's name.
 */
export function archiveMemory(agent: string, previous: string, writer: MemoryWriter, now: Date): string {
  const started = statSync(path.join(agent, MEMORY_FILE)).mtime;
  const archivedName = archiveFilename(now, writer.source);
  const archivePath = path.join(agent, MEMORY_DIR, archivedName);
  const header = archiveHeader({ started, ended: now, replacedBy: writer.replacedBy });
  writeFileRestoringOnFailure(archivePath, `${header}\n${previous}`);
  pruneMemoryArchive(agent);
  return archivedName;
}

/** Deletes the agent's oldest archived Memories beyond the newest `MEMORY_ARCHIVE_KEEP`. */
function pruneMemoryArchive(agent: string): void {
  const root = resolved(path.join(agent, MEMORY_DIR));
  if (!isDir(root)) {
    return;
  }
  const files = readdirSync(root)
    .map((name) => path.join(root, name))
    .filter((child) => statIfFile(child) && path.extname(child) === ".md")
    .sort();
  for (const old of files.slice(0, Math.max(0, files.length - MEMORY_ARCHIVE_KEEP))) {
    unlinkSync(old);
  }
}
