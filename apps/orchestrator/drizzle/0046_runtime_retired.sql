-- Whether an instance's container is not used again, whatever it was retired for. A count of the
-- processes ended for memory in it says so of one cause alone.
ALTER TABLE public.instance_runtimes ADD COLUMN retired boolean NOT NULL DEFAULT false;
--> statement-breakpoint
UPDATE public.instance_runtimes SET retired = true WHERE memory_kills > 0;
