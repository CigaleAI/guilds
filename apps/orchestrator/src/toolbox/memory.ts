import { Type } from "typebox";
import { ArtifactError } from "../artifacts/errors.js";
import { acceptsRunMemoryWrite, type MemoryVersion, type RunMemoryState } from "../artifacts/memory.js";
import { memoryTextVersion, validateMemory } from "../memory/index.js";
import type { ToolServices } from "./services.js";
import { callActor, nativeTool, type ToolInvocation, type ToolRun } from "./types.js";

async function publishMemoryFileChanged(services: ToolServices, run: ToolRun): Promise<void> {
  if (services.group_chat === null || !run.guild_id || !services.group_chat.publish) {
    return;
  }
  await services.group_chat.publish(run.guild_id, "guild.artifacts.changed", {
    scope: "agent",
    path: "memory.md",
    agent_id: run.agent_id,
  });
}

/** What a Memory write in `run` names as what replaced the previous Memory. */
function replacedBy(run: ToolRun): string {
  return run.memory_replaced_by || `run ${run.run_id} (${run.run_kind})`;
}

/**
 * A tool result that refuses a stale write: the live Memory, its version, and how to retry. The
 * version comes after the text, so a result cut short carries no version to retry with.
 */
export function refusedMemoryResult(live: MemoryVersion): string {
  return [
    "memory_write refused: your Memory changed since you read it (another instance or the operator wrote it). The live Memory:",
    "<memory>",
    live.content,
    "</memory>",
    `Merge what you meant to keep into this text, then call memory_write once with the whole merged text and base_version ${live.version}.`,
  ].join("\n");
}

async function writeMemoryThroughArtifacts(
  services: ToolServices,
  run: ToolRun,
  call: ToolInvocation,
  write: MemoryToolWrite,
): Promise<string | null> {
  const actor = callActor(run.artifact_actor, call);
  if (!services.artifacts || !actor) {
    return null;
  }
  const result = await services.artifacts.writeRunMemory(actor, run.agent_id, {
    content: write.content,
    detail: replacedBy(run),
    runId: run.run_id,
    ...(write.baseVersion !== undefined ? { baseVersion: write.baseVersion } : {}),
  });
  if ("refused" in result) {
    return refusedMemoryResult(result.refused);
  }
  await publishMemoryFileChanged(services, run);
  return result.written.href;
}

/** What a `memory_write` call asks for: the whole new text and the version it writes over. */
type MemoryToolWrite = { content: string; baseVersion: number | undefined };

/**
 * Writes the Memory in the agent's notes folder over the version the run saw, by the protocol of
 * the artifact path: the version is the one `memoryTextVersion` gives the text, and the run's
 * state, read and set under the notes lock, stays in `metadata.memory`. A box with no database
 * keeps no run state and writes unchecked.
 */
async function writeMemoryThroughNotes(services: ToolServices, run: ToolRun, write: MemoryToolWrite): Promise<string> {
  const { notes, db } = services;
  if (!notes) {
    throw new ArtifactError("artifact store is not available", 500);
  }
  const writer = { source: run.run_id, replacedBy: replacedBy(run) };
  return notes.withMemory(run.org_slug, run.guild_name, run.agent_name, async (liveText, replace) => {
    if (!db) {
      return replace(write.content, writer);
    }
    const state: RunMemoryState = await db.getRunMemoryState(run.run_id);
    const live = { version: memoryTextVersion(liveText), content: liveText };
    if (!acceptsRunMemoryWrite(state, live.version, write.baseVersion)) {
      await db.mergeRunMetadata(run.run_id, { memory: { ...state, conflict_version: live.version } }, new Date());
      return refusedMemoryResult(live);
    }
    const written = liveText === write.content ? "memory.md unchanged" : replace(write.content, writer);
    const next: RunMemoryState = { ...state, seen_version: memoryTextVersion(write.content) };
    delete next.conflict_version;
    await db.mergeRunMetadata(run.run_id, { memory: next }, new Date());
    return written;
  });
}

export const memoryWrite = nativeTool({
  name: "memory_write",
  description: "Replace your whole Memory with the full text to keep. Call it only when the next run needs something this run learned.",
  parameters: Type.Object({
    content: Type.String(),
    base_version: Type.Optional(
      Type.Integer({ description: "The Memory version this text replaces, from a refused write. Omit it otherwise." }),
    ),
  }),
  async handler(services, run, _hooks, call) {
    const { content, base_version } = call.arguments;
    validateMemory(content);
    return (
      (await writeMemoryThroughArtifacts(services, run, call, { content, baseVersion: base_version })) ??
      (await writeMemoryThroughNotes(services, run, { content, baseVersion: base_version }))
    );
  },
});
