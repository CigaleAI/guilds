-- A question an agent asks one operator of its guild in the group chat. It stays open until that
-- operator answers it or a guild admin withdraws it, and outlives the chat messages and the run it
-- came from: it keeps the question's text, the names of the agent and the operator, and how it closed.
CREATE TABLE public.operator_requests (
	id text PRIMARY KEY,
	org_id text NOT NULL,
	guild_id text NOT NULL,
	agent_id text,
	agent_name text NOT NULL,
	recipient_user_id text,
	recipient_name text NOT NULL,
	question text NOT NULL,
	question_message_id bigint NOT NULL,
	question_seq bigint NOT NULL,
	source_run_id text,
	tool_call_id text,
	state text DEFAULT 'open' NOT NULL,
	answer text,
	answer_seq bigint,
	closed_by_user_id text,
	closed_by_name text,
	created_at timestamp with time zone NOT NULL,
	updated_at timestamp with time zone NOT NULL,
	closed_at timestamp with time zone,
	CONSTRAINT operator_requests_state_check CHECK ((state = ANY (ARRAY['open'::text, 'answered'::text, 'withdrawn'::text]))),
	CONSTRAINT operator_requests_org_id_fkey FOREIGN KEY (org_id) REFERENCES public.orgs(id) ON DELETE CASCADE,
	CONSTRAINT operator_requests_guild_id_fkey FOREIGN KEY (guild_id) REFERENCES public.guilds(id) ON DELETE CASCADE,
	CONSTRAINT operator_requests_agent_id_fkey FOREIGN KEY (agent_id) REFERENCES public.agents(id) ON DELETE SET NULL,
	CONSTRAINT operator_requests_recipient_user_id_fkey FOREIGN KEY (recipient_user_id) REFERENCES public.users(id) ON DELETE SET NULL,
	CONSTRAINT operator_requests_source_run_id_fkey FOREIGN KEY (source_run_id) REFERENCES public.runs(id) ON DELETE SET NULL,
	CONSTRAINT operator_requests_closed_by_user_id_fkey FOREIGN KEY (closed_by_user_id) REFERENCES public.users(id) ON DELETE SET NULL
);
--> statement-breakpoint
CREATE INDEX operator_requests_by_guild ON public.operator_requests USING btree (guild_id, state, created_at);
--> statement-breakpoint
CREATE INDEX operator_requests_open_by_recipient ON public.operator_requests USING btree (recipient_user_id) WHERE (state = 'open'::text);
--> statement-breakpoint
-- One tool call asks one question: a replayed call finds the request it made.
CREATE UNIQUE INDEX operator_requests_tool_call_key ON public.operator_requests USING btree (source_run_id, tool_call_id) WHERE ((source_run_id IS NOT NULL) AND (tool_call_id IS NOT NULL));
--> statement-breakpoint
-- The request a message asks, and the request a message answers.
ALTER TABLE public.group_messages ADD COLUMN request_id text;
--> statement-breakpoint
ALTER TABLE public.group_messages ADD COLUMN answer_to_request_id text;
--> statement-breakpoint
-- A request has at most one answer message.
CREATE UNIQUE INDEX group_messages_answer_to_request_key ON public.group_messages USING btree (answer_to_request_id) WHERE (answer_to_request_id IS NOT NULL);
