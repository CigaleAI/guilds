-- An agent's machine is the pool its instances run in, and no longer where their homes are: each
-- instance records the machine its home is stored under, which a change of machine leaves as it is.
-- An agent cut off while it moved has homes under two machines, which only the version before this
-- one can finish.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.agent_moves) THEN
    RAISE EXCEPTION 'an agent is still moving between machines: start the version before this one until its move ends, then upgrade';
  END IF;
END $$;
--> statement-breakpoint
-- The table is not altered while rows written earlier in the transaction wait for this check.
SET CONSTRAINTS public.agent_instances_placement_fkey IMMEDIATE;
--> statement-breakpoint
ALTER TABLE public.agent_instances ADD COLUMN home_machine_id text;
--> statement-breakpoint
UPDATE public.agent_instances SET home_machine_id = machine_id;
--> statement-breakpoint
ALTER TABLE public.agent_instances ALTER COLUMN home_machine_id SET NOT NULL;
--> statement-breakpoint
ALTER TABLE public.agent_instances ADD CONSTRAINT agent_instances_home_machine_fkey FOREIGN KEY (org_id, home_machine_id) REFERENCES public.machines(org_id, id) ON DELETE RESTRICT;
--> statement-breakpoint
CREATE INDEX agent_instances_by_home_machine ON public.agent_instances USING btree (home_machine_id);
--> statement-breakpoint
DROP TABLE public.agent_moves;
--> statement-breakpoint
ALTER TABLE public.agent_instances DROP CONSTRAINT agent_instances_state_check;
--> statement-breakpoint
ALTER TABLE public.agent_instances ADD CONSTRAINT agent_instances_state_check CHECK (state IN ('provisioning', 'ready', 'removing'));
--> statement-breakpoint
-- The home-ownership lock goes with the column that names a folder's owner.
DROP TRIGGER agent_instances_home_ownership ON public.agent_instances;
--> statement-breakpoint
CREATE TRIGGER agent_instances_home_ownership BEFORE INSERT OR UPDATE OF home_machine_id ON public.agent_instances FOR EACH STATEMENT EXECUTE FUNCTION public.take_home_ownership_lock();
--> statement-breakpoint
-- Each instance runs in a container of its own. A row is that container, from the start that creates
-- it to the stop that confirms it gone; an instance without one is stopped. Every instance starts
-- out stopped: the orchestrator removes the containers of the version before at its first start.
CREATE TABLE public.instance_runtimes (
	instance_id text PRIMARY KEY,
	machine_id text NOT NULL,
	state text NOT NULL,
	creation text NOT NULL,
	CONSTRAINT instance_runtimes_state_check CHECK (state IN ('starting', 'running', 'stopping', 'unknown'))
);
--> statement-breakpoint
ALTER TABLE public.instance_runtimes ADD CONSTRAINT instance_runtimes_instance_fkey FOREIGN KEY (instance_id) REFERENCES public.agent_instances(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE public.instance_runtimes ADD CONSTRAINT instance_runtimes_machine_fkey FOREIGN KEY (machine_id) REFERENCES public.machines(id) ON DELETE RESTRICT;
--> statement-breakpoint
CREATE INDEX instance_runtimes_by_machine ON public.instance_runtimes USING btree (machine_id);
--> statement-breakpoint
SET CONSTRAINTS public.agent_instances_placement_fkey DEFERRED;
