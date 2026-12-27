-- An agent may work from several instances: each a home, a machine slot, and a claim on one
-- generation at a time. The agent stays the definition; its first instance (ordinal 1, the
-- primary) carries the agent's id, so no home moves on disk. The orchestrator is stopped for the
-- upgrade: a binary older than this migration cannot run on the migrated schema.
ALTER TABLE public.agents ADD CONSTRAINT agents_id_machine_key UNIQUE (id, machine_id);
--> statement-breakpoint
CREATE TABLE public.agent_instances (
	id text PRIMARY KEY,
	org_id text NOT NULL,
	agent_id text NOT NULL,
	ordinal smallint NOT NULL,
	machine_id text NOT NULL,
	machine_slot smallint NOT NULL,
	state text NOT NULL DEFAULT 'provisioning',
	workspace_mib integer,
	harness_logins jsonb NOT NULL DEFAULT '{}'::jsonb,
	created_at timestamp with time zone NOT NULL,
	CONSTRAINT agent_instances_ordinal_key UNIQUE (agent_id, ordinal),
	CONSTRAINT agent_instances_agent_id_key UNIQUE (agent_id, id),
	CONSTRAINT agent_instances_ordinal_range CHECK (ordinal BETWEEN 1 AND 8),
	CONSTRAINT agent_instances_primary CHECK ((ordinal = 1) = (id = agent_id)),
	CONSTRAINT agent_instances_state_check CHECK (state IN ('provisioning', 'ready', 'moving', 'removing')),
	CONSTRAINT agent_instances_slot_range CHECK (machine_slot >= 0 AND machine_slot < 32),
	CONSTRAINT agent_instances_slot_key UNIQUE (machine_id, machine_slot) DEFERRABLE INITIALLY DEFERRED
);
--> statement-breakpoint
ALTER TABLE public.agent_instances ADD CONSTRAINT agent_instances_agent_fkey FOREIGN KEY (org_id, agent_id) REFERENCES public.agents(org_id, id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE public.agent_instances ADD CONSTRAINT agent_instances_placement_fkey FOREIGN KEY (agent_id, machine_id) REFERENCES public.agents(id, machine_id) DEFERRABLE INITIALLY DEFERRED;
--> statement-breakpoint
CREATE INDEX agent_instances_by_machine ON public.agent_instances USING btree (machine_id);
--> statement-breakpoint
-- Every existing agent becomes its own primary instance, ready, in the slot it held.
INSERT INTO public.agent_instances (id, org_id, agent_id, ordinal, machine_id, machine_slot, state, workspace_mib, harness_logins, created_at)
SELECT id, org_id, id, 1, machine_id, machine_slot, 'ready', workspace_mib, harness_logins, created_at
  FROM public.agents;
--> statement-breakpoint
-- A run belongs to one instance while it exists; the ordinal stays for the transcript once it is gone.
ALTER TABLE public.runs ADD COLUMN instance_id text;
--> statement-breakpoint
ALTER TABLE public.runs ADD COLUMN instance_ordinal smallint;
--> statement-breakpoint
ALTER TABLE public.runs ADD COLUMN scheduled_for timestamp with time zone;
--> statement-breakpoint
UPDATE public.runs SET instance_id = agent_id, instance_ordinal = 1;
--> statement-breakpoint
ALTER TABLE public.runs ALTER COLUMN instance_ordinal SET NOT NULL;
--> statement-breakpoint
ALTER TABLE public.runs ADD CONSTRAINT runs_instance_fkey FOREIGN KEY (agent_id, instance_id) REFERENCES public.agent_instances(agent_id, id);
--> statement-breakpoint
ALTER TABLE public.runs ADD CONSTRAINT runs_active_has_instance CHECK (status <> 'active' OR instance_id IS NOT NULL);
--> statement-breakpoint
CREATE INDEX runs_by_instance ON public.runs USING btree (instance_id) WHERE instance_id IS NOT NULL;
--> statement-breakpoint
-- A routine occurrence produces one run: a repeat of the same occurrence is a no-op.
CREATE UNIQUE INDEX runs_schedule_occurrence ON public.runs USING btree (schedule_id, scheduled_for) WHERE scheduled_for IS NOT NULL;
--> statement-breakpoint
ALTER TABLE public.agents DROP CONSTRAINT agents_machine_slot_key;
--> statement-breakpoint
ALTER TABLE public.agents DROP CONSTRAINT agents_machine_slot_range;
--> statement-breakpoint
ALTER TABLE public.agents DROP COLUMN machine_slot;
--> statement-breakpoint
ALTER TABLE public.agents DROP COLUMN workspace_mib;
--> statement-breakpoint
ALTER TABLE public.agents DROP COLUMN harness_logins;
--> statement-breakpoint
-- The durable record of a move under way, with the worker that holds the homes. Neither machine
-- can be deleted while it stands.
CREATE TABLE public.agent_moves (
	agent_id text PRIMARY KEY,
	from_machine_id text NOT NULL,
	to_machine_id text NOT NULL,
	worker jsonb NOT NULL,
	created_at timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE public.agent_moves ADD CONSTRAINT agent_moves_agent_fkey FOREIGN KEY (agent_id) REFERENCES public.agents(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE public.agent_moves ADD CONSTRAINT agent_moves_from_machine_fkey FOREIGN KEY (from_machine_id) REFERENCES public.machines(id) ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE public.agent_moves ADD CONSTRAINT agent_moves_to_machine_fkey FOREIGN KEY (to_machine_id) REFERENCES public.machines(id) ON DELETE RESTRICT;
--> statement-breakpoint
-- The durable intent to delete an agent: it takes no work, and boot resumes the deletion.
ALTER TABLE public.agents ADD COLUMN deleting_at timestamp with time zone;
--> statement-breakpoint
-- The instance a routine runs on, or null for any. Removing that instance pauses the routine,
-- records why and which instance it named, and clears the live reference.
ALTER TABLE public.schedules ADD COLUMN instance_id text;
--> statement-breakpoint
ALTER TABLE public.schedules ADD COLUMN paused_reason text;
--> statement-breakpoint
ALTER TABLE public.schedules ADD COLUMN paused_instance_id text;
--> statement-breakpoint
ALTER TABLE public.schedules ADD CONSTRAINT schedules_instance_fkey FOREIGN KEY (agent_id, instance_id) REFERENCES public.agent_instances(agent_id, id);
--> statement-breakpoint
ALTER TABLE public.schedules ADD CONSTRAINT schedules_paused_reason_check CHECK (paused_reason IS NULL OR (paused_reason = 'instance_removed' AND paused));
--> statement-breakpoint
-- A wake-up of a run whose instance was removed is cancelled for that reason.
ALTER TABLE public.run_wakes DROP CONSTRAINT run_wakes_cancel_reason_check;
--> statement-breakpoint
ALTER TABLE public.run_wakes ADD CONSTRAINT run_wakes_cancel_reason_check CHECK (cancel_reason IN ('replaced', 'agent', 'operator', 'limit', 'instance_removed'));
--> statement-breakpoint
-- A write that gives a folder an owner (an instance placed on a machine, a move under way) holds
-- the home-ownership lock in shared mode until it commits. The workspace sweeper takes it
-- exclusively, re-reads the owners, and only then deletes, so a stale plan never removes a folder
-- that gained an owner after it was planned, whichever process wrote the owner.
CREATE FUNCTION public.take_home_ownership_lock() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock_shared(720144601);
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER agent_instances_home_ownership BEFORE INSERT OR UPDATE OF machine_id ON public.agent_instances FOR EACH STATEMENT EXECUTE FUNCTION public.take_home_ownership_lock();
--> statement-breakpoint
CREATE TRIGGER agent_moves_home_ownership BEFORE INSERT OR UPDATE ON public.agent_moves FOR EACH STATEMENT EXECUTE FUNCTION public.take_home_ownership_lock();
