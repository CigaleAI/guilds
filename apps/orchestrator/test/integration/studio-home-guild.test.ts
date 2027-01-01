import { primaryInstanceId } from "../../src/lib/instance-ids.js";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { artifactStore } from "../../src/artifacts/store.js";
import { buildApp } from "../../src/app.js";
import { getAgent } from "../../src/db/agents.js";
import { insertRun } from "../../src/db/runs.js";
import { hiddenGuildsFor } from "../../src/db/guilds.js";
import { insertMember } from "../../src/db/orgs.js";
import { getStudioSession } from "../../src/db/studio.js";
import { getUser, insertUser, type UserRow } from "../../src/db/users.js";
import { NotesStore } from "../../src/notes/store.js";
import { agentScripts } from "../../src/scripts/catalog.js";
import { agentSchedules } from "../../src/schedules/service.js";
import { connect } from "../../src/seed/connect.js";
import { studioFindArtifacts, studioGetArtifact, studioListFileChanges } from "../../src/studio/file-tools.js";
import { studioGetAgentContext } from "../../src/studio/prompt-tools.js";
import { nextRunPromptHash } from "../../src/studio/preview.js";
import { resolveStudioFocus } from "../../src/studio/focus.js";
import { StudioService } from "../../src/studio/index.js";
import type { GuildReferences } from "../../src/studio/references.js";
import type { StudioToolCall, StudioToolDeps } from "../../src/studio/tools.js";
import { HEX_MASTER_KEY, tempDir } from "../helpers/env.js";
import { runSnapshot } from "../helpers/generation.js";
import { templatesRoot } from "../helpers/fixtures.js";
import { TEST_MODEL, connectModelProvider } from "../helpers/models.js";
import { createIsolatedDatabase, dropIsolatedDatabase, uniqueDbName } from "../helpers/postgres.js";

const OWNER = { "X-Guilds-User": "user_operator", "X-Guilds-Org": "org_home" };
const JSON_BODY = { "content-type": "application/json" };

const dbName = uniqueDbName("agent_platform_studio_home_guild");

after(async () => {
  await dropIsolatedDatabase(dbName);
});

