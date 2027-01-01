/** Secrets, connectors and their manifests, connections and their tools and calls, bindings, a guild's repositories, and the model and integration keys. */
import {
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  unique,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { Type, type Static } from "typebox";
import { sql } from "drizzle-orm";
import { agents } from "./agents.js";
import { bytea, timestamptz } from "./columns.js";
import { guilds, orgs, users } from "./organisations.js";
import { JsonValueSchema, type JsonValue } from "../../lib/json.js";
import { isToolSchema, type ToolSchema } from "../../lib/tool-schema.js";

/** A connector slug: also the folder name, the server id after `mcp_`, and a folder connector's tool prefix. */
export const SLUG_PATTERN = "^[a-z][a-z0-9_]{0,62}$";

/**
 * A tool's input as a JSON Schema object, every keyword tool calling reads checked at every depth:
 * the refinement runs isToolSchema, so Value.Check agrees with the type.
 */
export const ToolInputSchema = Type.Refine(
  Type.Unsafe<ToolSchema>({ type: "object" }),
  isToolSchema,
  () => "must be a JSON Schema object",
);

export type ToolInputSchema = ToolSchema;

/** A header an endpoint's session sends beside its credential: a custom `X-` header, letters, digits, and dashes. */
const HEADER_NAME_PATTERN = "^[Xx]-[A-Za-z0-9-]+$";

/** What a manifest says of a tool beside its input schema: its name, its description, and whether it changes anything. */
const TOOL_FIELDS = {
  name: Type.String({ minLength: 1 }),
  description: Type.String(),
  mutating: Type.Optional(Type.Boolean()),
};

/**
 * A tool as a `connector.json` lists it. A tool the connector's code runs has no `input_schema`
 * here: the loader takes it from the parameters the code declares. A tool the endpoint runs
 * carries its own.
 */
const ListedTool = Type.Object({ ...TOOL_FIELDS, input_schema: Type.Optional(ToolInputSchema) }, { additionalProperties: false });

/** A tool of a loaded manifest: what its listing says, with the JSON Schema of its input. */
const ManifestTool = Type.Object({ ...TOOL_FIELDS, input_schema: ToolInputSchema }, { additionalProperties: false });

/** A type name a settings schema may give a value. */
const SettingsTypeName = Type.Union([
  Type.Literal("object"),
  Type.Literal("array"),
  Type.Literal("string"),
  Type.Literal("number"),
  Type.Literal("integer"),
  Type.Literal("boolean"),
]);

export type SettingsTypeName = Static<typeof SettingsTypeName>;

const Count = Type.Optional(Type.Integer({ minimum: 0 }));

/**
 * The JSON Schema of a login's settings, or of a part of them: the keywords the settings form
 * shows and a login's settings are checked against, each holding what JSON Schema puts there.
 * `x-lookup` marks a property the adapter's `lookup` fills. Another keyword is kept and checks
 * nothing.
 */
export const SettingsSchema = Type.Cyclic(
  {
    SettingsSchema: Type.Object({
      type: Type.Optional(SettingsTypeName),
      title: Type.Optional(Type.String()),
      description: Type.Optional(Type.String()),
      properties: Type.Optional(Type.Record(Type.String(), Type.Ref("SettingsSchema"))),
      required: Type.Optional(Type.Array(Type.String())),
      additionalProperties: Type.Optional(Type.Boolean()),
      items: Type.Optional(Type.Ref("SettingsSchema")),
      minItems: Count,
      maxItems: Count,
      minLength: Count,
      maxLength: Count,
      pattern: Type.Optional(Type.String()),
      enum: Type.Optional(Type.Array(JsonValueSchema)),
      "x-lookup": Type.Optional(Type.Boolean()),
    }),
  },
  "SettingsSchema",
);

export type SettingsSchema = Static<typeof SettingsSchema>;

const AuthField = Type.Object(
  {
    name: Type.String({ pattern: "^[a-z][a-z0-9_]*$" }),
    label: Type.String({ minLength: 1 }),
    secret: Type.Optional(Type.Boolean()),
    optional: Type.Optional(Type.Boolean()),
    multiline: Type.Optional(Type.Boolean()),
    placeholder: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);

const Auth = Type.Object(
  {
    kind: Type.Union([Type.Literal("token"), Type.Literal("oauth"), Type.Literal("none")]),
    fields: Type.Optional(Type.Array(AuthField, { minItems: 1 })),
    header: Type.Optional(Type.Object({ name: Type.String({ minLength: 1 }), prefix: Type.String() }, { additionalProperties: false })),
    oauth: Type.Optional(
      Type.Object(
        {
          strategy: Type.Union([Type.Literal("dynamic"), Type.Literal("configured"), Type.Literal("github_app")]),
          provider: Type.Optional(Type.String({ minLength: 1 })),
          scopes: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
        },
        { additionalProperties: false },
      ),
    ),
    instance: Type.Optional(
      Type.Union([
        Type.Object(
          { integration: Type.String({ minLength: 1 }), field: Type.String({ pattern: "^[a-z][a-z0-9_]*$" }) },
          { additionalProperties: false },
        ),
        Type.Object({ own: Type.Literal(true) }, { additionalProperties: false }),
      ]),
    ),
  },
  { additionalProperties: false },
);

export const ManifestSchema = Type.Object(
  {
    slug: Type.String({ pattern: SLUG_PATTERN }),
    display_name: Type.String({ minLength: 1 }),
    endpoint: Type.Optional(
      Type.Object(
        {
          url: Type.String({ minLength: 1 }),
          headers: Type.Optional(
            Type.Record(Type.String({ pattern: HEADER_NAME_PATTERN }), Type.String(), { additionalProperties: false }),
          ),
        },
        { additionalProperties: false },
      ),
    ),
    auth: Auth,
    requires: Type.Optional(Type.Object({ integration: Type.String({ minLength: 1 }) }, { additionalProperties: false })),
    description: Type.String(),
    limitations: Type.Optional(Type.String()),
    setup_hint: Type.Optional(Type.String()),
    tools: Type.Optional(Type.Array(ListedTool)),
    policy: Type.Optional(
      Type.Object(
        {
          default_off: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
          exclude: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
        },
        { additionalProperties: false },
      ),
    ),
    settings_schema: Type.Optional(SettingsSchema),
    state: Type.Optional(
      Type.Object({ key: Type.String({ pattern: "^[a-z][a-z0-9_]*$" }), intro: Type.String({ minLength: 1 }) }, { additionalProperties: false }),
    ),
    builder: Type.Optional(
      Type.Object(
        {
          searchable: Type.Optional(Type.Boolean()),
          role: Type.Optional(Type.String({ minLength: 1 })),
          guidance: Type.Optional(Type.String({ minLength: 1 })),
        },
        { additionalProperties: false },
      ),
    ),
    prompt: Type.Optional(Type.Object({ guidance: Type.String({ minLength: 1 }) }, { additionalProperties: false })),
  },
  { additionalProperties: false },
);

/** A `connector.json` as it is written, which `ManifestSchema` checks. */
export type ManifestSource = Static<typeof ManifestSchema>;
export type ListedTool = Static<typeof ListedTool>;
export type ManifestTool = Static<typeof ManifestTool>;

/** A loaded manifest: its `connector.json`, each tool it lists with its input schema. */
export type Manifest = Omit<ManifestSource, "tools"> & { tools?: ManifestTool[] };
export type AuthField = Static<typeof AuthField>;

/** An admin's edit to one tool, by name: its copy, its schema, and whether it starts On. */
export type ToolOverride = {
  description?: string;
  input_schema?: ToolInputSchema;
  default?: boolean;
};

/** An admin's edits to a connector the box did not write: copy fields and tools, applied on read. */
export type Overrides = {
  display_name?: string;
  description?: string;
  limitations?: string;
  setup_hint?: string;
  tools?: Record<string, ToolOverride>;
};

/** A repository a GitHub login picked for its subscription agents to clone. */
export type RepositorySelection = {
  name: string;
  url: string;
  default_branch: string;
  /** The host's id for the repository, which a rename of it or its owner keeps. */
  remote_id?: number;
};

/**
 * A login's settings: the values its connector's `settings_schema` describes, by property. A
 * GitHub login's also list the repositories it picked; a Drive login's name the folder it picked.
 */
export type ConnectionSettings = { repositories?: RepositorySelection[]; folder_id?: string; [property: string]: JsonValue | undefined };

/** An OAuth client's credentials: its id, and the secret a confidential client holds. */
export type OAuthClientCredentials = { client_id: string; client_secret: string | null };

/** The OAuth client a connector registered with its authorization server, with the redirects it registered. */
export type OAuthClient = OAuthClientCredentials & { redirect_uris: string[] };

export const secrets = pgTable(
  "secrets",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    ciphertext: bytea("ciphertext").notNull(),
    nonce: bytea("nonce").notNull(),
    created_at: timestamptz("created_at").notNull(),
    updated_at: timestamptz("updated_at").notNull(),
    rotated_at: timestamptz("rotated_at").notNull(),
    description: text("description").notNull(),
    org_id: text("org_id").notNull(),
    org_wide: boolean("org_wide").notNull().default(false),
    created_by_user_id: text("created_by_user_id"),
    created_by_agent_id: text("created_by_agent_id"),
  },
  (table) => [
    foreignKey({
      columns: [table.org_id],
      foreignColumns: [orgs.id],
      name: "secrets_org_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.created_by_user_id],
      foreignColumns: [users.id],
      name: "secrets_created_by_user_id_fkey",
    }).onDelete("set null"),
    foreignKey({
      columns: [table.created_by_agent_id],
      foreignColumns: [agents.id],
      name: "secrets_created_by_agent_id_fkey",
    }).onDelete("set null"),
    uniqueIndex("secrets_org_name_unique").on(table.org_id, table.name),
  ],
);

export const secretGrants = pgTable(
  "secret_grants",
  {
    secret_id: text("secret_id").notNull(),
    guild_id: text("guild_id"),
    agent_id: text("agent_id"),
    created_at: timestamptz("created_at").notNull(),
  },
  (table) => [
    check(
      "secret_grants_one_target",
      sql`(${table.guild_id} IS NULL) <> (${table.agent_id} IS NULL)`,
    ),
    foreignKey({
      columns: [table.secret_id],
      foreignColumns: [secrets.id],
      name: "secret_grants_secret_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.guild_id],
      foreignColumns: [guilds.id],
      name: "secret_grants_guild_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.agent_id],
      foreignColumns: [agents.id],
      name: "secret_grants_agent_id_fkey",
    }).onDelete("cascade"),
    uniqueIndex("secret_grants_guild_unique")
      .on(table.secret_id, table.guild_id)
      .where(sql`${table.guild_id} IS NOT NULL`),
    uniqueIndex("secret_grants_agent_unique")
      .on(table.secret_id, table.agent_id)
      .where(sql`${table.agent_id} IS NOT NULL`),
    index("secret_grants_by_guild").on(table.guild_id),
    index("secret_grants_by_agent").on(table.agent_id),
  ],
);

export const connectors = pgTable(
  "connectors",
  {
    id: text("id").primaryKey(),
    slug: text("slug").notNull(),
    tool_prefix: text("tool_prefix").notNull(),
    owner_org_id: text("owner_org_id"),
    manifest: jsonb("manifest").$type<Manifest>().notNull(),
    source: text("source", { enum: ["core", "registry", "local"] }).notNull(),
    version: text("version").notNull().default(""),
    verified: boolean("verified").notNull().default(false),
    experimental: boolean("experimental").notNull().default(false),
    publisher: text("publisher").notNull().default(""),
    enabled: boolean("enabled").notNull().default(true),
    oauth_client: jsonb("oauth_client").$type<OAuthClient>(),
    overrides: jsonb("overrides").$type<Overrides>().notNull().default(sql`'{}'::jsonb`),
    installed_at: timestamptz("installed_at").notNull(),
    updated_at: timestamptz("updated_at").notNull(),
  },
  (table) => [
    check("connectors_source_check", sql`${table.source} IN ('core', 'registry', 'local')`),
    foreignKey({
      columns: [table.owner_org_id],
      foreignColumns: [orgs.id],
      name: "connectors_owner_org_id_fkey",
    }).onDelete("cascade"),
    uniqueIndex("connectors_tool_prefix_key").on(table.tool_prefix),
    uniqueIndex("connectors_platform_slug_key")
      .on(table.slug)
      .where(sql`${table.owner_org_id} IS NULL`),
    uniqueIndex("connectors_org_slug_key")
      .on(table.owner_org_id, table.slug)
      .where(sql`${table.owner_org_id} IS NOT NULL`),
  ],
);

export const mcpConnections = pgTable(
  "mcp_connections",
  {
    id: text("id").primaryKey(),
    mcp_server_id: text("mcp_server_id").notNull(),
    owner_scope: text("owner_scope", { enum: ["platform", "org", "guild", "agent"] }).notNull(),
    owner_id: text("owner_id"),
    guild_id: text("guild_id"),
    agent_id: text("agent_id"),
    account_hint: text("account_hint").notNull().default(""),
    ciphertext: bytea("ciphertext").notNull(),
    nonce: bytea("nonce").notNull(),
    created_at: timestamptz("created_at").notNull(),
    updated_at: timestamptz("updated_at").notNull(),
    rotated_at: timestamptz("rotated_at").notNull(),
    status: text("status", { enum: ["pending", "connected", "disconnected"] }).notNull().default("pending"),
    oauth_state: text("oauth_state"),
    org_id: text("org_id"),
    settings: jsonb("settings").$type<ConnectionSettings>().notNull().default(sql`'{}'::jsonb`),
  },
  (table) => [
    check(
      "mcp_connections_owner_scope_check",
      sql`${table.owner_scope} IN ('platform', 'org', 'guild', 'agent')`,
    ),
    check(
      "mcp_connections_status_check",
      sql`${table.status} IN ('pending', 'connected', 'disconnected')`,
    ),
    foreignKey({
      columns: [table.mcp_server_id],
      foreignColumns: [connectors.id],
      name: "mcp_connections_mcp_server_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.agent_id],
      foreignColumns: [agents.id],
      name: "mcp_connections_agent_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.org_id],
      foreignColumns: [orgs.id],
      name: "mcp_connections_org_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.guild_id],
      foreignColumns: [guilds.id],
      name: "mcp_connections_guild_id_fkey",
    }).onDelete("cascade"),
    uniqueIndex("mcp_connections_oauth_state")
      .on(table.oauth_state)
      .where(sql`${table.oauth_state} IS NOT NULL`),
    uniqueIndex("mcp_connections_platform_unique")
      .on(table.mcp_server_id)
      .where(sql`${table.owner_scope} = 'platform'`),
    uniqueIndex("mcp_connections_scoped_unique")
      .on(table.mcp_server_id, table.owner_scope, table.owner_id)
      .where(sql`${table.owner_id} IS NOT NULL`),
    unique("mcp_connections_id_server_key").on(table.id, table.mcp_server_id),
  ],
);

export const mcpTools = pgTable(
  "mcp_tools",
  {
    id: text("id").primaryKey(),
    connection_id: text("connection_id").notNull(),
    mcp_server_id: text("mcp_server_id").notNull(),
    remote_name: text("remote_name").notNull(),
    namespaced_name: text("namespaced_name").notNull(),
    description: text("description").notNull().default(""),
    input_schema: jsonb("input_schema").$type<ToolInputSchema>().notNull(),
    listed_at: timestamptz("listed_at").notNull(),
    read_only_hint: boolean("read_only_hint"),
    destructive_hint: boolean("destructive_hint"),
  },
  (table) => [
    unique("mcp_tools_connection_id_namespaced_name_key").on(
      table.connection_id,
      table.namespaced_name,
    ),
    foreignKey({
      columns: [table.connection_id],
      foreignColumns: [mcpConnections.id],
      name: "mcp_tools_connection_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.connection_id, table.mcp_server_id],
      foreignColumns: [mcpConnections.id, mcpConnections.mcp_server_id],
      name: "mcp_tools_connection_server_fkey",
    }).onDelete("cascade"),
    index("mcp_tools_by_connection").on(table.connection_id),
  ],
);

export const connectorCalls = pgTable(
  "connector_calls",
  {
    org_id: text("org_id").notNull(),
    connector_id: text("connector_id").notNull(),
    month: text("month").notNull(),
    calls: integer("calls").notNull().default(0),
    updated_at: timestamptz("updated_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.org_id, table.connector_id, table.month], name: "connector_calls_pkey" }),
    foreignKey({
      columns: [table.org_id],
      foreignColumns: [orgs.id],
      name: "connector_calls_org_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.connector_id],
      foreignColumns: [connectors.id],
      name: "connector_calls_connector_id_fkey",
    }).onDelete("cascade"),
  ],
);

export const bindings = pgTable(
  "bindings",
  {
    id: text("id").primaryKey(),
    catalog_kind: text("catalog_kind", { enum: ["native_tool", "mcp", "mcp_tool"] }).notNull(),
    catalog_id: text("catalog_id").notNull(),
    scope: text("scope", { enum: ["platform", "org", "guild", "agent"] }).notNull(),
    scope_id: text("scope_id"),
    guild_id: text("guild_id"),
    agent_id: text("agent_id"),
    enabled: boolean("enabled").notNull(),
    connection_id: text("connection_id"),
    created_at: timestamptz("created_at").notNull(),
    updated_at: timestamptz("updated_at").notNull(),
    org_id: text("org_id"),
  },
  (table) => [
    check(
      "bindings_catalog_kind_check",
      sql`${table.catalog_kind} IN ('native_tool', 'mcp', 'mcp_tool')`,
    ),
    check("bindings_scope_check", sql`${table.scope} IN ('platform', 'org', 'guild', 'agent')`),
    foreignKey({
      columns: [table.agent_id],
      foreignColumns: [agents.id],
      name: "bindings_agent_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.connection_id],
      foreignColumns: [mcpConnections.id],
      name: "bindings_connection_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.org_id],
      foreignColumns: [orgs.id],
      name: "bindings_org_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.guild_id],
      foreignColumns: [guilds.id],
      name: "bindings_guild_id_fkey",
    }).onDelete("cascade"),
    uniqueIndex("bindings_platform_unique")
      .on(table.catalog_kind, table.catalog_id)
      .where(sql`${table.scope} = 'platform'`),
    uniqueIndex("bindings_scoped_unique")
      .on(table.catalog_kind, table.catalog_id, table.scope, table.scope_id)
      .where(sql`${table.scope_id} IS NOT NULL`),
  ],
);

/**
 * The byte cap an organisation sets for the results of one catalog entry, named as a binding names
 * it: a native tool, a connector, or one tool of a connector. A connector's row and a connector
 * tool's hold the connector, and go when it is removed.
 */
export const orgToolResultLimits = pgTable(
  "org_tool_result_limits",
  {
    org_id: text("org_id").notNull(),
    catalog_kind: text("catalog_kind", { enum: ["native_tool", "mcp", "mcp_tool"] }).notNull(),
    catalog_id: text("catalog_id").notNull(),
    mcp_server_id: text("mcp_server_id"),
    max_bytes: integer("max_bytes").notNull(),
    updated_at: timestamptz("updated_at").notNull(),
    updated_by_id: text("updated_by_id").notNull(),
    updated_by_name: text("updated_by_name").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.org_id, table.catalog_kind, table.catalog_id] }),
    check(
      "org_tool_result_limits_catalog_kind_check",
      sql`${table.catalog_kind} IN ('native_tool', 'mcp', 'mcp_tool')`,
    ),
    check(
      "org_tool_result_limits_server_check",
      sql`(${table.catalog_kind} = 'native_tool') = (${table.mcp_server_id} IS NULL)`,
    ),
    check(
      "org_tool_result_limits_max_bytes_range",
      sql`${table.max_bytes} <= 262144
          AND ${table.max_bytes} >= CASE WHEN ${table.catalog_kind} = 'native_tool' THEN 65536 ELSE 4096 END`,
    ),
    foreignKey({
      columns: [table.org_id],
      foreignColumns: [orgs.id],
      name: "org_tool_result_limits_org_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.mcp_server_id],
      foreignColumns: [connectors.id],
      name: "org_tool_result_limits_mcp_server_id_fkey",
    }).onDelete("cascade"),
    index("org_tool_result_limits_by_server").on(table.mcp_server_id),
  ],
);

