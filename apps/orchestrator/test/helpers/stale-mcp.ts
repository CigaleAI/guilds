import { once } from "node:events";
import type { Server } from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { repoRoot } from "../../src/lib/paths.js";

/** The folder of the preview's stale connector: its server, its seed and what they share. */
export const STALE_MCP_FOLDER = path.join(repoRoot(import.meta.url), "scripts/preview/stale-mcp");

/** The preview's stale connector, serving on this machine: its MCP endpoint, and how it stops. */
export type StaleMcp = { url: string; close: () => Promise<void> };

/** Starts the preview's stale connector on a free port of this machine, for tokens made from `secret`. */
export async function startStaleMcp(secret: string): Promise<StaleMcp> {
  const module: { createStaleMcpServer: (secret: string) => Server } = await import(
    pathToFileURL(path.join(STALE_MCP_FOLDER, "server.mjs")).href
  );
  const server = module.createStaleMcpServer(secret);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("the stale connector has no port");
  }
  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    close: async () => {
      server.close();
      server.closeAllConnections();
      await once(server, "close");
    },
  };
}
