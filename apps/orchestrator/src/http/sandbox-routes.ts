import type { FastifyRequest } from "fastify";
import type { WebSocket } from "ws";
import { executionLimits, OPEN_POLICY, watchExecution } from "../policy/index.js";
import { requireVisibleAgent } from "../agents/access.js";
import { RunRequestError, SandboxStoppedError } from "../generation/errors.js";
import { generationLoopOf } from "../generation/operator.js";
import type { AppDeps, RouteApp } from "./deps.js";
import { currentUser } from "./identity.js";
import { AgentParams, filePathParam } from "./params.js";
import { proxyHttp, startSandboxWsProxy } from "./sandbox-proxy.js";

/** How often operator input on a proxied sandbox view restarts its idle timer. */
const SANDBOX_TOUCH_INTERVAL_MS = 30_000;

/**
 * The close code of a sandbox view's WebSocket whose target was refused. ttyd reconnects at once,
 * with no backoff, on any code but 1000, so the terminal's stopped machine closes normally and the
 * terminal waits for the operator; the Browser view on a stopped machine and any other refusal on a
 * running machine close with 1013, and a refused agent with 1008.
 */
export function sandboxRefusalCloseCode(error: Error): number {
  if (error instanceof SandboxStoppedError) {
    return 1000;
  }
  return error instanceof RunRequestError ? 1013 : 1008;
}

/** The daemon an agent's sandbox view is served by: its base URL and the headers it takes. */
type SandboxTarget = (agentId: string) => Promise<[string, Record<string, string>, (() => Promise<boolean>)?]>;

/** An agent's browser and terminal: started on request, then proxied over HTTP and WebSocket. */
export async function registerSandboxRoutes(app: RouteApp, deps: AppDeps): Promise<void> {
  const { db } = deps;
  const loop = () => generationLoopOf({ loop: deps.generation ?? null });

  const policy = deps.policy ?? OPEN_POLICY;
  async function admittedAgent(request: FastifyRequest, agentId: string) {
    const user = await currentUser(db, request, deps);
    const agent = await requireVisibleAgent(db, agentId, user.id);
    await executionLimits(policy, agent.org_id);
    return agent;
  }

  function proxySandboxWs(
    socket: WebSocket,
    request: FastifyRequest,
    target: SandboxTarget,
    agentId: string,
  ): void {
    let admitted = false;
    let pendingInput = false;
    let touchedAt = 0;
    function touch(): void {
      if (!admitted) {
        pendingInput = true;
        return;
      }
      const now = Date.now();
      if (now - touchedAt < SANDBOX_TOUCH_INTERVAL_MS) return;
      touchedAt = now;
      loop().machines.touchSandbox(agentId);
    }
    startSandboxWsProxy(
      socket,
      request,
      async () => {
        const agent = await admittedAgent(request, agentId);
        const [base, extraHeaders, current] = await target(agent.id);
        if (socket.readyState !== socket.OPEN) throw new RunRequestError(409, "socket closed");
        admitted = true;
        if (pendingInput) touch();
        socket.once("close", watchExecution(policy, agent.org_id, () => socket.close(1008), current));
        return { base, extraHeaders, pathPart: filePathParam(request) };
      },
      sandboxRefusalCloseCode,
      touch,
    );
  }

  /** Proxies `prefix` and `prefix/*`, HTTP and WebSocket, to the daemon `target` resolves. */
  function registerSandboxProxy(prefix: string, target: SandboxTarget): void {
    const methods = ["HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"] as const;
    for (const url of [prefix, `${prefix}/*`]) {
      const pathOf = url === prefix ? () => "" : filePathParam;
      app.route({
        method: "GET",
        url,
        exposeHeadRoute: false,
        schema: { params: AgentParams },
        handler: async (request, reply) => {
          const agentId = (await admittedAgent(request, request.params.agent_id)).id;
          const [base, headers] = await target(agentId);
          await proxyHttp(request, reply, base, headers, pathOf(request));
        },
        wsHandler: (socket, request) => {
          proxySandboxWs(socket, request, target, request.params.agent_id);
        },
      });
      app.route({
        method: [...methods],
        url,
        schema: { params: AgentParams },
        handler: async (request, reply) => {
          const agentId = (await admittedAgent(request, request.params.agent_id)).id;
          const [base, headers] = await target(agentId);
          await proxyHttp(request, reply, base, headers, pathOf(request));
        },
      });
    }
  }

  app.get("/api/agents/:agent_id/browser", { schema: { params: AgentParams } }, async (request) => {
    const agent = await admittedAgent(request, request.params.agent_id);
    await loop().machines.ensureBrowser(agent.id);
    return { status: "ready" };
  });

  registerSandboxProxy("/api/agents/:agent_id/browser/vnc", (agentId) =>
    loop().machines.browserProxyTarget(agentId),
  );

  app.post("/api/agents/:agent_id/cli", { schema: { params: AgentParams } }, async (request) => {
    const agent = await admittedAgent(request, request.params.agent_id);
    await loop().machines.ensureCli(agent.id);
    return { status: "ready" };
  });

  registerSandboxProxy("/api/agents/:agent_id/cli/tty", (agentId) =>
    loop().machines.cliProxyTarget(agentId),
  );
}
