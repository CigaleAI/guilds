-- An instance's container has the same display and ports as every other, so an instance takes no
-- slot of its machine; the plan's cap alone counts the instances on one.
ALTER TABLE public.agent_instances DROP COLUMN machine_slot;
--> statement-breakpoint
-- A machine's used disk is the sum of its instances' own sizes.
ALTER TABLE public.machines DROP COLUMN workspace_mib;
