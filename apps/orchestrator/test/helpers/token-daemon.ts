// An OpenSandbox server on loopback whose containers are records: it creates and lists them, and
// proxies to a command daemon that answers 401 without the token its container was created with.
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer } from "ws";

/** A container as the server was asked to create it. */
export type FakeContainer = { id: string; env: Record<string, string>; metadata: Record<string, string> };

export type TokenDaemonServer = {
  url: string;
  containers: FakeContainer[];
  /** Every request the daemon let through, as `METHOD /path`. */
  served: string[];
  /** The headers of every request that reached a port of a container, let through or not. */
  received: IncomingHttpHeaders[];
  stop(): Promise<void>;
};

const PROXY_PATH = /^\/sandboxes\/([^/]+)\/proxy\/(\d+)(\/.*)$/;
const CREATED_AT = "2026-12-29T00:00:00Z";

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.from(chunk as Buffer));
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

export async function startTokenDaemonServer(): Promise<TokenDaemonServer> {
  const containers: FakeContainer[] = [];
  const served: string[] = [];
  const received: IncomingHttpHeaders[] = [];
  const running = { state: "Running" };

  /** The daemon path a proxied request reaches, or null when its container's daemon refuses it. */
  function admitted(request: IncomingMessage): string | null {
    const [, id, port, path] = PROXY_PATH.exec(request.url ?? "") ?? [];
    received.push(request.headers);
    const container = containers.find((item) => item.id === id);
    if (!container || request.headers["x-execd-access-token"] !== container.env.EXECD_ACCESS_TOKEN) {
      return null;
    }
    served.push(`${request.method} ${port}${path}`);
    return path ?? "";
  }

  async function lifecycle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "", "http://localhost");
    const endpoint = /^\/v1\/sandboxes\/([^/]+)\/endpoints\/(\d+)$/.exec(url.pathname);
    if (endpoint) {
      sendJson(response, 200, { endpoint: `${request.headers.host}/sandboxes/${endpoint[1]}/proxy/${endpoint[2]}` });
      return;
    }
    if (request.method === "POST") {
      const body = await readJson(request);
      const container = {
        id: (body.extensions as Record<string, string>)["opensandbox.extensions.sandbox-id"] ?? "",
        env: body.env as Record<string, string>,
        metadata: body.metadata as Record<string, string>,
      };
      containers.push(container);
      sendJson(response, 202, { id: container.id, status: running, createdAt: CREATED_AT, entrypoint: [] });
      return;
    }
    if (request.method === "DELETE") {
      containers.splice(containers.findIndex((item) => url.pathname.endsWith(`/${item.id}`)), 1);
      response.writeHead(204).end();
      return;
    }
    const wanted = [...new URLSearchParams(url.searchParams.get("metadata") ?? "")];
    const items = containers
      .filter((item) => wanted.every(([key, value]) => item.metadata[key] === value))
      .map((item) => ({ id: item.id, metadata: item.metadata, status: running, createdAt: CREATED_AT, entrypoint: [] }));
    sendJson(response, 200, {
      items,
      pagination: { page: 1, pageSize: 100, totalItems: items.length, totalPages: 1, hasNextPage: false },
    });
  }

  const server = createServer((request, response) => {
    if (!PROXY_PATH.test(request.url ?? "")) {
      void lifecycle(request, response);
      return;
    }
    const path = admitted(request);
    if (path === null) {
      sendJson(response, 401, { error: "Unauthorized" });
    } else if (path === "/command") {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(
        [{ type: "init", text: "exec_1" }, { type: "stdout", text: "ran" }, { type: "execution_complete" }]
          .map((event) => `${JSON.stringify(event)}\n\n`)
          .join(""),
      );
    } else {
      sendJson(response, 200, { path });
    }
  });
  const sockets = new WebSocketServer({ noServer: true });
  server.on("upgrade", (request, socket, head) => {
    if (admitted(request) === null) {
      socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
      return;
    }
    sockets.handleUpgrade(request, socket, head, (client) => client.send("terminal"));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    containers,
    served,
    received,
    stop: async () => {
      sockets.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
