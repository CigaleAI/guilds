import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeMasterKey } from "../../src/config/index.js";
import { encryptPayload } from "../../src/credentials/crypto.js";
import type { ConnectorRow } from "../../src/db/connectors.js";
import type { McpConnectionRow } from "../../src/db/mcp.js";
import type { JsonObject, JsonValue } from "../../src/lib/json.js";
import { lookupProperties, settingsComplete, validateSettings } from "../../src/connectors/settings.js";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  effectiveTool,
  installedManifests,
  loadConnector,
  serverTools,
  type LoadedConnector,
} from "../../src/connectors/servers.js";
import { CONNECTORS, installConnectors } from "../../src/connectors/index.js";
import { defaultSearchServer, isSearchable, storageHint } from "../../src/connectors/builder.js";
import { readBuilderSystemTemplate } from "../../src/conversation/templates.js";
import { CORE_INTEGRATIONS, integrationStatuses } from "../../src/instance/integrations.js";
import { composeSystemPrompt, connectorGuidance } from "../../src/prompts/index.js";
import { loadManifest, ManifestError } from "../../src/connectors/manifest.js";
import { ConnectorRegistry, ConnectorRegistryError } from "../../src/connectors/registry.js";
import { CORE_STATE_KEYS } from "../../src/state/index.js";
import { ConnectorError, type ConnectorContext, type ConnectorTool, type RemoteSession } from "../../src/connectors/types.js";
import { adapterTool, toolsAdapter } from "../../src/connectors/tools.js";
import { offeredParameters } from "../../src/lib/tool-schema.js";
import { Type } from "typebox";
import drive from "../../src/connectors/drive/adapter.js";
import opensea from "../../src/connectors/opensea/adapter.js";
import { McpError } from "../../src/mcp/errors.js";
import { McpPool, STATE_TIMEOUT_MS, type ConnectorLogin } from "../../src/mcp/pool.js";
import { isReadOnlyRemote } from "../../src/connectors/servers.js";
import { HEX_MASTER_KEY } from "../helpers/env.js";
import { mockFetch } from "../helpers/http.js";
import { QUOTES, WITH_QUOTES } from "../helpers/quotes.js";
import { endpointManifest } from "../helpers/registry.js";
import { serverRow } from "../helpers/servers.js";
import { connectionRow } from "../helpers/servers.js";
import { MemoryMcpDatabase } from "../helpers/mcp-database.js";
import { restoreConnectorsAfterEach, runConnectors } from "../helpers/installed.js";
import { emptyRunState } from "../helpers/state.js";

restoreConnectorsAfterEach();

/** Whether a tool a login of `server` lists starts Off, its listing giving `destructiveHint`. */
function startsOff(server: LoadedConnector, name: string, destructiveHint: boolean | null = null): boolean {
  const tool = effectiveTool(server, { name, description: "", input_schema: { type: "object" }, destructive_hint: destructiveHint });
  assert.ok(tool, name);
  return !tool.default_enabled;
}

const KEY = decodeMasterKey(HEX_MASTER_KEY);

function remoteOf(overrides: Partial<RemoteSession> = {}): RemoteSession {
  return {
    initialize: async () => ({ name: "", instructions: "" }),
    list: async () => [],
    call: async () => "",
    ...overrides,
  };
}

function contextOf(overrides: Partial<ConnectorContext> = {}): ConnectorContext {
  return {
    http: mockFetch(() => ({ status: 500, json: {} })),
    remote: remoteOf(),
    connection_id: "conn_1",
    settings: {},
    ...overrides,
  };
}

const CONNECTORS_DIR = fileURLToPath(new URL("../../src/connectors/", import.meta.url));
const FOLDERS = readdirSync(CONNECTORS_DIR).filter((name) => statSync(path.join(CONNECTORS_DIR, name)).isDirectory());

