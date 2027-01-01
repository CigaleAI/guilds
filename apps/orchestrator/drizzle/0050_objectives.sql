-- The objective tools take the `objective` tool prefix and seven tool names. A connector that
-- holds the prefix, or a script that holds one of the names, would share a name with them in a
-- run, so the upgrade stops and names each until an operator has renamed it.
DO $$
DECLARE
  held text;
BEGIN
  SELECT string_agg(holder, ', ' ORDER BY holder) INTO held
  FROM (
    SELECT 'connector ' || c.slug || ' (tool prefix objective)' AS holder
    FROM public.connectors c
    WHERE c.tool_prefix = 'objective'
    UNION ALL
    SELECT 'script ' || s.key || ' of agent ' || COALESCE(a.name, s.agent_id, 'unknown') AS holder
    FROM public.artifacts s
    LEFT JOIN public.agents a ON a.id = s.agent_id
    WHERE s.kind = 'script' AND s.path = 'scripts' AND s.deleted_at IS NULL
      AND s.key IN (
        'objective_create', 'objective_list', 'objective_get', 'objective_brief_write',
        'objective_spec_write', 'objective_update', 'objective_note'
      )
  ) holders;
  IF held IS NOT NULL THEN
    RAISE EXCEPTION 'the objective tools need their names: start the version before this one, rename %, then upgrade', held;
  END IF;
