import { once } from "node:events";
import type { Server } from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { FunctionTool } from "../../src/lib/tool-schema.js";
import { repoRoot } from "../../src/lib/paths.js";

/** The folder of the preview's scripted model: its server, its decisions, its seed and what they share. */
export const ROUTINES_CHAT_FOLDER = path.join(repoRoot(import.meta.url), "scripts/preview/routines-chat");

/** A message of a Chat Completions request, as the scripted model reads it. */
export type ChatMessage = {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_call_id?: string;
  tool_calls?: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }>;
};

/** What the scripted model replies: text, or a call of one tool. */
export type ScriptedReply = { text: string } | { tool: string; arguments: Record<string, string> };

type ModelModule = {
  decideReply: (request: { messages: ChatMessage[]; tools?: FunctionTool[] }) => ScriptedReply;
};

/** The preview's scripted model, serving on this machine: its API's base URL, and how it stops. */
export type ScriptedModel = { url: string; close: () => Promise<void> };

function importFixture<T>(file: string): Promise<T> {
  return import(pathToFileURL(path.join(ROUTINES_CHAT_FOLDER, file)).href);
}

export function loadModelModule(): Promise<ModelModule> {
  return importFixture<ModelModule>("model.mjs");
}

/** Starts the preview's scripted model on a free port of this machine. */
export async function startScriptedModel(): Promise<ScriptedModel> {
  const { createScriptedModelServer } = await importFixture<{ createScriptedModelServer: () => Server }>("server.mjs");
  const server = createScriptedModelServer();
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
