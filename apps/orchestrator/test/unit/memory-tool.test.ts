import assert from "node:assert/strict";
import { test } from "node:test";
import { agentActor } from "../../src/artifacts/actors.js";
import { ArtifactError } from "../../src/artifacts/errors.js";
import { MemoryError } from "../../src/memory/index.js";
import { memoryWrite } from "../../src/toolbox/memory.js";
import { noteRowAt } from "../helpers/artifacts.js";
import { toolInvocation, toolFixture } from "../helpers/toolbox.js";

const actor = agentActor({
  orgId: "org_1",
  guildId: "g_1",
  agentId: "a_1",
  agentName: "researcher",
  runId: "r_1",
});

test("memory_write stores through artifacts and publishes a file change", async () => {
  const published: unknown[] = [];
  const ctx = toolFixture({
    run_id: "r_1",
    agent_id: "a_1",
    guild_id: "g_1",
    sandbox: {} as never,
    secrets: {},
    artifacts: {
      async writeRunMemory(_actor: unknown, agentId: string, write: { content: string; runId: string }) {
        assert.equal(write.runId, "r_1");
        const href = `org/org_1/agents/${agentId}/memory.md`;
        return { written: { href, row: noteRowAt(href, write.content, { kind: "memory" }) } };
      },
    } as never,
    artifact_actor: actor,
    group_chat: {
      publish: async (_guild: string, event: string, payload: unknown) => {
        published.push([event, payload]);
      },
    } as never,
  });
  const result = await memoryWrite.handler(ctx.services, ctx.run, ctx.hooks, toolInvocation("memory_write", { content: "keep this" }));
  assert.equal(result, "org/org_1/agents/a_1/memory.md");
  assert.deepEqual(published, [
    ["guild.artifacts.changed", { scope: "agent", path: "memory.md", agent_id: "a_1" }],
  ]);
});

test("a refused memory_write returns the live Memory and its version after the text, and publishes nothing", async () => {
  const published: unknown[] = [];
  const writes: Array<{ baseVersion?: number }> = [];
  const ctx = toolFixture({
    run_id: "r_1",
    agent_id: "a_1",
    guild_id: "g_1",
    sandbox: {} as never,
    secrets: {},
    artifacts: {
      async writeRunMemory(_actor: unknown, _agentId: string, write: { baseVersion?: number }) {
        writes.push(write);
        return { refused: { version: 7, content: "- written by instance two" } };
      },
    } as never,
    artifact_actor: actor,
    group_chat: { publish: async (...args: unknown[]) => void published.push(args) } as never,
  });
  const result = String(
    await memoryWrite.handler(ctx.services, ctx.run, ctx.hooks, toolInvocation("memory_write", { content: "mine", base_version: 6 })),
  );
  assert.equal(writes[0]?.baseVersion, 6);
  assert.match(result, /^memory_write refused/);
  const text = result.indexOf("- written by instance two");
  assert.ok(text > 0);
  assert.ok(result.indexOf("base_version 7") > text, "the version follows the live text");
  assert.equal(result.slice(0, text).includes("7"), false);
  assert.deepEqual(published, []);
});

test("memory_write falls back to notes when artifacts are absent", async () => {
  const ctx = toolFixture({
    run_id: "r_1",
    agent_id: "a_1",
    guild_id: "g_1",
    sandbox: {} as never,
    secrets: {},
    org_slug: "acme",
    guild_name: "research",
    agent_name: "researcher",
    notes: {
      async withMemory<T>(
        org: string,
        guild: string,
        agent: string,
        fn: (live: string, replace: (content: string, options: { source: string; replacedBy: string }) => string) => Promise<T>,
      ) {
        return fn("", (content, options) => `${org}/${guild}/${agent}:${content}:${options.source}:${options.replacedBy}`);
      },
    } as never,
  });
  const result = await memoryWrite.handler(ctx.services, ctx.run, ctx.hooks, toolInvocation("memory_write", { content: "keep this" }));
  assert.equal(result, "acme/research/researcher:keep this:r_1:run r_1 (direct)");
});

test("memory_write uses memory_replaced_by when the run already named the writer", async () => {
  const ctx = toolFixture({
    run_id: "r_1",
    agent_id: "a_1",
    guild_id: "g_1",
    sandbox: {} as never,
    secrets: {},
    org_slug: "acme",
    guild_name: "research",
    agent_name: "researcher",
    memory_replaced_by: "user manu (Files pane)",
    notes: {
      async withMemory<T>(
        _org: string,
        _guild: string,
        _agent: string,
        fn: (live: string, replace: (content: string, options: { replacedBy: string }) => string) => Promise<T>,
      ) {
        return fn("", (_content, options) => options.replacedBy);
      },
    } as never,
  });
  assert.equal(await memoryWrite.handler(ctx.services, ctx.run, ctx.hooks, toolInvocation("memory_write", { content: "keep" })), "user manu (Files pane)");
});

test("memory_write fails when neither artifacts nor notes are available", async () => {
  const ctx = toolFixture({
    run_id: "r_1",
    agent_id: "a_1",
    guild_id: "g_1",
    sandbox: {} as never,
    secrets: {},
  });
  await assert.rejects(
    () => memoryWrite.handler(ctx.services, ctx.run, ctx.hooks, toolInvocation("memory_write", { content: "keep" })),
    (error: Error) => error instanceof ArtifactError && error.message.includes("artifact store"),
  );
});

test("memory_write rejects a body over the cap before writing", async () => {
  const ctx = toolFixture({
    run_id: "r_1",
    agent_id: "a_1",
    guild_id: "g_1",
    sandbox: {} as never,
    secrets: {},
  });
  await assert.rejects(() => memoryWrite.handler(ctx.services, ctx.run, ctx.hooks, toolInvocation("memory_write", { content: "x".repeat(12_001) })), MemoryError);
});