export const orgModelProviders = pgTable(
  "org_model_providers",
  {
    id: text("id").primaryKey(),
    org_id: text("org_id").notNull(),
    provider: text("provider").notNull(),
    ciphertext: bytea("ciphertext"),
    nonce: bytea("nonce"),
    key_hint: text("key_hint"),
    /** The chosen model ids, `{provider}/{model}`, the pickers offer. */
    models: text("models").array().notNull().default(sql`'{}'::text[]`),
    created_at: timestamptz("created_at").notNull(),
    updated_at: timestamptz("updated_at").notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.org_id],
      foreignColumns: [orgs.id],
      name: "org_model_providers_org_id_fkey",
    }).onDelete("cascade"),
    unique("org_model_providers_org_provider_unique").on(table.org_id, table.provider),
  ],
);

/** A store integration's values, encrypted under the master key; one row per integration id. */
export const instanceKeys = pgTable(
  "instance_keys",
  {
    integration: text("integration").primaryKey(),
    ciphertext: bytea("ciphertext").notNull(),
    nonce: bytea("nonce").notNull(),
    set_by_user_id: text("set_by_user_id"),
    created_at: timestamptz("created_at").notNull(),
    updated_at: timestamptz("updated_at").notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.set_by_user_id],
      foreignColumns: [users.id],
      name: "instance_keys_set_by_user_id_fkey",
    }).onDelete("set null"),
  ],
);

