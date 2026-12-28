-- What each guild's agents used and how many of their runs failed, by UTC date. A row names no
-- agent, so an agent's share stays with the guild it was in.
CREATE TABLE public.guild_daily_usage (
	guild_id text NOT NULL,
	day date NOT NULL,
	input_tokens bigint DEFAULT 0 NOT NULL,
	output_tokens bigint DEFAULT 0 NOT NULL,
	cost_usd numeric DEFAULT 0 NOT NULL,
	failed_runs bigint DEFAULT 0 NOT NULL,
	subscription_reports bigint DEFAULT 0 NOT NULL,
	unpriced_reports bigint DEFAULT 0 NOT NULL,
	partial_reports bigint DEFAULT 0 NOT NULL,
	missing_token_reports bigint DEFAULT 0 NOT NULL,
	updated_at timestamp with time zone NOT NULL,
	CONSTRAINT guild_daily_usage_pkey PRIMARY KEY (guild_id, day)
);
--> statement-breakpoint
ALTER TABLE public.guild_daily_usage ADD CONSTRAINT guild_daily_usage_guild_id_fkey FOREIGN KEY (guild_id) REFERENCES public.guilds(id) ON DELETE CASCADE;
--> statement-breakpoint
-- When the box began to count daily usage: one row. Dates before it have no figures.
CREATE TABLE public.daily_usage_collection (
	id smallint DEFAULT 1 PRIMARY KEY,
	started_at timestamp with time zone NOT NULL,
	CONSTRAINT daily_usage_collection_one_row CHECK (id = 1)
);
--> statement-breakpoint
INSERT INTO public.daily_usage_collection (started_at) VALUES (now());
