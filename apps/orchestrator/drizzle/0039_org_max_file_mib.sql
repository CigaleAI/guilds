-- Every organisation holds `max_file_mib`, the largest shared file it stores, in MiB: 30 until its
-- owners and admins set another.
ALTER TABLE public.orgs ADD COLUMN max_file_mib integer NOT NULL DEFAULT 30;
--> statement-breakpoint
ALTER TABLE public.orgs ADD CONSTRAINT orgs_max_file_mib_range CHECK (max_file_mib BETWEEN 1 AND 256);
