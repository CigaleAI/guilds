-- An agent's video model and the longest video it asks for.
UPDATE public.agents
   SET config = jsonb_build_object('video_model', NULL, 'max_video_seconds', 8) || config
 WHERE NOT config ? 'video_model';
--> statement-breakpoint
-- The videos a run asked its provider for: at most one per run is pending, and the ticker reads the pending and the settled ones.
CREATE TABLE public.video_jobs (
	id text PRIMARY KEY,
	run_id text NOT NULL,
	agent_id text NOT NULL,
	model text NOT NULL,
	polling_url text NOT NULL,
	prompt text NOT NULL,
	home_path text NOT NULL,
	state text NOT NULL,
	error text,
	bytes integer,
	usage jsonb,
	download_attempts integer DEFAULT 0 NOT NULL,
	set_tool_call_id text NOT NULL,
	created_at timestamp with time zone NOT NULL,
	settled_at timestamp with time zone,
	closed_at timestamp with time zone,
	CONSTRAINT video_jobs_state_check CHECK (state IN ('pending', 'settled', 'delivered', 'dropped')),
	CONSTRAINT video_jobs_pending_unsettled CHECK ((state = 'pending') = (settled_at IS NULL)),
	CONSTRAINT video_jobs_closed_has_time CHECK ((state IN ('delivered', 'dropped')) = (closed_at IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE public.video_jobs ADD CONSTRAINT video_jobs_run_id_fkey FOREIGN KEY (run_id) REFERENCES public.runs(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE public.video_jobs ADD CONSTRAINT video_jobs_agent_id_fkey FOREIGN KEY (agent_id) REFERENCES public.agents(id) ON DELETE CASCADE;
--> statement-breakpoint
CREATE UNIQUE INDEX video_jobs_one_pending ON public.video_jobs USING btree (run_id) WHERE (state = 'pending');
--> statement-breakpoint
CREATE INDEX video_jobs_open ON public.video_jobs USING btree (state, created_at) WHERE (state IN ('pending', 'settled'));
--> statement-breakpoint
CREATE INDEX video_jobs_by_run ON public.video_jobs USING btree (run_id);
