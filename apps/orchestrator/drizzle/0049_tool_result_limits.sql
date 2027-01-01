-- The byte cap a tool result of an organisation's runs is cut at: 64 KB until its owners and
-- admins set a higher one.
ALTER TABLE public.orgs ADD COLUMN tool_result_max_bytes integer NOT NULL DEFAULT 65536;
--> statement-breakpoint
ALTER TABLE public.orgs ADD CONSTRAINT orgs_tool_result_max_bytes_range CHECK (tool_result_max_bytes BETWEEN 65536 AND 262144);
--> statement-breakpoint
-- The cap an organisation sets for one catalog entry, named as a binding names it: a native tool,
-- a connector, or one tool of a connector. A native tool's goes up from 64 KB; a connector's and a
-- connector tool's go down to 4 KB. A connector's row and a connector tool's hold the connector,
-- and go when it is removed.
CREATE TABLE public.org_tool_result_limits (
	org_id text NOT NULL,
	catalog_kind text NOT NULL,
	catalog_id text NOT NULL,
	mcp_server_id text,
	max_bytes integer NOT NULL,
	updated_at timestamp with time zone NOT NULL,
	updated_by_id text NOT NULL,
	updated_by_name text NOT NULL,
	CONSTRAINT org_tool_result_limits_pkey PRIMARY KEY (org_id, catalog_kind, catalog_id),
	CONSTRAINT org_tool_result_limits_catalog_kind_check CHECK (catalog_kind IN ('native_tool', 'mcp', 'mcp_tool')),
	CONSTRAINT org_tool_result_limits_server_check CHECK ((catalog_kind = 'native_tool') = (mcp_server_id IS NULL)),
	CONSTRAINT org_tool_result_limits_max_bytes_range CHECK (max_bytes <= 262144 AND max_bytes >= CASE WHEN catalog_kind = 'native_tool' THEN 65536 ELSE 4096 END),
	CONSTRAINT org_tool_result_limits_org_id_fkey FOREIGN KEY (org_id) REFERENCES public.orgs(id) ON DELETE CASCADE,
	CONSTRAINT org_tool_result_limits_mcp_server_id_fkey FOREIGN KEY (mcp_server_id) REFERENCES public.connectors(id) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX org_tool_result_limits_by_server ON public.org_tool_result_limits USING btree (mcp_server_id);
--> statement-breakpoint
-- A change to a tool result limit is logged against the entry it is set for.
ALTER TABLE public.config_changes DROP CONSTRAINT config_changes_target_kind_check;
--> statement-breakpoint
ALTER TABLE public.config_changes ADD CONSTRAINT config_changes_target_kind_check CHECK (target_kind IN ('routine', 'access', 'guild_text', 'collection', 'note', 'file', 'tool_result_limit'));
