import { once } from "node:events";
import type { Server } from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { repoRoot } from "../../src/lib/paths.js";

/** The folder of the preview's run history: its model's server and decisions, its seed and what they share. */
export const RUNS_HISTORY_FOLDER = path.join(repoRoot(import.meta.url), "scripts/preview/runs-history");

/** A tool call of an assistant's message, its arguments JSON. */
export type HistoryToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };

/** A tool a Chat Completions request offers, as the scripted model reads it. */
export type HistoryTool = { type: "function"; function: { name: string } };

/** A message of a Chat Completions request, as the scripted model reads it. */
export type HistoryChatMessage = {
  role: "system" | "user" | "assistant" | "tool";
  content: string | Array<{ type: string; text?: string }> | null;
  tool_calls?: HistoryToolCall[];
  tool_call_id?: string;
};

/** What the scripted model decides: the reply's text, or its one tool call, and whether it comes after the slow wait. */
export type HistoryDecision = { text: string; slow: boolean; call?: HistoryToolCall["function"] };

type HistoryModelModule = {
  decideReply: (request: { messages: HistoryChatMessage[]; tools?: HistoryTool[] | null }) => HistoryDecision;
};

type HistoryServerModule = {
  createHistoryModelServer: (slowReplyMs?: number, keepAliveMs?: number) => Server;
};

type HistoryFixtureModule = {
  RUNS_HISTORY_PORT: number;
  RUNS_HISTORY_URL: string;
  SLOW_REPLY_MS: number;
  KEEP_ALIVE_MS: number;
  ROUTINE: { description: string; instruction: string };
  CHAT_MESSAGES: string[];
  HISTORY_BUNDLES: Array<{ servedModel: string; agentModel: string; guildName: string; agentName: string }>;
  dailyCronLongAfter: (now: Date) => string;
};

/** The preview's scripted model, serving on this machine: its API's base URL, and how it stops. */
export type HistoryModel = { url: string; close: () => Promise<void> };

function importHistoryFile<T>(file: string): Promise<T> {
  return import(pathToFileURL(path.join(RUNS_HISTORY_FOLDER, file)).href);
}

export function loadHistoryModelModule(): Promise<HistoryModelModule> {
  return importHistoryFile<HistoryModelModule>("model.mjs");
}

export function loadHistoryFixtureModule(): Promise<HistoryFixtureModule> {
  return importHistoryFile<HistoryFixtureModule>("fixture.mjs");
}

/** Starts the preview's scripted model on a free port of this machine, with the preview's own times unless given. */
export async function startHistoryModel(slowReplyMs?: number, keepAliveMs?: number): Promise<HistoryModel> {
  const { createHistoryModelServer } = await importHistoryFile<HistoryServerModule>("server.mjs");
  const server = createHistoryModelServer(slowReplyMs, keepAliveMs);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("the scripted model has no port");
  }
  return {
    url: `http://127.0.0.1:${address.port}/v1`,
    close: async () => {
      server.close();
      server.closeAllConnections();
      await once(server, "close");
    },
  };
}
