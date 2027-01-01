/**
 * Shapes of the orchestrator's JSON API for tools, logins and access lists, as the app reads them.
 * Timestamps are ISO-8601 in UTC.
 */

import type { JsonObject, JsonSchema, JsonValue } from "../wire";

/** A repository a GitHub connection's installation reaches. */
export type GithubRepository = {
  name: string;
  full_name: string;
  owner: string;
  private: boolean;
  default_branch: string;
  url: string;
};

/** What a GitHub connection's installation reaches, and the GitHub page that changes it. */
export type GithubReachableRepositories = {
  repositories: GithubRepository[];
  access_url: string;
};

/** A repository this GitHub login's coding agents clone. */
export type GithubSelectedRepository = {
  name: string;
  url: string;
  default_branch: string;
};

export type AccessMode = "read" | "write";

/** What carries an access list: a note, a table, or a file. */
export type AccessTarget = { kind: "note" | "collection" | "file"; id: string };

/** Who an access row names: the organisation, a guild, or one agent. */
export type AccessSubjectType = "org" | "guild" | "agent";

/**
 * The mode an agent has on an item: it reads and writes, it reads, or nothing. An access row gives
 * it, `none` only on an agent's own row, where it shuts that agent out; an agent's page shows the
 * mode the agent ends up with, `none` when no row reaches it.
 */
export type AgentAccessMode = AccessMode | "none";

/**
 * How a guild's agents reach an item, as the guild's page shows it: an organisation row or the
 * guild's own row gives all of them write or read (`all_write`, `all_read`); only rows of single
 * agents reach some of them (`some`); or no row reaches any (`none`).
 */
export type GuildViewerMode = "all_write" | "all_read" | "some" | "none";

/** How the guild or the agent whose page lists an item reaches it. */
export type ViewerMode = AgentAccessMode | GuildViewerMode;

/** Who one access row names. */
export type AccessSubject = { type: AccessSubjectType; id: string };

/** One row of an access list as it is sent: the subject and its mode. */
export type AccessRow = AccessSubject & { mode: AgentAccessMode };

/**
 * One row of an access list as it is read, with the subject's name and guild: an agent's guild, a
 * guild itself, or null for the organisation.
 */
export type AccessEntry = AccessRow & {
  name: string;
  guild_id: string | null;
  guild_name: string | null;
};

/** An item's access list: the organisation's row, then guilds', then agents'. */
export type AccessList = { subjects: AccessEntry[] };

/** A note a guild's or an agent's rows reach, with the mode it ends up with. */
export type ReachedNote = {
  id: string;
  display_path: string;
  title: string;
  mode: AccessMode;
};

/** A table a guild's or an agent's rows reach, with the mode it ends up with. */
export type ReachedTable = {
  id: string;
  name: string;
  purpose: string;
  display_path: string;
  scope: "guild" | "org";
  guild: { id: string; name: string } | null;
  mode: AccessMode;
};

/** What a guild's agents, or one agent, reach. */
export type Reach = { notes: ReachedNote[]; tables: ReachedTable[] };

/** A guild, whose rows its agents share, or one agent. */
export type ReachSubject = { type: "guild" | "agent"; id: string };

/**
 * The guild a note or a file belongs to: the guild it was made in. It groups the item on that
 * guild's pages and never decides who reaches it.
 */
type ItemHome = { id: string; name: string };

/** The two kinds of item a guild's or an agent's page lists by home. */
export type ListedKind = Extract<AccessTarget["kind"], "note" | "file">;

/**
 * A note or a file as a guild's or an agent's page lists it: where it sits, its home guild (null
 * for the organisation), and how the page's guild or agent reaches it.
 */
export type ListedItem = { display_path: string; home: ItemHome | null; viewer_mode: ViewerMode };

/**
 * A guild's or an agent's list of notes or files, by home: `own` holds the items homed in the
 * page's guild, whether or not a row reaches them; `shared` the items homed elsewhere or in the
 * organisation that a row for the guild, one of its agents or the organisation reaches. Each
 * section is ordered by name.
 */
export type ItemSections<Item extends ListedItem> = { own: Item[]; shared: Item[] };

/** Where a binding is set, from the widest to the narrowest; the narrowest set one wins. */
export type BindingScope = "platform" | "org" | "guild" | "agent";

export type CatalogKind = "native_tool" | "mcp" | "mcp_tool";

/**
 * A tool or server as one agent gets it: the effective state, the scope whose binding
 * decided it (null when nothing is bound), and the agent's own binding when it has one.
 */
export type AccessBinding = {
  name: string;
  enabled: boolean;
  source_scope: BindingScope | null;
  overlay: { enabled: boolean; connection_id?: string | null } | null;
};

export type McpToolAccess = AccessBinding & {
  remote_name: string;
  description: string;
  input_schema: JsonSchema;
};

/** The result of an operator test call on a connected login. */
export type McpToolCallResult = {
  remote_name: string;
  name: string;
  content: string;
  truncated: boolean;
};

