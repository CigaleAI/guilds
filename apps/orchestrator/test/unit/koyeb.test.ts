import assert from "node:assert/strict";
import { test } from "node:test";
import { CONNECTORS } from "../../src/connectors/index.js";
import { KoyebError, formatLogs, listServices, logs, ping, serviceStatus } from "../../src/connectors/koyeb/client.js";
import { ConnectorError, type ConnectorContext } from "../../src/connectors/types.js";
import type { FetchFn } from "../../src/net/http.js";
import { mockFetch, type MockResult } from "../helpers/http.js";

const KOYEB = CONNECTORS.bySlug("koyeb")!;
const API = "https://app.koyeb.com";

/** A client answering each request by its path, and the URLs it was asked for, the base left out. */
function koyebClient(routes: Record<string, unknown>, seen: string[] = []): FetchFn {
  return mockFetch((url): MockResult => {
    assert.ok(url.startsWith(API));
    seen.push(url.slice(API.length));
    const body = routes[new URL(url).pathname];
    return body === undefined ? { status: 404, json: { status: 404, message: "not found" } } : { status: 200, json: body };
  });
}

/** The context a run gives the Koyeb adapter. */
function adapterContext(http: FetchFn): ConnectorContext {
  return {
    http,
    remote: { initialize: async () => ({ name: "", instructions: "" }), list: async () => [], call: async () => "" },
    connection_id: "conn_koyeb",
    settings: {},
  };
}

const SERVICE = {
  id: "svc-1",
  name: "api",
  type: "WEB",
  app_id: "app-1",
  status: "HEALTHY",
  messages: ["Service is healthy"],
  active_deployment_id: "dep-1",
  latest_deployment_id: "dep-1",
};

test("the manifest lists the three tools the adapter runs, none of them mutating", () => {
  assert.deepEqual(
    KOYEB.manifest.tools?.map((tool) => tool.name),
    ["list_services", "service_status", "logs"],
  );
  assert.deepEqual(KOYEB.adapter.tools?.map((tool) => tool.name), ["list_services", "service_status", "logs"]);
  assert.ok(KOYEB.manifest.tools?.every((tool) => tool.mutating !== true));
});

test("ping sends the token as a bearer and names the organization its apps belong to", async () => {
  let authorization = "";
  const seen: string[] = [];
  const name = await ping({
    token: "koyeb-token",
    client: mockFetch((url, init) => {
      seen.push(url.slice(API.length));
      authorization = String((init?.headers as Record<string, string> | undefined)?.Authorization ?? "");
      return url.includes("/v1/apps")
        ? { status: 200, json: { apps: [{ id: "app-1", name: "shop", organization_id: "org-1" }] } }
        : { status: 200, json: { organization: { id: "org-1", name: " acme " } } };
    }),
  });
  assert.equal(authorization, "Bearer koyeb-token");
  assert.deepEqual(seen, ["/v1/apps?limit=1", "/v1/organizations/org-1"]);
  assert.equal(name, "acme");
});

test("ping accepts a token whose organization has no app or cannot be read, with no name", async () => {
  assert.equal(await ping({ token: "t", client: koyebClient({ "/v1/apps": { apps: [] } }) }), "");
  const unreadable = koyebClient({ "/v1/apps": { apps: [{ id: "app-1", organization_id: "org-1" }] } });
  assert.equal(await ping({ token: "t", client: unreadable }), "");
});

test("a failed call carries Koyeb's message and status", async () => {
  const client = mockFetch(() => ({ status: 401, json: { status: 401, code: "authentication_error", message: "Invalid token" } }));
  await assert.rejects(
    () => ping({ token: "bad", client }),
    (error: unknown) => error instanceof KoyebError && error.status === 401 && error.message === "Invalid token",
  );
});

