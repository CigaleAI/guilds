import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../client";
import type { ItemSections, ReachSubject } from "../types/access";
import type {
  EmbeddableNote,
  EmbeddableNoteList,
  EmbeddableNoteSections,
  EmbeddedNote,
  ListedEmbeddableNote,
  EmbedStatus,
  FileContent,
  NoteItem,
  FileChange,
  PromptFile,
  MemoryTimeline,
  PromptInput,
  NoteInput,
} from "../types/notes";

/**
 * Query keys of notes, Prompts, memory and their embeds. Identity is fixed for the page's life, so
 * keys carry no user or org.
 */
export const noteKeys = {
  /** Everything read from notes, memory, Prompts and tables; a file change in any guild refreshes it. */
  artifacts: ["artifacts"] as const,
  agentPrompt: (agentId: string) => ["artifacts", "prompt", agentId] as const,
  agentMemory: (agentId: string) => ["artifacts", "memory", agentId] as const,
  embeddableNotes: ["artifacts", "embeddable-notes"] as const,
  agentEmbeddableNotes: (agentId: string) =>
    ["artifacts", "embeddable-notes", "agent", agentId] as const,
  embedStatuses: ["artifacts", "embed-status"] as const,
  embedStatus: (guildId: string) => ["artifacts", "embed-status", guildId] as const,
  latestChange: (displayPath: string) => ["artifacts", "latest-change", displayPath] as const,
  fileChanges: (displayPath: string) => ["artifacts", "changes", displayPath] as const,
  liveMemory: (agentId: string) => ["artifacts", "live-memory", agentId] as const,
  noteLists: ["artifacts", "notes"] as const,
  noteList: (page: ReachSubject) => ["artifacts", "notes", page.type, page.id] as const,
  note: (key: string) => ["artifacts", "note", key] as const,
};

/** Where a guild's agents' broken Prompt embeds are read. */
function embedStatusPath(guildId: string): string {
  return `/api/guilds/${encodeURIComponent(guildId)}/embed-status`;
}

/** Each listed guild's agents whose Prompt embeds something the agent cannot reach, by agent. */
export function useBrokenEmbeds(guildIds: readonly string[]) {
  return useQueries({
    queries: guildIds.map((guildId) => ({
      queryKey: noteKeys.embedStatus(guildId),
      queryFn: () => api<EmbedStatus>(embedStatusPath(guildId)),
      staleTime: 60_000,
    })),
    combine: (results) => {
      const byAgent = new Map<string, string[]>();
      for (const result of results) {
        for (const agent of result.data?.agents ?? []) {
          if (agent.broken_embeds.length) byAgent.set(agent.id, agent.broken_embeds);
        }
      }
      return byAgent;
    },
  });
}

/** Where the agent's `prompt.md` or `memory.md` is read and written. */
function agentFilePath(agentId: string, name: "prompt.md" | "memory.md"): string {
  return `/api/agents/${encodeURIComponent(agentId)}/notes/${name}`;
}

const promptPath = (agentId: string) => agentFilePath(agentId, "prompt.md");

export function useAgentPrompt(agentId: string) {
  return useQuery({
    queryKey: noteKeys.agentPrompt(agentId),
    queryFn: () => api<PromptFile>(promptPath(agentId)),
  });
}

/** How many agents' Prompts a guild's Prompt tab reads at once. */
const promptReadsAtOnce = 4;
let promptReadsRunning = 0;
const promptReadsWaiting: (() => void)[] = [];

/** Reads an agent's Prompt once fewer than `promptReadsAtOnce` such reads run, in call order. */
async function readPromptInTurn(agentId: string): Promise<PromptFile> {
  if (promptReadsRunning < promptReadsAtOnce) promptReadsRunning += 1;
  else await new Promise<void>((start) => promptReadsWaiting.push(start));
  try {
    return await api<PromptFile>(promptPath(agentId));
  } finally {
    const next = promptReadsWaiting.shift();
    if (next) next();
    else promptReadsRunning -= 1;
  }
}

/**
 * Several agents' Prompts, in the given order, sharing each agent's Prompt cache. Every read, first
 * load or refresh, waits its turn so at most `promptReadsAtOnce` run at once.
 */
export function useAgentPrompts(agentIds: readonly string[]) {
  return useQueries({
    queries: agentIds.map((agentId) => ({
      queryKey: noteKeys.agentPrompt(agentId),
      queryFn: () => readPromptInTurn(agentId),
    })),
  });
}

/**
 * Saves the Prompt. With `expected_version`, the server refuses (409) a save over a version someone
 * else wrote since; saving the same text keeps the version.
 */
export function useSavePrompt(agentId: string, guildId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: PromptInput) => api<PromptFile>(promptPath(agentId), { method: "PUT", body }),
    onSuccess: (prompt) => {
      client.setQueryData(noteKeys.agentPrompt(agentId), prompt);
      void client.invalidateQueries({ queryKey: noteKeys.embedStatus(guildId) });
      if (prompt.display_path)
        void client.invalidateQueries({ queryKey: noteKeys.latestChange(prompt.display_path) });
    },
  });
}

/** Every version of the agent's memory, newest first; the live one has no revision id. */
export function useAgentMemory(agentId: string) {
  return useQuery({
    queryKey: noteKeys.agentMemory(agentId),
    queryFn: () => api<MemoryTimeline>(`/api/agents/${encodeURIComponent(agentId)}/memory`),
  });
}

/** The agent's live memory, as its `memory.md`. */
export function useLiveMemory(agentId: string) {
  return useQuery({
    queryKey: noteKeys.liveMemory(agentId),
    queryFn: () => api<FileContent>(agentFilePath(agentId, "memory.md")),
  });
}