export const guildRepositories = pgTable(
  "guild_repositories",
  {
    id: text("id").primaryKey(),
    guild_id: text("guild_id").notNull(),
    name: text("name").notNull(),
    url: text("url").notNull(),
    default_branch: text("default_branch").notNull(),
    connection_id: text("connection_id"),
    created_at: timestamptz("created_at").notNull(),
    updated_at: timestamptz("updated_at").notNull(),
    remote_id: bigint("remote_id", { mode: "number" }),
    /** How its token is minted: through its GitHub login, or from its access token's secret; null clones it without credentials. */
    provider: text("provider", { enum: ["github", "access_token"] }),
    /** The secret that holds an `access_token` repository's token. */
    secret_id: text("secret_id"),
    /** The username git sends with an `access_token` repository's token. */
    username: text("username"),
  },
  (table) => [
    unique("guild_repositories_guild_name_key").on(table.guild_id, table.name),
    check("guild_repositories_name_check", sql`${table.name} ~ '^[a-z][a-z0-9_-]{0,62}$'`),
    check("guild_repositories_provider_check", sql`${table.provider} IN ('github', 'access_token')`),
    check(
      "guild_repositories_credential_check",
      sql`CASE ${table.provider}
        WHEN 'github' THEN ${table.connection_id} IS NOT NULL AND ${table.secret_id} IS NULL AND ${table.username} IS NULL
        WHEN 'access_token' THEN ${table.connection_id} IS NULL AND ${table.secret_id} IS NOT NULL AND ${table.username} IS NOT NULL
        ELSE ${table.connection_id} IS NULL AND ${table.secret_id} IS NULL AND ${table.username} IS NULL
      END`,
    ),
    foreignKey({
      columns: [table.guild_id],
      foreignColumns: [guilds.id],
      name: "guild_repositories_guild_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.connection_id],
      foreignColumns: [mcpConnections.id],
      name: "guild_repositories_connection_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.secret_id],
      foreignColumns: [secrets.id],
      name: "guild_repositories_secret_id_fkey",
    }).onDelete("cascade"),
    index("guild_repositories_by_connection").on(table.connection_id),
    index("guild_repositories_by_secret").on(table.secret_id),
  ],
);