END $$;
--> statement-breakpoint
-- One piece of work a guild tracks from the ask to the outcome. It keeps the names of its agent
-- in charge, its operator, and the agent it waits on, so it reads the same once one of them is gone.
CREATE TABLE public.objectives (
	id text PRIMARY KEY,
	org_id text NOT NULL,
	guild_id text NOT NULL,
	title text NOT NULL,
	summary text NOT NULL,
	state text DEFAULT 'open' NOT NULL,
	state_before_blocked text,
	waiting_kind text,
	waiting_request_id text,
	waiting_agent_id text,
	waiting_agent_name text,
	waiting_text text,
	agent_id text,
	agent_name text NOT NULL,
	operator_user_id text,
	operator_name text,
	links jsonb DEFAULT '[]'::jsonb NOT NULL,
	spec_text text DEFAULT '' NOT NULL,
	spec_version integer DEFAULT 1 NOT NULL,
	spec_hash text NOT NULL,
	created_by_type text NOT NULL,
	created_by_id text NOT NULL,
	created_by_name text NOT NULL,
	created_at timestamp with time zone NOT NULL,
	updated_at timestamp with time zone NOT NULL,
	closed_at timestamp with time zone,
	CONSTRAINT objectives_state_check CHECK (state IN ('open', 'blocked', 'in_review', 'done', 'cancelled')),
	CONSTRAINT objectives_state_before_blocked_check CHECK (state_before_blocked IN ('open', 'in_review')),
	CONSTRAINT objectives_waiting_kind_check CHECK (waiting_kind IN ('request', 'agent', 'other')),
	CONSTRAINT objectives_created_by_type_check CHECK (created_by_type IN ('agent', 'user')),
	-- A blocked objective names what it waits on and the state it returns to; no other does.
	CONSTRAINT objectives_waiting_check CHECK (
		(state = 'blocked') = (waiting_kind IS NOT NULL)
		AND (state = 'blocked') = (state_before_blocked IS NOT NULL)
		AND (waiting_kind = 'request' OR waiting_request_id IS NULL)
		AND (waiting_kind = 'agent' OR (waiting_agent_id IS NULL AND waiting_agent_name IS NULL))
		AND (waiting_kind = 'other' OR waiting_text IS NULL)
	),
	CONSTRAINT objectives_org_id_fkey FOREIGN KEY (org_id) REFERENCES public.orgs(id) ON DELETE CASCADE,
	CONSTRAINT objectives_guild_id_fkey FOREIGN KEY (guild_id) REFERENCES public.guilds(id) ON DELETE CASCADE,
	CONSTRAINT objectives_waiting_request_id_fkey FOREIGN KEY (waiting_request_id) REFERENCES public.operator_requests(id) ON DELETE SET NULL,
	CONSTRAINT objectives_waiting_agent_id_fkey FOREIGN KEY (waiting_agent_id) REFERENCES public.agents(id) ON DELETE SET NULL,
	CONSTRAINT objectives_agent_id_fkey FOREIGN KEY (agent_id) REFERENCES public.agents(id) ON DELETE SET NULL,
	CONSTRAINT objectives_operator_user_id_fkey FOREIGN KEY (operator_user_id) REFERENCES public.users(id) ON DELETE SET NULL
);
--> statement-breakpoint
CREATE INDEX objectives_by_guild ON public.objectives USING btree (guild_id, state, updated_at);
--> statement-breakpoint
-- Finds the objective that waits on a request when the request is settled.
CREATE INDEX objectives_by_waiting_request ON public.objectives USING btree (waiting_request_id) WHERE (waiting_request_id IS NOT NULL);
--> statement-breakpoint
-- One entry of an objective's brief: what is asked for, with who wrote it and who changed it last.
CREATE TABLE public.objective_brief_entries (
	id text PRIMARY KEY,
	objective_id text NOT NULL,
	position integer NOT NULL,
	text text NOT NULL,
	source_guild_seq bigint,
	created_by_type text NOT NULL,
	created_by_id text NOT NULL,
	created_by_name text NOT NULL,
	updated_by_type text NOT NULL,
	updated_by_id text NOT NULL,
	updated_by_name text NOT NULL,
	created_at timestamp with time zone NOT NULL,
	updated_at timestamp with time zone NOT NULL,
	CONSTRAINT objective_brief_entries_created_by_type_check CHECK (created_by_type IN ('agent', 'user')),
	CONSTRAINT objective_brief_entries_updated_by_type_check CHECK (updated_by_type IN ('agent', 'user')),
	CONSTRAINT objective_brief_entries_objective_id_fkey FOREIGN KEY (objective_id) REFERENCES public.objectives(id) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX objective_brief_entries_by_objective ON public.objective_brief_entries USING btree (objective_id, position);
--> statement-breakpoint
-- The text a write to an objective's spec replaced, by the version it was.
CREATE TABLE public.objective_spec_revisions (
	objective_id text NOT NULL,
	version integer NOT NULL,
	content_text text NOT NULL,
	replaced_at timestamp with time zone NOT NULL,
	replaced_by_type text NOT NULL,
	replaced_by_id text NOT NULL,
	replaced_by_name text NOT NULL,
	CONSTRAINT objective_spec_revisions_pkey PRIMARY KEY (objective_id, version),
	CONSTRAINT objective_spec_revisions_replaced_by_type_check CHECK (replaced_by_type IN ('agent', 'user')),
	CONSTRAINT objective_spec_revisions_objective_id_fkey FOREIGN KEY (objective_id) REFERENCES public.objectives(id) ON DELETE CASCADE
);
--> statement-breakpoint
-- One line per change to an objective, written with the change. It keeps who made it by name,
-- and outlives the run that made it.
CREATE TABLE public.objective_activity (
	id text PRIMARY KEY,
	objective_id text NOT NULL,
	org_id text NOT NULL,
	kind text NOT NULL,
	values jsonb NOT NULL,
	reason text DEFAULT '' NOT NULL,
	actor_type text NOT NULL,
	actor_id text,
	actor_name text NOT NULL,
	run_id text,
	tool_call_id text,
	source_guild_seq bigint,
	created_at timestamp with time zone NOT NULL,
	CONSTRAINT objective_activity_kind_check CHECK (kind IN ('created', 'brief_changed', 'spec_changed', 'updated', 'wait_ended', 'note')),
	CONSTRAINT objective_activity_actor_type_check CHECK (actor_type IN ('agent', 'user', 'platform')),
	CONSTRAINT objective_activity_objective_id_fkey FOREIGN KEY (objective_id) REFERENCES public.objectives(id) ON DELETE CASCADE,
	CONSTRAINT objective_activity_org_id_fkey FOREIGN KEY (org_id) REFERENCES public.orgs(id) ON DELETE CASCADE,
	CONSTRAINT objective_activity_run_id_fkey FOREIGN KEY (run_id) REFERENCES public.runs(id) ON DELETE SET NULL
);
--> statement-breakpoint
CREATE INDEX objective_activity_by_objective ON public.objective_activity USING btree (objective_id, created_at, id);
--> statement-breakpoint
-- A run linked to an objective: it wrote to it, posted a message linked to it, or started with it
-- in its prompt.
CREATE TABLE public.objective_runs (
	objective_id text NOT NULL,
	run_id text NOT NULL,
	linked_at timestamp with time zone NOT NULL,
	CONSTRAINT objective_runs_pkey PRIMARY KEY (objective_id, run_id),
	CONSTRAINT objective_runs_objective_id_fkey FOREIGN KEY (objective_id) REFERENCES public.objectives(id) ON DELETE CASCADE,
	CONSTRAINT objective_runs_run_id_fkey FOREIGN KEY (run_id) REFERENCES public.runs(id) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX objective_runs_by_run ON public.objective_runs USING btree (run_id);
--> statement-breakpoint
-- The objective a message mentions.
ALTER TABLE public.group_messages ADD COLUMN objective_id text;
--> statement-breakpoint
ALTER TABLE public.group_messages ADD CONSTRAINT group_messages_objective_id_fkey FOREIGN KEY (objective_id) REFERENCES public.objectives(id) ON DELETE SET NULL;
--> statement-breakpoint
CREATE INDEX group_messages_by_objective ON public.group_messages USING btree (objective_id, seq) WHERE (objective_id IS NOT NULL);
--> statement-breakpoint
-- The objective of a request's question, which outlives the question's message.
ALTER TABLE public.operator_requests ADD COLUMN objective_id text;
--> statement-breakpoint
ALTER TABLE public.operator_requests ADD CONSTRAINT operator_requests_objective_id_fkey FOREIGN KEY (objective_id) REFERENCES public.objectives(id) ON DELETE SET NULL;