export type McpConnectionStatus = "connected" | "pending" | "disconnected";

/** A connected-tools server (MCP) and the login the agent uses, if any. */
/** One credential input a key-based connector asks for. */
export type ConnectorAuthField = {
  name: string;
  label: string;
  secret?: boolean;
  optional?: boolean;
  placeholder?: string;
};

/** What a server says about itself beside its row: sign-in inputs, origin, and mark. */
export type ConnectorFacts = {
  auth_fields: ConnectorAuthField[];
  /** The JSON Schema of what a login stores beside its credentials, or null when it stores nothing. */
  settings_schema: JsonSchema | null;
  source: "core" | "registry" | "local";
  verified: boolean;
  /** Whether the connector is still being tried out and may change or break. */
  experimental: boolean;
  publisher: string;
  logo_url: string | null;
};

export type McpServerAccess = Omit<AccessBinding, "name"> &
  ConnectorFacts & {
    id: string;
    slug: string;
    name: string;
    auth: "token" | "oauth";
    description: string;
    limitations?: string;
    setup_hint?: string;
    oauth_strategy: string;
    /** Whether this server can start the connector's sign-in; `unsupported` when it holds no client for it. */
    oauth_setup_state: "not_applicable" | "dynamic" | "configured" | "unsupported";
    /** Whether the connector is on for this box. */
    catalog_enabled: boolean;
    /** A remote server this organisation added of its own. */
    org_owned: boolean;
    connection_id: string | null;
    status: McpConnectionStatus | null;
    account_hint: string;
    /** Which scope's login the agent uses: its own, or one inherited from its guild or organisation. */
    connection_owner_scope: BindingScope | null;
    tools: McpToolAccess[];
    /** What the login stores beside its credentials, as its connector's `settings_schema` describes it. */
    settings: JsonObject;
    /** The login is signed in and connects once its settings are saved. */
    needs_settings: boolean;
  };

/** A key-based login's values, by the connector's field names. */
export type LoginKeys = Record<ConnectorAuthField["name"], string>;

/** One value a connector setting may take: what it stores, and how the search box shows it. */
export type LookupOption = { value: JsonValue; label: string; detail?: string; image?: string };

/**
 * A lookup value that is one of the connector's items: an object with the id it is known by, and
 * the name and symbol it shows as, beside whatever else the connector stores.
 */
export type LookupItem = {
  id?: string;
  name?: string;
  symbol?: string;
  [field: string]: JsonValue | undefined;
};

export type AgentAccess = {
  tools: AccessBinding[];
  mcp: McpServerAccess[];
};

/** Whose tools and logins a view edits, or whose secrets it lists: one agent, one guild, or the organisation. */
export type AccessOwner = { scope: "agent" | "guild" | "org"; id: string };

/** A catalog item a binding switches: a native tool, a connector, or one of a connector's tools. */
export type BindingTarget = { kind: CatalogKind; id: string };

/** The byte cap an organisation sets for the results of one catalog item. */
export type ToolResultLimit = { catalog_kind: CatalogKind; catalog_id: string; max_bytes: number };

/**
 * An organisation's tool result limits: its own, `default`, each it sets for a catalog item, and in
 * `fixed` the cap of each item that takes no limit because its cap is fixed.
 */
export type ToolResultLimits = {
  default: number;
  limits: ToolResultLimit[];
  fixed: ToolResultLimit[];
};

/** A limit to set for a catalog item, in bytes. */
export type ToolResultLimitChange = { target: BindingTarget; maxBytes: number };

/**
 * One item switched for an owner; `resetFirst` when the owner's own binding holds no login, so it
 * is dropped first and nothing more is written when what the owner then inherits matches.
 */
export type BindingSwitch = { target: BindingTarget; enabled: boolean; resetFirst: boolean };

/** Many items set for an owner at once, or returned to what the owner inherits. */
export type BindingsChange = { targets: BindingTarget[]; enabled: boolean | "inherit" };

/** A login to a connected-tools server; OAuth logins start with a URL to sign in at. */
export type McpConnection = {
  id: string;
  status: McpConnectionStatus;
  settings?: JsonObject;
  /** Signed in, and connects once its settings are saved. */
  needs_settings?: boolean;
  authorization_url?: string;
  /** The host the sign-in sends the operator to. */
  authorization_host?: string;
  bindings?: unknown[];
};

/**
 * A key-based login's values, by the connector's field names, with the login's settings when its
 * connector stores some; empty for OAuth.
 */
export type McpCredentials = {
  [field: string]: string | JsonObject;
  settings?: JsonObject;
};

/** A login to start: the server signed in to, and the values a key-based login needs. */
export type McpConnectionInput = { serverId: string; credentials: McpCredentials };

/** What adding an organisation's own remote MCP server sends. */
export type OrgServerInput = {
  slug: string;
  display_name: string;
  url: string;
  auth: "none" | "token" | "oauth";
  oauth_strategy?: "dynamic";
  description: string;
};