/**
 * Writes the agent's live memory, read with `useLiveMemory`. The server archives the text it
 * replaces, which becomes the previous version. With `expected_version`, the server refuses (409)
 * a save over a version written since, by a run or another operator.
 */
export function useSaveMemory(agentId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: PromptInput) =>
      api<FileContent>(agentFilePath(agentId, "memory.md"), { method: "PUT", body }),
    onSuccess: (file) => {
      client.setQueryData(noteKeys.liveMemory(agentId), file);
      void client.invalidateQueries({ queryKey: noteKeys.agentMemory(agentId) });
      void client.invalidateQueries({ queryKey: noteKeys.latestChange(file.display_path) });
    },
  });
}

function embeddableNoteList(notes: EmbeddableNote[]): EmbeddableNoteList {
  return { kind: "list", notes };
}

function embeddableNoteSections(
  sections: ItemSections<ListedEmbeddableNote>,
): EmbeddableNoteSections {
  return { kind: "sections", sections };
}

/** Notes the operator can read and embed, across the organisation (the server lists up to 500). */
export function useEmbeddableNotes() {
  return useQuery({
    queryKey: noteKeys.embeddableNotes,
    queryFn: () => api<EmbeddableNote[]>("/api/org/embeddable-notes"),
    select: embeddableNoteList,
  });
}

/**
 * The notes the agent's Prompt can embed, in its page's two sections, each with the agent's mode on
 * it; the agent reads only those it reaches.
 */
export function useAgentEmbeddableNotes(agentId: string) {
  return useQuery({
    queryKey: noteKeys.agentEmbeddableNotes(agentId),
    queryFn: () =>
      api<ItemSections<ListedEmbeddableNote>>(
        `/api/org/embeddable-notes?agent_id=${encodeURIComponent(agentId)}`,
      ),
    select: embeddableNoteSections,
  });
}

/** One note by display path, for a note the list did not include; 404 when it no longer resolves. */
export function useEmbeddableNote(displayPath: string | null, enabled: boolean) {
  return useQuery({
    queryKey: [...noteKeys.embeddableNotes, displayPath ?? ""],
    queryFn: () =>
      api<EmbeddedNote>(
        `/api/org/embeddable-notes?display_path=${encodeURIComponent(displayPath ?? "")}`,
      ),
    enabled: Boolean(displayPath) && enabled,
  });
}

export function useEmbedStatus(guildId: string) {
  return useQuery({
    queryKey: noteKeys.embedStatus(guildId),
    queryFn: () => api<EmbedStatus>(embedStatusPath(guildId)),
  });
}

/** The newest recorded change to a file, or null when none is recorded. */
export function useLatestChange(displayPath: string | undefined) {
  return useQuery({
    queryKey: noteKeys.latestChange(displayPath ?? ""),
    queryFn: async () => {
      const path = displayPath ?? "";
      const latest = await api<Record<string, FileChange | undefined>>(
        `/api/file-changes/latest?display_paths=${encodeURIComponent(path)}`,
      );
      return latest[path] ?? null;
    },
    enabled: Boolean(displayPath),
  });
}

/** Every recorded change to a file, newest first. */
export function useFileChanges(displayPath: string | undefined) {
  return useQuery({
    queryKey: noteKeys.fileChanges(displayPath ?? ""),
    queryFn: () =>
      api<FileChange[]>(`/api/file-changes?display_path=${encodeURIComponent(displayPath ?? "")}`),
    enabled: Boolean(displayPath),
  });
}

/** The route that lists a guild's or an agent's notes, by home. */
function noteListPath(page: ReachSubject): string {
  return `/api/${page.type === "guild" ? "guilds" : "agents"}/${encodeURIComponent(page.id)}/notes`;
}

/** Where the organisation's note with this key is read, written and deleted. */
function notePath(key: string): string {
  return `/api/org/notes/${encodeURIComponent(key)}`;
}

/** A guild's or an agent's notes: those homed in its guild, and those shared with it. */
export function useNoteSections(page: ReachSubject) {
  return useQuery({
    queryKey: noteKeys.noteList(page),
    queryFn: () => api<ItemSections<NoteItem>>(noteListPath(page)),
  });
}

/** The organisation's note with this key. */
export function useNote(key: string | null) {
  return useQuery({
    queryKey: noteKeys.note(key ?? ""),
    queryFn: () => api<FileContent>(notePath(key ?? "")),
    enabled: Boolean(key),
  });
}

/**
 * Writes the organisation's note at the input's key, creating it with the input's first access row
 * and home when no note has that key, and refused (409) when the note is not at the version the
 * input expects.
 */
export function writeOrgNote(input: NoteInput): Promise<FileContent> {
  const { path, ...body } = input;
  return api<FileContent>(notePath(path), { method: "PUT", body });
}

/**
 * Writes the organisation's note at a key through `writeOrgNote`, and refreshes what lists or shows
 * it; the write settles once the notes lists have refetched, so they hold a note it creates.
 */
export function useSaveNote() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: writeOrgNote,
    onSuccess: (file, { path }) => {
      client.setQueryData(noteKeys.note(path), file);
      void client.invalidateQueries({ queryKey: noteKeys.embeddableNotes });
      void client.invalidateQueries({ queryKey: noteKeys.latestChange(file.display_path) });
      return client.invalidateQueries({ queryKey: noteKeys.noteLists });
    },
  });
}

/**
 * Deletes the organisation's note with this key; the server refuses one a Prompt still embeds. The
 * delete settles once the notes lists have refetched without the note.
 */
export function useDeleteNote() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (key: string) => api<undefined>(notePath(key), { method: "DELETE" }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: noteKeys.embeddableNotes });
      return client.invalidateQueries({ queryKey: noteKeys.noteLists });
    },
  });
}