test("every connector folder holds a valid manifest named after it, and the core list has it", () => {
  assert.equal(FOLDERS.length, CONNECTORS.entries().length);
  for (const folder of FOLDERS) {
    const raw: JsonValue = JSON.parse(readFileSync(path.join(CONNECTORS_DIR, folder, "connector.json"), "utf8"));
    const entry = CONNECTORS.bySlug(folder);
    assert.ok(entry, folder);
    const manifest = loadManifest(raw, folder, entry.adapter.tools);
    assert.equal(entry.id, `mcp_${folder}`);
    assert.deepEqual(entry.manifest, manifest);
    assert.ok(manifest.endpoint || existsSync(path.join(CONNECTORS_DIR, folder, "adapter.ts")) || !manifest.tools?.length, folder);
  }
  assert.throws(() => loadManifest({ ...CONNECTORS.bySlug("qonto")!.manifest }, "other"), ManifestError);
});

test("a manifest declares a key or a client of its own within the rules", () => {
  const own = loadManifest(
    endpointManifest("acme", {
      auth: { kind: "token", fields: [{ name: "cert", label: "Certificate", multiline: true }], instance: { own: true } },
    }),
  );
  assert.deepEqual(own.auth.instance, { own: true });
  assert.equal(own.auth.fields?.[0]?.multiline, true);
  const configured = loadManifest(endpointManifest("portal", { auth: { kind: "oauth", oauth: { strategy: "configured" } } }));
  assert.equal(configured.auth.oauth?.provider, undefined);
  const shipped = loadManifest({
    ...endpointManifest("mail", { auth: { kind: "oauth", oauth: { strategy: "configured", provider: "google-connectors" } } }),
    endpoint: undefined,
  });
  assert.equal(shipped.auth.oauth?.provider, "google-connectors", "a provider brings its own discovery");
  const refused = (raw: JsonObject, pattern: RegExp) =>
    assert.throws(() => loadManifest(raw), (error: unknown) => error instanceof ManifestError && pattern.test(error.message));
  refused(
    endpointManifest("acme", { auth: { kind: "oauth", oauth: { strategy: "dynamic" }, instance: { own: true } } }),
    /connector acme declares a platform key of its own without token auth/,
  );
  refused(
    { ...endpointManifest("portal", { auth: { kind: "oauth", oauth: { strategy: "configured" } } }), endpoint: undefined },
    /connector portal signs in with a configured client of its own and needs an endpoint to discover its authorization server/,
  );
  refused(endpointManifest("acme", { auth: { kind: "token", instance: { own: false } } }), /auth\/instance/);
  refused(endpointManifest("acme", { auth: { kind: "token", instance: { integration: "web-search" } } }), /auth\/instance/);
  refused(endpointManifest("acme", { auth: { kind: "token", instance: { own: true, integration: "web-search", field: "api_key" } } }), /auth\/instance/);
  refused(endpointManifest("acme", { auth: { kind: "token", fields: [{ name: "k", label: "K", multiline: "yes" }] } }), /multiline/);
});

