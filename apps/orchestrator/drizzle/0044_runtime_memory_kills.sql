-- How many of the processes the kernel ended in the container for memory were noticed. The container's
-- cgroup counts them from its creation, and so does this.
ALTER TABLE public.instance_runtimes ADD COLUMN memory_kills integer NOT NULL DEFAULT 0;