test("list_services names each service by its app and passes the name filter", async () => {
  const seen: string[] = [];
  const client = koyebClient(
    {
      "/v1/services": { services: [SERVICE, { ...SERVICE, id: "svc-2", name: "worker", type: "WORKER", app_id: "gone", status: "PAUSED" }] },
      "/v1/apps": { apps: [{ id: "app-1", name: "shop" }] },
    },
    seen,
  );
  const listed = await listServices({ name: "a" }, { token: "t", client });
  assert.equal(listed, "svc-1  shop/api  WEB  HEALTHY\nsvc-2  worker  WORKER  PAUSED");
  assert.deepEqual(seen.sort(), ["/v1/apps?limit=100", "/v1/services?limit=100&name=a"]);
  assert.equal(await listServices({}, { token: "t", client: koyebClient({ "/v1/services": {}, "/v1/apps": {} }) }), "no results");
});

test("service_status shows the service, its active deployment, and that deployment's live instances", async () => {
  const seen: string[] = [];
  const client = koyebClient(
    {
      "/v1/services/svc-1": { service: SERVICE },
      "/v1/deployments/dep-1": { deployment: { id: "dep-1", status: "HEALTHY", messages: [], created_at: "2026-12-01T10:00:00Z" } },
      "/v1/instances": {
        instances: [
          { id: "ins-1", status: "HEALTHY", region: "fra", replica_index: 0, messages: ["Instance is healthy"], created_at: "2026-12-01T10:01:00Z" },
          { id: "ins-2", status: "STARTING", region: "was", replica_index: 1, messages: null },
        ],
      },
    },
    seen,
  );
  const status = await serviceStatus(" svc-1 ", { token: "t", client });
  assert.equal(
    status,
    [
      "service  svc-1  api  WEB  HEALTHY  Service is healthy",
      "active deployment  dep-1  HEALTHY  2026-12-01T10:00:00Z",
      "instances:",
      "ins-1  HEALTHY  fra  replica 0  2026-12-01T10:01:00Z  Instance is healthy",
      "ins-2  STARTING  was  replica 1",
    ].join("\n"),
  );
  const instances = new URL(API + seen.find((url) => url.startsWith("/v1/instances"))!).searchParams;
  assert.equal(instances.get("deployment_id"), "dep-1");
  assert.deepEqual(instances.getAll("statuses"), ["ALLOCATING", "STARTING", "HEALTHY", "UNHEALTHY", "STOPPING", "ERROR", "SLEEPING"]);
});

test("service_status shows the latest deployment while it differs, and says when nothing runs", async () => {
  const client = koyebClient({
    "/v1/services/svc-1": { service: { ...SERVICE, status: "DEGRADED", messages: [], latest_deployment_id: "dep-2" } },
    "/v1/deployments/dep-1": { deployment: { id: "dep-1", status: "HEALTHY" } },
    "/v1/deployments/dep-2": { deployment: { id: "dep-2", status: "ERROR", messages: ["Build failed", "exit code 1"] } },
    "/v1/instances": { instances: [] },
  });
  assert.equal(
    await serviceStatus("svc-1", { token: "t", client }),
    [
      "service  svc-1  api  WEB  DEGRADED",
      "active deployment  dep-1  HEALTHY",
      "latest deployment  dep-2  ERROR  Build failed; exit code 1",
      "no running instances",
    ].join("\n"),
  );
  await assert.rejects(() => serviceStatus("  ", { token: "t", client }), /service_id is required/);
  await assert.rejects(
    () => serviceStatus("missing", { token: "t", client }),
    (error: unknown) => error instanceof KoyebError && error.status === 404 && error.message === "not found",
  );
});

