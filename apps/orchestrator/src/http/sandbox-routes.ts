import type { FastifyRequest } from "fastify";
import type { WebSocket } from "ws";
import { executionLimits, OPEN_POLICY, watchExecution } from "../policy/index.js";
import { requireVisibleAgent } from "../agents/access.js";
import { RunRequestError, SandboxStoppedError } from "../generation/errors.js";
import { generationLoopOf } from "../generation/operator.js";
import type { AppDeps, RouteApp } from "./deps.js";
import { currentUser } from "./identity.js";
import { filePathParam } from "./params.js";
import { Type } from "typebox";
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

/**
 * The close code, sent with the reason `instance removed`, of a sandbox view's WebSocket whose
 * instance was removed, or whose agent was deleted: the web shows the instance removed.
 */
export const INSTANCE_REMOVED_CLOSE_CODE = 4404;

/** The agent, and the instance a view names; a path without one is the agent's primary's. */
const ViewParams = Type.Object({ agent_id: Type.String(), instance_id: Type.Optional(Type.String()) });
type ViewParams = { agent_id: string; instance_id?: string };

/**
 * The daemon an instance's sandbox view is served by: its base URL and the headers it takes. With
 * no instance named, the agent's primary.
 */
type SandboxTarget = (
  agentId: string,
  instanceId?: string,
) => Promise<[string, Record<string, string>, (() => Promise<boolean>)?]>;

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
    params: ViewParams,
  ): void {
    const agentId = params.agent_id;
    const instanceId = params.instance_id ?? agentId;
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
      loop().machines.touchSandbox(agentId, instanceId);
    }
    startSandboxWsProxy(
      socket,
      request,
      async () => {
        const agent = await admittedAgent(request, agentId);
        const [base, extraHeaders, current] = await target(agent.id, params.instance_id);
        if (socket.readyState !== socket.OPEN) throw new RunRequestError(409, "socket closed");
        admitted = true;
        if (pendingInput) touch();
        socket.once("close", watchExecution(policy, agent.org_id, () => socket.close(1008), current));
        socket.once("close", () => void loop().machines.sessionEnded(agent.id, params.instance_id ?? agent.id));
        socket.once("close", loop().machines.trackConnection(params.instance_id ?? agent.id, () => socket.close(INSTANCE_REMOVED_CLOSE_CODE, "instance removed")));
        return { base, extraHeaders, pathPart: filePathParam(request) };
      },
      sandboxRefusalCloseCode,
      touch,
    );
  }

  /**
   * Proxies `prefix` and `prefix/*`, HTTP and WebSocket, to the daemon `target` resolves, for the
   * agent's primary at `/api/agents/:agent_id/…` and for one named instance at
   * `/api/agents/:agent_id/instances/:instance_id/…`.
   */
  function registerSandboxProxy(suffix: string, target: SandboxTarget): void {
    registerSandboxProxyAt(`/api/agents/:agent_id/${suffix}`, target);
    registerSandboxProxyAt(`/api/agents/:agent_id/instances/:instance_id/${suffix}`, target);
  }

  function registerSandboxProxyAt(prefix: string, target: SandboxTarget): void {
    const methods = ["HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"] as const;
    for (const url of [prefix, `${prefix}/*`]) {
      const pathOf = url === prefix ? () => "" : filePathParam;
      app.route({
        method: "GET",
        url,
        exposeHeadRoute: false,
        schema: { params: ViewParams },
        handler: async (request, reply) => {
          const agentId = (await admittedAgent(request, request.params.agent_id)).id;
          const [base, headers] = await target(agentId, request.params.instance_id);
          await proxyHttp(request, reply, base, headers, pathOf(request));
        },
        wsHandler: (socket, request) => {
          proxySandboxWs(socket, request, target, request.params);
        },
      });
      app.route({
        method: [...methods],
        url,
        schema: { params: ViewParams },
        handler: async (request, reply) => {
          const agentId = (await admittedAgent(request, request.params.agent_id)).id;
          const [base, headers] = await target(agentId, request.params.instance_id);
          await proxyHttp(request, reply, base, headers, pathOf(request));
        },
      });
    }
  }

  for (const prefix of ["/api/agents/:agent_id", "/api/agents/:agent_id/instances/:instance_id"]) {
    app.get(`${prefix}/browser`, { schema: { params: ViewParams } }, async (request) => {
      const agent = await admittedAgent(request, request.params.agent_id);
      await loop().machines.ensureBrowser(agent.id, request.params.instance_id);
      return { status: "ready" };
    });

    app.post(`${prefix}/cli`, { schema: { params: ViewParams } }, async (request) => {
      const agent = await admittedAgent(request, request.params.agent_id);
      await loop().machines.ensureCli(agent.id, request.params.instance_id);
      return { status: "ready" };
    });
  }

  registerSandboxProxy("browser/vnc", (agentId, instanceId) =>
    loop().machines.browserProxyTarget(agentId, instanceId),
  );

  registerSandboxProxy("cli/tty", (agentId, instanceId) =>
    loop().machines.cliProxyTarget(agentId, instanceId),
  );
}
