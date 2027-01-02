import type { SharedImages } from "./shared-images.js";
import type { AttachmentService } from "../attachments/store.js";
import { AttachmentError, MAX_ATTACHMENT_BYTES } from "../attachments/types.js";
import type { MessageRow } from "../db/runs.js";
import type { AttachmentRef } from "../db/schema/index.js";
import { rm } from "node:fs/promises";
import { AgentFileError, AgentFiles, readAgentFile, writeAgentFile, type WorkspaceDir } from "../lib/agent-file.js";

/** What a turn of the harness reads: the run's system prompt, and the messages that opened the generation. */
export type HarnessTurnPrompt = { system: string; prompt: string };

/** The rows that open the generation: the user messages added since the run's last reply. */
function openingRows(rows: MessageRow[]): MessageRow[] {
  const lastReply = rows.findLastIndex(
    (row) => row.payload.role === "assistant" || row.payload.role === "tool",
  );
  return rows.slice(lastReply + 1).filter((row) => row.payload.role === "user");
}

/** Where, relative to the agent's home, a turn of run `runId` reads an image attached to one of its messages. */
export function attachmentHomePath(runId: string, ref: AttachmentRef): string {
  return `.runs/${runId}/attachments/${ref.id}/${ref.filename}`;
}

/** The images attached to the run's messages, each once, in their order. */
export function runAttachments(rows: MessageRow[]): AttachmentRef[] {
  const refs = new Map<string, AttachmentRef>();
  for (const row of rows) {
    for (const ref of row.payload.role === "user" ? (row.metadata.attachments ?? []) : []) {
      refs.set(ref.id, ref);
    }
  }
  return [...refs.values()];
}

/** Whose images are written into a home, and where: the organisation that holds them, the run they were sent to, and the home's host directory. */
export type AttachmentPlacement = { orgId: string; runId: string; workspaceDir: WorkspaceDir | null; images?: SharedImages | undefined };

/**
 * Writes each image in `refs` into the agent's home, through its host directory, at the path its
 * message names it at; refused on a box that keeps no images or reaches no home.
 */
export async function placeAttachments(
  attachments: AttachmentService | null,
  place: AttachmentPlacement,
  refs: AttachmentRef[],
): Promise<void> {
  if (!refs.length) {
    return;
  }
  if (attachments === null || place.workspaceDir === null) {
    throw new AttachmentError(503, "attachments are not configured");
  }
  for (const ref of refs) {
    const { bytes } = place.images?.get(ref.id) ?? await attachments.getForOrg(place.orgId, ref.id);
    await writeAgentFile(place.workspaceDir, attachmentHomePath(place.runId, ref), bytes);
  }
}

/**
 * Removes from the agent's home each image in `refs` that a generation of the run was given. An
 * image already gone is left; the agent's own files beside them stay.
 */
export async function removeAttachments(place: AttachmentPlacement, refs: AttachmentRef[]): Promise<void> {
  const { workspaceDir } = place;
  if (workspaceDir === null) {
    return;
  }
  for (const ref of refs) {
    const file = attachmentHomePath(place.runId, ref);
    try {
      if (workspaceDir instanceof AgentFiles) {
        await workspaceDir.operations.remove(file, MAX_ATTACHMENT_BYTES);
      } else {
        // Read as the agent's file first, so a link the agent put in the path is never followed out of its home.
        await rm((await readAgentFile(workspaceDir, file, MAX_ATTACHMENT_BYTES)).path, { force: true });
      }
    } catch (error) {
      if (!(error instanceof AgentFileError && error.problem === "missing")) {
        throw error;
      }
    }
  }
}

/** A message as its agent reads it: its text, then a line naming each image attached to it at its path under `home`. */
export function messageText(row: MessageRow, home: string): string {
  const images = (row.metadata.attachments ?? []).map(
    (ref) => `Attached image: ${home}/${attachmentHomePath(row.run_id, ref)}`,
  );
  return [row.payload.content, ...images].filter((part) => part.length > 0).join("\n");
}

/**
 * What a turn of the harness reads from the run's rows: the system prompt the run starts with,
 * and the user messages added since the run's last reply, each in the text a model is sent it
 * with a line naming each image attached to it, at its path under the agent's home `home`.
 */
export function harnessTurnPrompt(rows: MessageRow[], home: string): HarnessTurnPrompt {
  const system =
    rows.flatMap((row) => (row.payload.role === "system" ? [row.payload.content] : []))[0] ?? "";
  const opening = openingRows(rows).map((row) => messageText(row, home));
  return { system, prompt: opening.join("\n\n") };
}