test("manifests keep their tools, endpoints, settings, and state within the rules", () => {
  for (const entry of CONNECTORS.entries()) {
    const { manifest, adapter } = entry;
    const names = (manifest.tools ?? []).map((tool) => tool.name);
    assert.equal(new Set(names).size, names.length, manifest.slug);
    for (const tool of manifest.tools ?? []) {
      assert.equal(tool.input_schema.type, "object", `${manifest.slug} ${tool.name}`);
    }
    if (manifest.endpoint) {
      assert.match(manifest.endpoint.url, /^https:\/\//, manifest.slug);
    }
    if (manifest.settings_schema) {
      assert.equal(manifest.settings_schema.type, "object", manifest.slug);
    }
    if (manifest.state) {
      assert.ok(!CORE_STATE_KEYS.has(manifest.state.key), manifest.slug);
    }
    assert.equal(Boolean(manifest.state), Boolean(adapter.state), manifest.slug);
    if (!manifest.endpoint && (adapter.list || manifest.tools?.length)) {
      assert.ok(adapter.call, manifest.slug);
    }
  }
  for (const entry of CONNECTORS.entries()) {
    const server = serverRow("custom", { id: entry.id, slug: entry.manifest.slug, tool_prefix: entry.manifest.slug });
    for (const tool of serverTools(server)) {
      if (tool.mutating) {
        assert.equal(tool.default_enabled, false, `${entry.manifest.slug} ${tool.remote_name}`);
      }
    }
  }
});

test("an endpoint's headers are custom headers, each named once and apart from the credential's", () => {
  const withHeaders = (headers: Record<string, string>, auth: JsonObject = { kind: "token" }) =>
    endpointManifest("portal", { endpoint: { url: "https://mcp.example.com/mcp", headers }, auth });
  assert.deepEqual(loadManifest(withHeaders({ "X-Toolsets": "a,b" })).endpoint?.headers, { "X-Toolsets": "a,b" });
  for (const [headers, auth] of [
    [{ Accept: "text/plain" }, undefined],
    [{ "X-Toolsets": "a", "x-toolsets": "b" }, undefined],
    [{ "x-api-key": "other" }, { kind: "token", header: { name: "X-API-Key", prefix: "" } }],
  ] as const) {
    assert.throws(() => loadManifest(withHeaders(headers, auth)), ManifestError, JSON.stringify(headers));
  }
});

test("a connector row loads with its overrides applied over the manifest", () => {
  const notion = CONNECTORS.bySlug("notion")!;
  const row: ConnectorRow = {
    id: "mcp_notion",
    slug: "notion",
    tool_prefix: "notion",
    owner_org_id: null,
    manifest: notion.manifest,
    source: "core",
    version: "",
    verified: true,
    experimental: false,
    publisher: "guilds",
    enabled: false,
    oauth_client: { client_id: "c1", client_secret: null, redirect_uris: [] },
    overrides: { description: "Our wiki.", tools: { "notion-search": { default: true, description: "Search it." } } },
    installed_at: "2026-10-12T09:00:00.000Z",
    updated_at: "2026-10-12T09:00:00.000Z",
  };
  const server = loadConnector(row);
  assert.equal(server.description, "Our wiki.");
  assert.equal(server.enabled, false);
  assert.deepEqual(server.config, { url: "https://mcp.notion.com/mcp", oauth_client: { client_id: "c1", client_secret: null, redirect_uris: [] } });
  assert.equal(server.oauth_strategy, "dynamic");
  assert.equal(server.upstream.description, notion.manifest.description);
  assert.equal(startsOff(server, "notion-search"), false);
  assert.equal(startsOff(server, "notion-create-pages"), true);
  const qonto = loadConnector({ ...row, id: "mcp_qonto", slug: "qonto", manifest: CONNECTORS.bySlug("qonto")!.manifest, overrides: {} });
  assert.equal(startsOff(qonto, "upload_invoice"), true);
  assert.equal(startsOff(qonto, "list_bank_accounts"), false);
});

test("a logo is a 24x24 currentColor mark", () => {
  for (const folder of FOLDERS) {
    const file = path.join(CONNECTORS_DIR, folder, "logo.svg");
    if (existsSync(file)) {
      const svg = readFileSync(file, "utf8");
      assert.match(svg, /viewBox="0 0 24 24"/, folder);
      assert.match(svg, /currentColor/, folder);
      assert.doesNotMatch(svg, /<script|on[a-z]+=/i, folder);
    }
  }
});

test("the registry refuses an entry that cannot run", () => {
  const x = CONNECTORS.bySlug("x")!;
  assert.throws(() => new ConnectorRegistry([{ ...x, adapter: {} }]), ConnectorRegistryError);
  assert.throws(() => new ConnectorRegistry([{ ...QUOTES, adapter: {} }]), /no state hook/);
  const notion = CONNECTORS.bySlug("notion")!;
  assert.throws(() => new ConnectorRegistry([{ ...notion, adapter: { state: async () => 1 } }]), /no state in its manifest/);
  assert.throws(() => CONNECTORS.with([x]), /registered twice/);
});

/** A tool `search` that answers with the query it was given. */
const ECHO_SEARCH = adapterTool({
  name: "search",
  parameters: Type.Object({ query: Type.String(), limit: Type.Optional(Type.Integer()) }),
  run: async ({ query, limit }) => `${query} ${limit ?? "-"}`,
});

test("a tool the code runs takes its input schema from its parameters; an endpoint tool carries its own", () => {
  const tavily = CONNECTORS.bySlug("tavily")!;
  const [search] = tavily.adapter.tools ?? [];
  assert.ok(search);
  assert.deepEqual(tavily.manifest.tools?.find((tool) => tool.name === "search")?.input_schema, offeredParameters(search.parameters));
  const source = (tools: JsonValue[]): JsonObject => ({ ...endpointManifest("acme"), endpoint: undefined, tools });
  const plain = { name: "plain", description: "Plain.", input_schema: { type: "object", properties: {} } };
  assert.deepEqual(loadManifest(source([{ name: "search", description: "Search.", mutating: false }, plain]), "acme", [ECHO_SEARCH]).tools, [
    {
      name: "search",
      description: "Search.",
      mutating: false,
      input_schema: { type: "object", properties: { query: { type: "string" }, limit: { type: "integer" } }, required: ["query"] },
    },
    plain,
  ]);
  const refused = (raw: JsonObject, pattern: RegExp) =>
    assert.throws(() => loadManifest(raw, "acme", [ECHO_SEARCH]), (error: unknown) => error instanceof ManifestError && pattern.test(error.message));
  refused(source([{ ...plain, name: "search" }]), /^connector acme tool search lists an input_schema; its code declares its parameters$/);
  refused(source([{ name: "plain", description: "Plain." }]), /^connector acme tool plain has no input_schema, and no code runs it$/);
  refused(source([{ ...plain, input_schema: { type: "string" } }]), /^connector acme tool plain input schema must be an object$/);
});

test("the registry refuses code that runs a tool a connector without an endpoint does not list", () => {
  const tavily = CONNECTORS.bySlug("tavily")!;
  const unlisted = adapterTool({ name: "other", parameters: Type.Object({}), run: async () => "" });
  assert.throws(
    () => new ConnectorRegistry([{ ...tavily, adapter: toolsAdapter([...tavily.adapter.tools!, unlisted]) }]),
    /connector tavily runs tool other, which its manifest does not list$/,
  );
  const drive = CONNECTORS.bySlug("drive")!;
  assert.equal(drive.manifest.tools, undefined);
  assert.ok(drive.adapter.tools?.length, "the endpoint lists the tools Drive's code runs");
  assert.doesNotThrow(() => new ConnectorRegistry([drive]));
});

test("a tools adapter decodes each call against its tool's parameters and refuses another name", async () => {
  const adapter = toolsAdapter([ECHO_SEARCH]);
  const ctx = contextOf();
  assert.equal(await adapter.call!("search", { query: "q", limit: null }, {}, ctx), "q -");
  assert.equal(await adapter.call!("search", { query: "q", limit: 3 }, {}, ctx), "q 3");
  const refused = (status: number, pattern: RegExp) => (error: unknown) =>
    error instanceof ConnectorError && error.status === status && pattern.test(error.message);
  await assert.rejects(adapter.call!("search", {}, {}, ctx), refused(422, /^query is required$/));
  await assert.rejects(adapter.call!("search", { query: 1 }, {}, ctx), refused(422, /^\/query: /));
  await assert.rejects(adapter.call!("other", {}, {}, ctx), refused(404, /^unknown tool other$/));
  const remote = toolsAdapter([ECHO_SEARCH], { call: async (name) => `remote ${name}` });
  assert.equal(await remote.call!("other", {}, {}, ctx), "remote other");
});

test("the registry finds a server row by id, then by slug", () => {
  assert.equal(CONNECTORS.forServer({ id: "mcp_qonto", slug: "other" })?.manifest.slug, "qonto");
  assert.equal(CONNECTORS.forServer(serverRow("qonto"))?.manifest.slug, "qonto");
  assert.equal(CONNECTORS.forServer({ id: "mcp_custom", slug: "custom" }), null);
});

test("Drive's listing rewrites the two byte tools", async () => {
  const listed = await drive.list!({}, contextOf({
    remote: remoteOf({
      list: async () => [
        { name: "create_file", description: "base64", input_schema: {} },
        { name: "download_file_content", description: "base64", input_schema: {} },
        { name: "search_files", description: "search", input_schema: { type: "object" } },
      ],
    }),
  }));
  assert.match(listed[0]!.description, /file_path/);
  assert.match(listed[1]!.description, /file_path/);
  assert.deepEqual(listed[2], { name: "search_files", description: "search", input_schema: { type: "object" } });
});

test("Drive runs its file tools itself and forwards the rest inside the folder", async () => {
  const forwarded: Array<[string, Record<string, unknown>]> = [];
  const urls: string[] = [];
  const ctx = contextOf({
    settings: { folder_id: "folder_1" },
    http: mockFetch((url) => {
      urls.push(url);
      return { status: 200, json: { files: [] } };
    }),
    remote: remoteOf({
      call: async (name, args) => {
        forwarded.push([name, args]);
        return "remote";
      },
    }),
  });
  const recent = await drive.call!("list_recent_files", {}, { access_token: "ya29" }, ctx);
  assert.equal(recent, JSON.stringify({ files: [] }));
  assert.ok(urls.every((url) => url.startsWith("https://www.googleapis.com/drive/v3/files")));
  assert.equal(forwarded.length, 0);
  assert.equal(await drive.call!("get_drive_info", { verbose: true }, { access_token: "ya29" }, ctx), "remote");
  assert.deepEqual(forwarded, [["get_drive_info", { verbose: true }]]);
});

test("Drive refuses a call with no folder and folder errors are 422", async () => {
  await assert.rejects(
    () => drive.call!("search_files", {}, { access_token: "ya29" }, contextOf()),
    (error: unknown) => error instanceof ConnectorError && error.status === 422,
  );
  await assert.rejects(
    () =>
      drive.call!(
        "search_files",
        { query: "not 'folder_1' in parents" },
        { access_token: "ya29" },
        contextOf({ settings: { folder_id: "folder_1" } }),
      ),
    (error: unknown) => error instanceof ConnectorError && error.status === 422,
  );
});

test("OpenSea's validate rejects a key that lists only the instant-key tool", async () => {
  const listing = (names: string[]) =>
    contextOf({
      remote: remoteOf({
        list: async () => names.map((name): ConnectorTool => ({ name, description: "", input_schema: {} })),
      }),
    });
  await assert.rejects(
    () => opensea.validate!({ token: "bad" }, listing(["get_instant_api_key"])),
    (error: unknown) => error instanceof ConnectorError && error.status === 401,
  );
  assert.equal(await opensea.validate!({ token: "ok" }, listing(["get_instant_api_key", "search"])), "");
});

test("a REST adapter's upstream 401 reaches the pool as an McpError", async () => {
  process.env.SECRETS_MASTER_KEY = HEX_MASTER_KEY;
  const pool = new McpPool(new MemoryMcpDatabase());
  pool.fetchFn = mockFetch(() => ({ status: 401, json: { error: "invalid key" } }));
  const [ciphertext, nonce] = encryptPayload({ token: "bad" }, KEY);
  await assert.rejects(
    () =>
      pool.syncTools(connectionRow({ id: "conn_cg", status: "connected", ciphertext, nonce }), serverRow("coingecko", { id: "mcp_coingecko", auth: "token" }), { force: true }),
    (error: unknown) => error instanceof McpError && error.status === 401,
  );
});

test("validate checks credentials before a login exists", async () => {
  const pool = new McpPool(new MemoryMcpDatabase());
  runConnectors(CONNECTORS.withAdapter("qonto", {
    async validate(creds: Record<string, string>) {
      assert.deepEqual(creds, { login: "org", secret_key: "secret" });
      return "Elektro";
    },
  }));
  assert.equal(await pool.validate(serverRow("qonto", { id: "mcp_qonto" }), { login: "org", secret_key: "secret" }), "Elektro");
  runConnectors(CONNECTORS.withAdapter("qonto", {
    async validate() {
      throw new ConnectorError("bad key", 401);
    },
  }));
  await assert.rejects(
    () => pool.validate(serverRow("qonto", { id: "mcp_qonto" }), {}),
    (error: unknown) => error instanceof McpError && error.status === 401 && error.message === "bad key",
  );
});

test("lookup runs the adapter's search with the form's credentials", async () => {
  const pool = new McpPool(new MemoryMcpDatabase());
  runConnectors(WITH_QUOTES);
  pool.fetchFn = mockFetch((url, init) => {
    assert.match(url, /\/search\?query=eth$/);
    assert.equal((init?.headers as Record<string, string>).Authorization, "Bearer qk");
    return { status: 200, json: { results: [{ id: "ethereum", name: "Ethereum" }] } };
  });
  const options = await pool.lookup(serverRow("quotes", { id: "mcp_quotes" }), { property: "symbols", q: "eth" }, { token: "qk" });
  assert.deepEqual(options, [{ value: { id: "ethereum", name: "Ethereum" }, label: "Ethereum" }]);
  await assert.rejects(
    () => pool.lookup(serverRow("qonto", { id: "mcp_qonto" }), { property: "symbols", q: "eth" }, {}),
    (error: unknown) => error instanceof McpError && error.status === 404,
  );
});

test("a listed tool carries the endpoint's annotations", async () => {
  process.env.SECRETS_MASTER_KEY = HEX_MASTER_KEY;
  const pool = new McpPool(new MemoryMcpDatabase());
  const seen: ConnectorTool[] = [];
  runConnectors(CONNECTORS.withAdapter("notion", {
    async list(_creds, ctx) {
      seen.push(...(await ctx.remote.list()));
      return seen;
    },
  }));
  pool.session = async () =>
    ({
      async listTools() {
        return [
          { name: "search", description: "", inputSchema: {}, annotations: { readOnlyHint: true } },
          { name: "delete_page", description: "", inputSchema: {}, annotations: { destructiveHint: true } },
        ];
      },
    }) as never;
  const listed = await pool.syncTools(connectionRow({ id: "conn_n", status: "connected" }), serverRow("notion", { id: "mcp_notion", auth: "token" }));
  assert.deepEqual(listed.map((tool) => tool.namespaced_name), ["notion_search", "notion_delete_page"]);
  assert.deepEqual(
    seen.map((tool) => [tool.read_only_hint, tool.destructive_hint]),
    [[true, null], [null, true]],
  );
});

/** An agent's one login: a connected token login to the quotes connector, with `connection` over it. */
function stateLogins(connection: Partial<McpConnectionRow>): ConnectorLogin[] {
  return [
    {
      connection: connectionRow({ id: "conn_pins", mcp_server_id: "mcp_quotes", status: "connected", settings: {}, ...connection }),
      server: serverRow("quotes", { id: "mcp_quotes", auth: "token" }),
    },
  ];
}
const PINNED = [{ id: "ethereum", name: "Ethereum" }];

test("state quotes pinned symbols under the manifest's key and redacts the key", async () => {
  process.env.SECRETS_MASTER_KEY = HEX_MASTER_KEY;
  const [ciphertext, nonce] = encryptPayload({ token: "qk-secret" }, KEY);
  const pool = new McpPool(new MemoryMcpDatabase());
  runConnectors(WITH_QUOTES);
  pool.fetchFn = mockFetch(() => ({ status: 200, json: { ethereum: 3200 } }));
  const state = await pool.state(stateLogins({ ciphertext, nonce, settings: { symbols: PINNED } }));
  assert.deepEqual(state, { quotes: [{ id: "ethereum", price: 3200 }] });
  runConnectors(WITH_QUOTES.withAdapter("quotes", { state: async (creds) => ({ leaked: creds.token }) }));
  assert.deepEqual(await pool.state(stateLogins({ ciphertext, nonce })), {
    quotes: { leaked: "[REDACTED:token]" },
  });
});

test("state is redacted against a login's secrets, not the rest of its payload", async () => {
  process.env.SECRETS_MASTER_KEY = HEX_MASTER_KEY;
  const [ciphertext, nonce] = encryptPayload({ token: "qk-secret", access_token: "at-secret", account: "acme" }, KEY);
  const pool = new McpPool(new MemoryMcpDatabase());
  runConnectors(WITH_QUOTES.withAdapter("quotes", {
    state: async (creds) => ({ owner: creds.account, token: creds.token, access: creds.access_token }),
  }));
  assert.deepEqual(await pool.state(stateLogins({ ciphertext, nonce })), {
    quotes: { owner: "acme", token: "[REDACTED:token]", access: "[REDACTED:access_token]" },
  });
});

test("state leaves out a login with no value and marks a failing hook unavailable", async () => {
  process.env.SECRETS_MASTER_KEY = HEX_MASTER_KEY;
  const [ciphertext, nonce] = encryptPayload({ token: "qk" }, KEY);
  const pool = new McpPool(new MemoryMcpDatabase());
  runConnectors(WITH_QUOTES);
  assert.deepEqual(await pool.state(stateLogins({ ciphertext, nonce })), {});
  runConnectors(WITH_QUOTES.withAdapter("quotes", {
    state: async () => {
      throw new ConnectorError("quota exhausted", 429);
    },
  }));
  assert.deepEqual(await pool.state(stateLogins({ ciphertext, nonce })), {
    quotes: { unavailable: "state hook failed" },
  });
  assert.deepEqual(await pool.state([]), {}, "a connector none of the agent's logins signs into adds nothing");
  runConnectors(WITH_QUOTES.withAdapter("quotes", { state: async () => "x".repeat(40_000) }));
  const big = await pool.state(stateLogins({ ciphertext, nonce }));
  assert.match(String((big.quotes as { unavailable: string }).unavailable), /exceeds/);
});

test("a state hook that outlives the budget yields unavailable", async (t) => {
  process.env.SECRETS_MASTER_KEY = HEX_MASTER_KEY;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const [ciphertext, nonce] = encryptPayload({ token: "qk" }, KEY);
  const pool = new McpPool(new MemoryMcpDatabase());
  runConnectors(WITH_QUOTES.withAdapter("quotes", { state: () => new Promise(() => undefined) }));
  const pending = pool.state(stateLogins({ ciphertext, nonce }));
  for (let tick = 0; tick < 20; tick += 1) {
    await Promise.resolve();
  }
  t.mock.timers.tick(STATE_TIMEOUT_MS);
  assert.deepEqual(await pending, { quotes: { unavailable: `timed out after ${STATE_TIMEOUT_MS} ms` } });
});

test("the builder names searchable workspaces and systems of record from manifests", () => {
  const template = readBuilderSystemTemplate();
  assert.doesNotMatch(template, /\{\{[A-Z_]+\}\}/);
  assert.match(template, /searchable workspace\s+\(Notion\)/);
  assert.match(template, /- Notion: Its pages and databases/);
  assert.equal(defaultSearchServer(), "notion");
  assert.equal(isSearchable("mcp_notion"), true);
  assert.equal(isSearchable("gmail"), false);
  assert.match(storageHint(), /such as Notion hold long-lived records/);
});

test("a connector's prompt guidance renders only when its tools are offered", () => {
  const notion = CONNECTORS.bySlug("notion")!;
  const guided = { ...notion, id: "mcp_guided", manifest: { ...notion.manifest, slug: "guided", prompt: { guidance: "Cite the page you read." } } };
  installConnectors([guided]);
  try {
    assert.deepEqual(connectorGuidance(["guided"]), ["Cite the page you read."]);
    assert.deepEqual(connectorGuidance(["notion"]), []);
    const prompt = composeSystemPrompt("Be brief.", "Work.", emptyRunState(), "", undefined, { guidance: connectorGuidance(["guided"]) });
    assert.match(prompt, /<guidelines>\nBe brief\.\n\nCite the page you read\.\n<\/guidelines>/);
  } finally {
    installConnectors([]);
  }
});

test("an integration lists the connectors whose manifests require it", () => {
  const statuses = integrationStatuses(CORE_INTEGRATIONS, installedManifests(), {});
  assert.deepEqual(statuses.find((item) => item.id === "google-connectors")?.provides.connectors, ["gmail", "drive"]);
  assert.deepEqual(statuses.find((item) => item.id === "github-app")?.provides.connectors, ["github"]);
});

test("settings are checked against the manifest's schema", () => {
  const schema = QUOTES.manifest.settings_schema!;
  assert.doesNotThrow(() => validateSettings(schema, { symbols: [{ id: "bitcoin", name: "Bitcoin" }] }));
  assert.throws(() => validateSettings(schema, "symbols"), /settings must be object/);
  assert.throws(() => validateSettings(schema, { symbols: "bitcoin" }), /settings.symbols must be array/);
  assert.throws(() => validateSettings(schema, {}), /settings.symbols is required/);
  assert.throws(() => validateSettings(schema, { symbols: [] }), /at least 1/);
  assert.throws(() => validateSettings(schema, { symbols: [{ id: "Bad Id" }] }), /must match/);
  assert.throws(() => validateSettings(schema, { symbols: [{ id: "x" }], extra: 1 }), /not a setting/);
  assert.equal(settingsComplete(schema, {}), false);
  assert.equal(settingsComplete(schema, { symbols: [] }), true);
  assert.equal(settingsComplete(undefined, {}), true);
  assert.deepEqual(lookupProperties(schema), ["symbols"]);
  assert.deepEqual(lookupProperties(CONNECTORS.bySlug("drive")!.manifest.settings_schema), ["folder_id"]);
});

test("a listed tool the manifest does not name starts by its annotations and its name", () => {
  const server = serverRow("acme", { id: "mcp_acme", tool_prefix: "acme" });
  assert.equal(startsOff(server, "search_orders"), false);
  assert.equal(startsOff(server, "search_orders", false), false);
  assert.equal(startsOff(server, "search_orders", true), true);
  assert.equal(startsOff(server, "cancelOrder"), true);
  assert.equal(startsOff(server, "delete-page"), true);
  const edited = serverRow("custom", { ...server, overrides: { tools: { cancelOrder: { default: true }, search_orders: { default: false } } } });
  assert.equal(startsOff(edited, "cancelOrder"), false);
  assert.equal(startsOff(edited, "search_orders"), true);
  const opensea = serverRow("opensea", { id: "mcp_opensea", tool_prefix: "opensea" });
  assert.equal(startsOff(opensea, "get_favorites"), true);
  assert.equal(startsOff(opensea, "search"), false);
});

test("Studio trusts readOnlyHint only on a verified connector", () => {
  assert.equal(isReadOnlyRemote(serverRow("acme", { verified: true }), "cancel_order", true), true);
  assert.equal(isReadOnlyRemote(serverRow("acme", { verified: false }), "cancel_order", true), false);
  assert.equal(isReadOnlyRemote(serverRow("acme", { verified: false }), "list_orders", null), true);
  assert.equal(isReadOnlyRemote(serverRow("opensea", { verified: true }), "get_favorites", true), false);
});

test("a sync keeps each listed tool's annotations", async () => {
  process.env.SECRETS_MASTER_KEY = HEX_MASTER_KEY;
  const db = new MemoryMcpDatabase();
  const pool = new McpPool(db);
  pool.session = async () =>
    ({
      async listTools() {
        return [
          { name: "find", description: "", inputSchema: {}, annotations: { readOnlyHint: true } },
          { name: "wipe", description: "", inputSchema: {}, annotations: { destructiveHint: true } },
        ];
      },
    }) as never;
  await pool.syncTools(
    connectionRow({ id: "conn_acme", status: "connected", owner_scope: "org", owner_id: "org_1" }),
    serverRow("acme", { id: "mcp_acme", tool_prefix: "acme", auth: "token" }),
  );
  assert.deepEqual(
    db.tools.map((tool) => [tool.remote_name, tool.read_only_hint, tool.destructive_hint]),
    [["find", true, null], ["wipe", null, true]],
  );
  assert.deepEqual([...db.bindings.values()].map((binding) => binding.catalog_id), ["acme_wipe"]);
});

test("GitHub's State names the repositories a login picked as the owner and repo its tools take", async () => {
  const github = CONNECTORS.bySlug("github")!;
  const settings = {
    repositories: [
      { name: "shop", url: "https://github.com/acme/shop", default_branch: "main", remote_id: 101 },
      { name: "docs", url: "https://github.com/acme/docs.git", default_branch: "trunk" },
    ],
  };
  assert.equal(github.manifest.state?.key, "github_repositories");
  assert.deepEqual(await github.adapter.state!({}, contextOf({ settings })), [
    { owner: "acme", repo: "shop", default_branch: "main" },
    { owner: "acme", repo: "docs", default_branch: "trunk" },
  ]);
  assert.equal(await github.adapter.state!({}, contextOf({ settings: {} })), null, "a login with none picked adds no key");
});
