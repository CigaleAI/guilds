import { once } from "node:events";
import type { Server } from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { FunctionTool } from "../../src/lib/tool-schema.js";
import { repoRoot } from "../../src/lib/paths.js";

/** The folder of the preview's holding model: its server, its decisions, its seed and what they share. */
export const INSTANCES_HOLD_FOLDER = path.join(repoRoot(import.meta.url), "scripts/preview/instances-hold");

/** A message of a Chat Completions request, as the holding model reads it. */
export type HoldChatMessage = {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_call_id?: string;
};

/** What the holding model decides: text, a call of one tool, or the name to hold the request as or to release. */
export type HoldDecision =
  | { text: string }
  | { tool: string; arguments: Record<string, string> }
  | { hold: string }
  | { release: string };

type HoldModelModule = {
  decideReply: (request: { messages: HoldChatMessage[]; tools?: FunctionTool[] }) => HoldDecision;
};

type HoldServerModule = { createHoldingModelServer: (limitMs?: number, keepAliveMs?: number) => Server };

/** The preview's holding model, serving on this machine: its API's base URL, and how it stops. */
export type HoldingModel = { url: string; close: () => Promise<void> };

function importHoldFixture<T>(file: string): Promise<T> {
  return import(pathToFileURL(path.join(INSTANCES_HOLD_FOLDER, file)).href);
}

export function loadHoldModelModule(): Promise<HoldModelModule> {
  return importHoldFixture<HoldModelModule>("model.mjs");
}

/** Starts the preview's holding model on a free port of this machine, with the preview's own times unless given. */
export async function startHoldingModel(limitMs?: number, keepAliveMs?: number): Promise<HoldingModel> {
  const { createHoldingModelServer } = await importHoldFixture<HoldServerModule>("server.mjs");
  const server = createHoldingModelServer(limitMs, keepAliveMs);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("the holding model has no port");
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