test(
  "studio leaves out of every list, read, and pin a note homed in a private guild the session's user does not operate",
  { timeout: 60_000 },
  async () => {
    process.env.SECRETS_MASTER_KEY = HEX_MASTER_KEY;
    const database = await connect(await createIsolatedDatabase(dbName));
    const notes = new NotesStore(tempDir("guilds-studio-home-guild-notes-"), templatesRoot());
    await notes.ensureSystemPrompt();
    const db = database.pool;
    await connectModelProvider(db, "org_home", "deepinfra");
    const artifacts = artifactStore(db, templatesRoot());
    const scripts = agentScripts(db);
    const schedules = agentSchedules(db);
    const studio = new StudioService({ db, artifacts, scripts, schedules, notesSystemPath: notes.systemPath() });
    const app = await buildApp(database, { db, notes, artifacts, scripts, schedules, studio });
    const insider = await insertUser(
      db,
      { userId: "user_vault_keeper", name: "keeper", image: null, email: "keeper@example.com" },
      new Date(),
    );
    await insertMember(db, { org_id: "org_home", user_id: insider.id, role: "member" }, new Date());
    const INSIDER = { "X-Guilds-User": insider.id, "X-Guilds-Org": "org_home" };

    const call = async (method: "GET" | "POST" | "PUT", url: string, headers: Record<string, string>, payload?: object) => {
      const response = await app.inject({
        method,
        url,
        headers: payload ? { ...headers, ...JSON_BODY } : headers,
        ...(payload ? { payload: { ...payload } } : {}),
      });
      assert.ok(response.statusCode < 300, `${method} ${url}: ${response.statusCode} ${response.body}`);
      return response.json() as Record<string, unknown>;
    };

    try {
      // A private guild only the insider operates, and a note homed there that an organisation row reaches.
      const vault = await call("POST", "/api/guilds", INSIDER, { name: "vault", visibility: "private" });
      const homed = await call("PUT", "/api/org/notes/vault-plan.md", INSIDER, {
        content: "kept in the vault",
        home_guild_id: String(vault.id),
        access: { type: "org", id: "org_home", mode: "read" },
      });
      const homedPath = String(homed.display_path);

      // An open guild both operators see, each with a Studio session on it.
      const desk = await call("POST", "/api/guilds", OWNER, { name: "desk" });
      const writer = await call("POST", `/api/guilds/${String(desk.id)}/agents`, OWNER, {
        name: "writer",
        config: { model: TEST_MODEL, browser: false },
      });
      const session = async (headers: Record<string, string>) =>
        String(
          (
            await call("POST", "/api/studio/sessions", headers, {
              mode: "optimize",
              source_guild_id: String(desk.id),
              coach_config: { model: TEST_MODEL, temperature: 0.2 },
            })
          ).id,
        );
      const toolDeps: StudioToolDeps = {
        artifacts,
        db,
        schedules,
        drafts: studio.deps.drafts,
        preview: studio.deps.preview,
        notesSystemPath: notes.systemPath(),
      };
      const succeeds = (pending: Promise<unknown>) => pending.then(() => true, () => false);

      /** What one operator's Studio session on the desk shows of the homed note. */
      const seen = async (headers: Record<string, string>, user: UserRow, sessionId: string) => {
        const state = (await call("GET", `/api/studio/sessions/${sessionId}/state`, headers)) as {
          items: Array<{ display_path: string }>;
        };
        const refs = (await call("GET", `/api/studio/sessions/${sessionId}/references`, headers)) as unknown as GuildReferences;
        const operator = {
          orgId: "org_home",
          sourceGuildId: String(desk.id),
          user,
          hidden: await hiddenGuildsFor(db, "org_home", user.id),
        };
        const toolCall: StudioToolCall = { ...operator, session: (await getStudioSession(db, sessionId))!, generation: 1 };
        const found = (await studioFindArtifacts.handler(toolDeps, toolCall, { query: "vault" })) as {
          artifacts: Array<{ display_path: string }>;
        };
        const changes = (await studioListFileChanges.handler(toolDeps, toolCall, { display_path: homedPath })) as {
          changes: unknown[];
        };
        return {
          state: state.items.some((item) => item.display_path === homedPath),
          references: refs.nodes.some((node) => node.id === homedPath && node.kind === "note"),
          found: found.artifacts.some((item) => item.display_path === homedPath),
          read: await succeeds(studioGetArtifact.handler(toolDeps, toolCall, { display_path: homedPath })),
          changes: changes.changes.length > 0,
          pinned: await succeeds(
            resolveStudioFocus({ db, artifacts }, operator, { kind: "file", display_path: homedPath }, new Date()),
          ),
        };
      };

      const owner = await getUser(db, "user_operator");
      assert.ok(owner);
      const ownerSession = await session(OWNER);
      assert.deepEqual(await seen(OWNER, owner, ownerSession), {
        state: false,
        references: false,
        found: false,
        read: false,
        changes: false,
        pinned: false,
      });
      // A message pinning the note is refused before the coach runs.
      const pinnedOnMessage = await app.inject({
        method: "POST",
        url: `/api/studio/sessions/${ownerSession}/messages`,
        headers: { ...OWNER, ...JSON_BODY },
        payload: { content: "What does this note hold?", focus: { kind: "file", display_path: homedPath } },
      });
      assert.equal(pinnedOnMessage.statusCode, 422, pinnedOnMessage.body);

      const insiderSession = await session(INSIDER);
      assert.deepEqual(await seen(INSIDER, insider, insiderSession), {
        state: true,
        references: true,
        found: true,
        read: true,
        changes: true,
        pinned: true,
      });

      // The open guild's agent embeds the homed note, which its organisation row lets the agent read.
      await call("PUT", `/api/agents/${String(writer.id)}/notes/prompt.md`, INSIDER, { content: `Follow ![[${homedPath}]]\n` });
      /** The inspector's effective prompt and Studio's effective_prompt of the writer, as one operator's session shows them. */
      const prompts = async (headers: Record<string, string>, user: UserRow, sessionId: string) => {
        const inspected = (await call("GET", `/api/studio/sessions/${sessionId}/agents/${String(writer.id)}`, headers)) as {
          effective_prompt: { content: string; prompt_content: string };
        };
        const toolCall: StudioToolCall = {
          orgId: "org_home",
          sourceGuildId: String(desk.id),
          user,
          hidden: await hiddenGuildsFor(db, "org_home", user.id),
          session: (await getStudioSession(db, sessionId))!,
          generation: 1,
        };
        const context = (await studioGetAgentContext.handler(toolDeps, toolCall, {
          agent_id: String(writer.id),
          sections: ["effective_prompt"],
        })) as { effective_prompt: { content: string } };
        return [inspected.effective_prompt.content, inspected.effective_prompt.prompt_content, context.effective_prompt.content];
      };
      for (const text of await prompts(OWNER, owner, ownerSession)) {
        assert.ok(!text.includes("kept in the vault"), "the note's text is not shown to an operator outside its home");
        assert.ok(text.includes(`<unreachable path="${homedPath}"`), "its place holds the unreachable marker");
      }
      for (const text of await prompts(INSIDER, insider, insiderSession)) {
        assert.ok(text.includes("kept in the vault"), "the home's operator is shown what the agent reads");
      }

      // The writer's latest run read the Prompt as the agent reads it; both operators' inspectors call it current.
      const writerRow = await getAgent(db, String(writer.id));
      assert.ok(writerRow);
      const runPromptHash = await nextRunPromptHash(artifacts, writerRow);
      await insertRun(
        db,
        {
          runId: "r_writer_latest",
          agentId: String(writer.id),
          instanceId: primaryInstanceId(String(writer.id)),
          kind: "direct",
          configSnapshot: runSnapshot(writerRow.config),
          systemContent: "system prompt",
          promptContent: "prompt",
          opening: [],
          systemPromptHash: "s",
          agentPromptHash: runPromptHash,
          memoryPromptHash: "m",
        },
        new Date(),
      );
      for (const [headers, sessionId] of [[OWNER, ownerSession], [INSIDER, insiderSession]] as const) {
        const inspected = (await call("GET", `/api/studio/sessions/${sessionId}/agents/${String(writer.id)}`, headers)) as {
          prompt: { effective_hash: string };
          effective_prompt: { sections: { prompt_hash: string }; latest_run: { id: string; prompt_match: boolean } | null };
        };
        assert.equal(inspected.prompt.effective_hash, runPromptHash, "the effective hash is the agent's, not the masked text's");
        assert.equal(inspected.effective_prompt.sections.prompt_hash, runPromptHash);
        assert.deepEqual(inspected.effective_prompt.latest_run && [inspected.effective_prompt.latest_run.id, inspected.effective_prompt.latest_run.prompt_match], [
          "r_writer_latest",
          true,
        ]);
      }

      // A table of the private guild that an organisation row lets the open guild's agent read.
      const ledger = await call("POST", "/api/collections", INSIDER, {
        name: "vault_ledger",
        purpose: "Entries kept in the vault",
        guild_id: String(vault.id),
      });
      await call("PUT", `/api/collections/${String(ledger.id)}/access`, INSIDER, {
        subjects: [
          { type: "guild", id: String(vault.id), mode: "write" },
          { type: "org", id: "org_home", mode: "read" },
        ],
      });
      /** The inspector's state and effective prompt, and Studio's state and effective_prompt of the writer, as one operator's session shows them. */
      const stateTexts = async (headers: Record<string, string>, user: UserRow, sessionId: string) => {
        const inspected = (await call("GET", `/api/studio/sessions/${sessionId}/agents/${String(writer.id)}`, headers)) as {
          state: { content: unknown };
          effective_prompt: { content: string };
        };
        const toolCall: StudioToolCall = {
          orgId: "org_home",
          sourceGuildId: String(desk.id),
          user,
          hidden: await hiddenGuildsFor(db, "org_home", user.id),
          session: (await getStudioSession(db, sessionId))!,
          generation: 1,
        };
        const context = (await studioGetAgentContext.handler(toolDeps, toolCall, {
          agent_id: String(writer.id),
          sections: ["state", "effective_prompt"],
        })) as { state: { content: string }; effective_prompt: { content: string } };
        return [JSON.stringify(inspected.state.content), inspected.effective_prompt.content, context.state.content, context.effective_prompt.content];
      };
      for (const text of await stateTexts(OWNER, owner, ownerSession)) {
        assert.ok(!text.includes("vault_ledger"), "a private guild's table is not listed to an operator outside it");
      }
      for (const text of await stateTexts(INSIDER, insider, insiderSession)) {
        assert.ok(text.includes("vault_ledger"), "the guild's operator is shown the table the agent reads");
      }
    } finally {
      await app.close();
      await database.close();
    }
  },
);