test("logs asks for the newest lines and returns them oldest first", async () => {
  const seen: string[] = [];
  const client = koyebClient(
    {
      "/v1/streams/logs/query": {
        data: [
          { created_at: "2026-12-01T10:00:02Z", msg: "second\n", labels: { stream: "stderr" } },
          { created_at: "2026-12-01T10:00:01Z", msg: "first", labels: { stream: "stdout" } },
        ],
        pagination: { has_more: false },
      },
    },
    seen,
  );
  const lines = await logs(
    { service_id: "svc-1", instance_id: "ins-1", stream: "stderr", text: "boom", start: "2026-12-01T10:00:00Z", limit: 9999 },
    { token: "t", client },
  );
  assert.equal(lines, "2026-12-01T10:00:01Z  stdout  first\n2026-12-01T10:00:02Z  stderr  second");
  assert.deepEqual(Object.fromEntries(new URL(API + seen[0]!).searchParams), {
    service_id: "svc-1",
    instance_ids: "ins-1",
    type: "runtime",
    streams: "stderr",
    text: "boom",
    start: "2026-12-01T10:00:00Z",
    order: "desc",
    limit: "500",
  });
  await logs({ deployment_id: "dep-1", type: "build" }, { token: "t", client });
  assert.equal(seen[1], "/v1/streams/logs/query?deployment_id=dep-1&type=build&order=desc&limit=100");
});

test("build logs of a service are read from its latest deployment", async () => {
  const seen: string[] = [];
  const client = koyebClient(
    {
      "/v1/services/svc-1": { service: { id: "svc-1", active_deployment_id: "dep-1", latest_deployment_id: "dep-2" } },
      "/v1/services/svc-2": { service: { id: "svc-2" } },
      "/v1/streams/logs/query": { data: [] },
    },
    seen,
  );
  await logs({ service_id: "svc-1", type: "build" }, { token: "t", client });
  assert.deepEqual(seen, [
    "/v1/services/svc-1",
    "/v1/streams/logs/query?service_id=svc-1&deployment_id=dep-2&type=build&order=desc&limit=100",
  ]);
  await assert.rejects(() => logs({ service_id: "svc-2", type: "build" }, { token: "t", client }), /the service has no deployment/);
  await assert.rejects(
    () => logs({ instance_id: "ins-1", type: "build" }, { token: "t", client }),
    /build logs need service_id or deployment_id/,
  );
});

test("logs needs a service, a deployment or an instance, and says when a period holds more or nothing", async () => {
  const client = koyebClient({});
  await assert.rejects(() => logs({ text: "boom" }, { token: "t", client }), /service_id, deployment_id, or instance_id is required/);
  assert.equal(formatLogs({}), "no log lines");
  assert.equal(
    formatLogs({ data: [{ created_at: "2026-12-01T10:00:01Z", msg: "first" }], pagination: { has_more: true } }),
    "earlier lines not shown\n2026-12-01T10:00:01Z  first",
  );
});

test("a response that does not match its schema is refused", async () => {
  const client = koyebClient({ "/v1/services": { services: "none" }, "/v1/apps": {} });
  await assert.rejects(
    () => listServices({}, { token: "t", client }),
    (error: unknown) =>
      error instanceof KoyebError && /^Koyeb returned an unexpected response at \/services: /.test(error.message),
  );
});

test("the adapter refuses a call without a token and answers a Koyeb failure as a ConnectorError", async () => {
  const ctx = adapterContext(mockFetch(() => ({ status: 403, json: { message: "forbidden" } })));
  await assert.rejects(
    () => KOYEB.adapter.call!("list_services", {}, {}, ctx),
    (error: unknown) => error instanceof ConnectorError && error.status === 401 && error.message === "Koyeb API token is missing",
  );
  await assert.rejects(
    () => KOYEB.adapter.call!("service_status", { service_id: "svc-1" }, { token: "t" }, ctx),
    (error: unknown) => error instanceof ConnectorError && error.status === 403 && error.message === "forbidden",
  );
  await assert.rejects(
    () => KOYEB.adapter.call!("logs", { service_id: "svc-1", limit: "many" }, { token: "t" }, ctx),
    (error: unknown) => error instanceof ConnectorError && error.status === 422,
  );
  const validating = adapterContext(
    koyebClient({ "/v1/apps": { apps: [{ organization_id: "org-1" }] }, "/v1/organizations/org-1": { organization: { name: "acme" } } }),
  );
  assert.equal(await KOYEB.adapter.validate!({ token: "t" }, validating), "acme");
  await assert.rejects(
    () => KOYEB.adapter.validate!({ token: "t" }, ctx),
    (error: unknown) => error instanceof ConnectorError && error.status === 403,
  );
});
