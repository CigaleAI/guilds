-- The operator's standing purpose for an agent is the agent's Prompt: its text, version, hash and
-- time sit in `agents.prompt*`, and the versions it replaced in `prompt_revisions`.
ALTER TABLE public.agents RENAME COLUMN task TO prompt;
--> statement-breakpoint
ALTER TABLE public.agents RENAME COLUMN task_version TO prompt_version;
--> statement-breakpoint
ALTER TABLE public.agents RENAME COLUMN task_hash TO prompt_hash;
--> statement-breakpoint
ALTER TABLE public.agents RENAME COLUMN task_updated_at TO prompt_updated_at;
--> statement-breakpoint
ALTER TABLE public.task_revisions RENAME TO prompt_revisions;
--> statement-breakpoint
ALTER TABLE public.prompt_revisions RENAME CONSTRAINT task_revisions_pkey TO prompt_revisions_pkey;
--> statement-breakpoint
ALTER TABLE public.prompt_revisions RENAME CONSTRAINT task_revisions_agent_version_unique TO prompt_revisions_agent_version_unique;
--> statement-breakpoint
ALTER TABLE public.prompt_revisions RENAME CONSTRAINT task_revisions_agent_org_fkey TO prompt_revisions_agent_org_fkey;
--> statement-breakpoint
ALTER TABLE public.prompt_revisions RENAME CONSTRAINT task_revisions_org_id_fkey TO prompt_revisions_org_id_fkey;
--> statement-breakpoint
ALTER INDEX public.task_revisions_by_agent RENAME TO prompt_revisions_by_agent;
--> statement-breakpoint
-- A run records the hash of the Prompt it started from.
ALTER TABLE public.runs RENAME COLUMN task_prompt_hash TO agent_prompt_hash;
--> statement-breakpoint
ALTER INDEX public.runs_by_agent_task_hash RENAME TO runs_by_agent_prompt_hash;
--> statement-breakpoint
-- A change to a Prompt names its agent in `prompt_agent_id`, at `org/<org_id>/agents/<agent_id>/prompt.md`.
ALTER TABLE public.file_changes RENAME COLUMN task_agent_id TO prompt_agent_id;
--> statement-breakpoint
ALTER TABLE public.file_changes RENAME CONSTRAINT file_changes_task_agent_id_fkey TO file_changes_prompt_agent_id_fkey;
--> statement-breakpoint
ALTER INDEX public.file_changes_by_task_agent RENAME TO file_changes_by_prompt_agent;
--> statement-breakpoint
-- The display path of an agent's Prompt, from the path its `task.md` had; any other path as it is.
CREATE FUNCTION pg_temp.prompt_display_path(display_path text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT regexp_replace(display_path, '^(org/[^/]+/agents/[^/]+)/task\.md$', '\1/prompt.md')
$$;
--> statement-breakpoint
UPDATE public.file_changes
   SET display_path = pg_temp.prompt_display_path(display_path)
 WHERE display_path ~ '^org/[^/]+/agents/[^/]+/task\.md$';
--> statement-breakpoint
-- A run's metadata, and its system row's, name where its Prompt came from as `prompt_source`.
CREATE FUNCTION pg_temp.prompt_source_metadata(metadata jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE AS $$
  SELECT (metadata - 'task_source') || jsonb_build_object(
    'prompt_source',
    CASE
      WHEN jsonb_typeof(metadata #> '{task_source,display_path}') = 'string' THEN
        jsonb_set(
          metadata->'task_source',
          '{display_path}',
          to_jsonb(pg_temp.prompt_display_path(metadata #>> '{task_source,display_path}')))
      ELSE metadata->'task_source'
    END)
$$;
--> statement-breakpoint
UPDATE public.runs SET metadata = pg_temp.prompt_source_metadata(metadata) WHERE metadata ? 'task_source';
--> statement-breakpoint
UPDATE public.messages SET metadata = pg_temp.prompt_source_metadata(metadata) WHERE metadata ? 'task_source';
--> statement-breakpoint
DROP FUNCTION pg_temp.prompt_source_metadata(jsonb);
--> statement-breakpoint
-- A recipe document is version 3: a role holds its `prompt`, and the guild its `description`. A
-- document with no role keeps its empty `roles`.
UPDATE public.recipes r
   SET body = jsonb_set(
         jsonb_set(
           jsonb_set(r.body, '{version}', '3'::jsonb),
           '{guild}',
           CASE
             WHEN r.body->'guild' ? 'objective'
               THEN ((r.body->'guild') - 'objective') || jsonb_build_object('description', r.body #> '{guild,objective}')
             ELSE r.body->'guild'
           END),
         '{roles}',
         (SELECT COALESCE(jsonb_agg(
                   CASE WHEN jsonb_typeof(e.role) = 'object' AND e.role ? 'task' THEN (e.role - 'task') || jsonb_build_object('prompt', e.role->'task') ELSE e.role END
                   ORDER BY e.ord), '[]'::jsonb)
            FROM jsonb_array_elements(r.body->'roles') WITH ORDINALITY AS e(role, ord)))
 WHERE r.body->'version' = '2'::jsonb
   AND jsonb_typeof(r.body->'guild') = 'object'
   AND jsonb_typeof(r.body->'roles') = 'array';
--> statement-breakpoint
-- What validating a recipe reports about a role's Prompt: its code is `prompt.<what>` and its field
-- `roles.<role>.prompt`. The guild's description is the field `guild.description`.
CREATE FUNCTION pg_temp.prompt_field_path(field text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN field = 'guild.objective' THEN 'guild.description'
    ELSE regexp_replace(field, '^(roles\.[^.]+)\.task$', '\1.prompt')
  END
$$;
--> statement-breakpoint
-- A list of findings with each code and field path under those names; a value that is no list as it is.
CREATE FUNCTION pg_temp.prompt_findings(findings jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN jsonb_typeof(findings) <> 'array' THEN findings
    ELSE COALESCE(
      (SELECT jsonb_agg(
                CASE
                  WHEN jsonb_typeof(e.finding) <> 'object' THEN e.finding
                  ELSE e.finding
                    || CASE WHEN jsonb_typeof(e.finding->'code') = 'string'
                         THEN jsonb_build_object('code', regexp_replace(e.finding->>'code', '^task\.', 'prompt.'))
                         ELSE '{}'::jsonb END
                    || CASE WHEN jsonb_typeof(e.finding->'path') = 'string'
                         THEN jsonb_build_object('path', pg_temp.prompt_field_path(e.finding->>'path'))
                         ELSE '{}'::jsonb END
                END
                ORDER BY e.ord)
         FROM jsonb_array_elements(findings) WITH ORDINALITY AS e(finding, ord)),
      '[]'::jsonb)
  END
$$;
--> statement-breakpoint
-- An apply's preview lists what it creates under the recipe's names: the guild's `description`,
-- each agent's `prompt`, and the findings, errors and unreviewed fields that name them.
UPDATE public.recipe_applies a
   SET preview = a.preview
         || CASE WHEN a.preview ? 'findings' THEN jsonb_build_object('findings', pg_temp.prompt_findings(a.preview->'findings')) ELSE '{}'::jsonb END
         || CASE WHEN a.preview ? 'errors' THEN jsonb_build_object('errors', pg_temp.prompt_findings(a.preview->'errors')) ELSE '{}'::jsonb END
         || CASE WHEN jsonb_typeof(a.preview->'unreviewed') = 'array' THEN jsonb_build_object('unreviewed', (
              SELECT COALESCE(jsonb_agg(
                        CASE WHEN jsonb_typeof(e.field) = 'string' THEN to_jsonb(pg_temp.prompt_field_path(e.field #>> '{}')) ELSE e.field END
                        ORDER BY e.ord), '[]'::jsonb)
                FROM jsonb_array_elements(a.preview->'unreviewed') WITH ORDINALITY AS e(field, ord))) ELSE '{}'::jsonb END
         || CASE WHEN jsonb_typeof(a.preview->'creates') = 'object' THEN jsonb_build_object('creates', a.preview->'creates'
              || CASE WHEN jsonb_typeof(a.preview #> '{creates,guild}') = 'object' AND a.preview #> '{creates,guild}' ? 'objective' THEN jsonb_build_object('guild',
                   ((a.preview #> '{creates,guild}') - 'objective')
                   || jsonb_build_object('description', a.preview #> '{creates,guild,objective}')) ELSE '{}'::jsonb END
              || CASE WHEN jsonb_typeof(a.preview #> '{creates,agents}') = 'array' THEN jsonb_build_object('agents', (
                   SELECT COALESCE(jsonb_agg(
                             CASE WHEN jsonb_typeof(e.agent) = 'object' AND e.agent ? 'task' THEN (e.agent - 'task') || jsonb_build_object('prompt', e.agent->'task') ELSE e.agent END
                             ORDER BY e.ord), '[]'::jsonb)
                     FROM jsonb_array_elements(a.preview #> '{creates,agents}') WITH ORDINALITY AS e(agent, ord))) ELSE '{}'::jsonb END)
            ELSE '{}'::jsonb END,
       warnings = pg_temp.prompt_findings(a.warnings)
 WHERE jsonb_typeof(a.preview) = 'object';
--> statement-breakpoint
DROP FUNCTION pg_temp.prompt_findings(jsonb);
--> statement-breakpoint
DROP FUNCTION pg_temp.prompt_field_path(text);
--> statement-breakpoint
-- A Studio draft is of an agent's Prompt, cites a version of it as `prompt_revision`, and names
-- the Prompt's display path as its source.
ALTER TABLE public.studio_drafts DROP CONSTRAINT studio_drafts_resource_kind_check;
--> statement-breakpoint
UPDATE public.studio_drafts SET resource_kind = 'agent_prompt' WHERE resource_kind = 'agent_task';
--> statement-breakpoint
ALTER TABLE public.studio_drafts ADD CONSTRAINT studio_drafts_resource_kind_check CHECK (resource_kind = 'agent_prompt');
--> statement-breakpoint
UPDATE public.studio_drafts
   SET source_display_path = pg_temp.prompt_display_path(source_display_path)
 WHERE source_display_path ~ '^org/[^/]+/agents/[^/]+/task\.md$';
--> statement-breakpoint
DROP FUNCTION pg_temp.prompt_display_path(text);
--> statement-breakpoint
-- A list of evidence references or warnings with the kind `task_revision` as `prompt_revision`.
CREATE FUNCTION pg_temp.prompt_evidence(refs jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN jsonb_typeof(refs) <> 'array' THEN refs
    ELSE COALESCE(
      (SELECT jsonb_agg(
                CASE WHEN jsonb_typeof(e.ref) = 'object' AND e.ref->>'kind' = 'task_revision' THEN e.ref || '{"kind": "prompt_revision"}'::jsonb ELSE e.ref END
                ORDER BY e.ord)
         FROM jsonb_array_elements(refs) WITH ORDINALITY AS e(ref, ord)),
      '[]'::jsonb)
  END
$$;
--> statement-breakpoint
UPDATE public.studio_drafts
   SET evidence_refs = pg_temp.prompt_evidence(evidence_refs),
       evidence_warnings = pg_temp.prompt_evidence(evidence_warnings)
 WHERE evidence_refs @> '[{"kind": "task_revision"}]'::jsonb
    OR evidence_warnings @> '[{"kind": "task_revision"}]'::jsonb;
--> statement-breakpoint
DROP FUNCTION pg_temp.prompt_evidence(jsonb);
--> statement-breakpoint
-- A Studio session records its source guild's description as `description`, and offers the tools
-- `studio_create_prompt_draft` and `studio_list_prompt_revisions`.
UPDATE public.studio_sessions
   SET source_guild_snapshot = (source_guild_snapshot - 'objective')
         || jsonb_build_object('description', source_guild_snapshot->'objective')
 WHERE source_guild_snapshot ? 'objective';
--> statement-breakpoint
UPDATE public.studio_sessions s
   SET config_snapshot = jsonb_set(s.config_snapshot, '{tool_schemas}', (
         SELECT COALESCE(jsonb_agg(
                   CASE e.tool #>> '{function,name}'
                     WHEN 'studio_create_task_draft' THEN jsonb_set(e.tool, '{function,name}', '"studio_create_prompt_draft"'::jsonb)
                     WHEN 'studio_list_task_revisions' THEN jsonb_set(e.tool, '{function,name}', '"studio_list_prompt_revisions"'::jsonb)
                     ELSE e.tool
                   END
                   ORDER BY e.ord), '[]'::jsonb)
           FROM jsonb_array_elements(s.config_snapshot->'tool_schemas') WITH ORDINALITY AS e(tool, ord)))
 WHERE jsonb_typeof(s.config_snapshot->'tool_schemas') = 'array'
   AND (s.config_snapshot->'tool_schemas' @> '[{"function": {"name": "studio_create_task_draft"}}]'::jsonb
     OR s.config_snapshot->'tool_schemas' @> '[{"function": {"name": "studio_list_task_revisions"}}]'::jsonb);
