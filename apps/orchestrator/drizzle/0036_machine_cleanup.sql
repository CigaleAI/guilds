CREATE TABLE public.machine_cleanup (
  machine_id text PRIMARY KEY,
  org_id text NOT NULL,
  host_id text NOT NULL,
  generation text NOT NULL,
  volume text NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  retry_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX machine_cleanup_due ON public.machine_cleanup (retry_at);
