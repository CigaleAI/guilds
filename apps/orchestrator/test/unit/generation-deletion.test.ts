import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { SandboxError } from "../../src/sandbox/sdk.js";
import { MountedWorkspace } from "../../src/sandbox/workspace.js";
import { RunRequestError } from "../../src/generation/errors.js";
import { tempDir } from "../helpers/env.js";
import {
  AGENT_CONFIG,
  AGENT_MACHINE,
  FakeSandboxes,
  guildDb,
  QUIET_LIFECYCLE,
  guildNotes,
  hangForever,
  makeLoop,
} from "../helpers/generation.js";

describe("generation deletion", { concurrency: 1 }, () => {
  test("delete_agent_purges_its_home_and_rows_and_leaves_the_machine_up", async () => {
    const tmp = tempDir("guilds-gen-");
    const workspace = path.join(tmp, "mach_1", "a_1");
    mkdirSync(workspace, { recursive: true });
    writeFileSync(path.join(workspace, "scratch.txt"), "keep-me-not");
    mkdirSync(path.join(tmp, "mach_1", "a_2"));
    const deleted: Array<[string, string, string]> = [];
    const notes = {
      async deleteAgent(orgSlug: string, guildName: string, name: string) {
        deleted.push([orgSlug, guildName, name]);
      },
    };
    const purged: string[] = [];
    const db = {
      ...QUIET_LIFECYCLE,
      async getAgent(agentId: string) {
        return agentId === "a_1"
          ? { id: "a_1", instance_id: "a_1", name: "researcher", guild_name: "research", org_slug: "acme", config: AGENT_CONFIG, ...AGENT_MACHINE }
          : null;
      },
      async deleteAgent(agentId: string) {
        purged.push(agentId);
      },
    };
    const sandboxes = new FakeSandboxes();
    sandboxes.running.add("mach_1");
    const loop = makeLoop(db, notes, tmp, sandboxes);
    await loop.deleteAgent("a_1");
    assert.deepEqual(sandboxes.destroyed, []);
    assert.deepEqual(sandboxes.stopped, [{ agentId: "a_1", what: "purge" }]);
    assert.deepEqual(deleted, [["acme", "research", "researcher"]]);
    assert.deepEqual(purged, ["a_1"]);
    assert.ok(!existsSync(workspace));
    assert.ok(existsSync(path.join(tmp, "mach_1", "a_2")), "another agent's home stays");
  });

  test("delete_agent_conflicts_while_generating", async () => {
    const db = guildDb(["a_1"]);
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), new FakeSandboxes());
    await loop.beginGeneration("r_1", "a_1");
    await assert.rejects(() => loop.deleteAgent("a_1"), (error: unknown) => {
      assert.ok(error instanceof RunRequestError);
      assert.match(error.detail, /already generating/);
      assert.equal(error.status, 409);
      return true;
    });
  });

  test("delete_guild_purges_members_and_rows", async () => {
    const tmp = tempDir("guilds-gen-");
    for (const agentId of ["a_1", "a_2"]) {
      const workspace = path.join(tmp, "mach_1", agentId);
      mkdirSync(workspace, { recursive: true });
      writeFileSync(path.join(workspace, "scratch.txt"), "keep-me-not");
    }
    const db = guildDb(["a_1", "a_2"]);
    const notes = guildNotes();
    const sandboxes = new FakeSandboxes();
    sandboxes.running.add("mach_1");
    const loop = makeLoop(db, notes, tmp, sandboxes);
    await loop.deleteGuild("guild_1");
    assert.deepEqual(sandboxes.destroyed, []);
    assert.deepEqual(
      sandboxes.stopped.map((item) => item.agentId),
      ["a_1", "a_2"],
    );
    assert.deepEqual(notes.deleted, [["acme", "research"]]);
    assert.deepEqual(db.purged, ["guild_1"]);
    assert.ok(!existsSync(path.join(tmp, "mach_1", "a_1")));
    assert.ok(!existsSync(path.join(tmp, "mach_1", "a_2")));
    assert.ok(!loop.isDeletingGuild("guild_1"));
  });

  test("delete_guild_whose_second_agent_does_not_stop_keeps_every_home_and_row_then_retries", async () => {
    const tmp = tempDir("guilds-gen-");
    for (const agentId of ["a_1", "a_2"]) {
      const workspace = path.join(tmp, "mach_1", agentId);
      mkdirSync(workspace, { recursive: true });
      writeFileSync(path.join(workspace, "scratch.txt"), agentId);
    }
    const db = guildDb(["a_1", "a_2"]);
    const notes = guildNotes();
    const sandboxes = new FakeSandboxes();
    sandboxes.running.add("mach_1");
    let stops = false;
    const stop = sandboxes.purgeAgent.bind(sandboxes);
    sandboxes.purgeAgent = async (sandbox, seat) => {
      if (seat.agentId === "a_2" && !stops) {
        throw new SandboxError("agent-stop failed");
      }
      return stop(sandbox, seat);
    };
    const loop = makeLoop(db, notes, tmp, sandboxes);
    await assert.rejects(() => loop.deleteGuild("guild_1"), (error: unknown) => {
      assert.ok(error instanceof RunRequestError);
      assert.equal(error.status, 503);
      assert.match(error.detail, /guild was not deleted/);
      return true;
    });
    for (const agentId of ["a_1", "a_2"]) {
      assert.equal(readFileSync(path.join(tmp, "mach_1", agentId, "scratch.txt"), "utf8"), agentId, "no home goes");
    }
    assert.deepEqual(db.purged, [], "the guild's rows, with their slots, stay");
    assert.deepEqual(notes.deleted, []);
    assert.ok(!loop.isDeletingGuild("guild_1"), "the guild is released for a retry");

    stops = true;
    await loop.deleteGuild("guild_1");
    assert.deepEqual(db.purged, ["guild_1"]);
    assert.deepEqual(notes.deleted, [["acme", "research"]]);
    for (const agentId of ["a_1", "a_2"]) {
      assert.ok(!existsSync(path.join(tmp, "mach_1", agentId)));
    }
  });

  test("delete_guild_whose_second_home_is_not_removed_is_503_keeps_rows_and_slots_then_retries", async () => {
    const tmp = tempDir("guilds-gen-");
    for (const agentId of ["a_1", "a_2"]) {
      const workspace = path.join(tmp, "mach_1", agentId);
      mkdirSync(workspace, { recursive: true });
      writeFileSync(path.join(workspace, "scratch.txt"), agentId);
    }
    const db = guildDb(["a_1", "a_2"]);
    const notes = guildNotes();
    const failing = { on: true };
    class Busy extends MountedWorkspace {
      override async remove(id: string): Promise<void> {
        if (failing.on && id === "a_2") {
          throw Object.assign(new Error("ENOTEMPTY: directory not empty"), { code: "ENOTEMPTY" });
        }
        await super.remove(id);
      }
    }
    const sandboxes = Object.assign(new FakeSandboxes(), { workspace: async (id: string) => new Busy(tmp, id) });
    sandboxes.running.add("mach_1");
    const loop = makeLoop(db, notes, tmp, sandboxes);
    await assert.rejects(() => loop.deleteGuild("guild_1"), (error: unknown) => {
      assert.ok(error instanceof RunRequestError);
      assert.equal(error.status, 503);
      assert.match(error.detail, /homes already removed stay gone: retry the deletion/);
      return true;
    });
    assert.ok(!existsSync(path.join(tmp, "mach_1", "a_1")), "the home removed before the failure stays gone");
    assert.equal(readFileSync(path.join(tmp, "mach_1", "a_2", "scratch.txt"), "utf8"), "a_2");
    assert.deepEqual(db.purged, [], "the guild's rows, with their slots, stay");
    assert.deepEqual(await db.listAgents("guild_1"), [{ id: "a_1" }, { id: "a_2" }]);
    assert.equal((await db.getAgent?.("a_1"))?.machine_slot, 0);
    assert.equal((await db.getAgent?.("a_2"))?.machine_slot, 1);
    assert.deepEqual(notes.deleted, []);
    assert.equal(loop.isDeletingGuild("guild_1"), false, "the guild is released for a retry");

    failing.on = false;
    await loop.deleteGuild("guild_1");
    assert.deepEqual(db.purged, ["guild_1"]);
    assert.deepEqual(notes.deleted, [["acme", "research"]]);
    for (const agentId of ["a_1", "a_2"]) {
      assert.ok(!existsSync(path.join(tmp, "mach_1", agentId)));
    }
  });

  test("delete_guild_is_retryable_after_cleanup", async () => {
    const db = guildDb(["a_1"]);
    const notes = guildNotes();
    const loop = makeLoop(db, notes, tempDir("guilds-gen-"), new FakeSandboxes());
    await loop.deleteGuild("guild_1");
    await loop.deleteGuild("guild_1");
    assert.deepEqual(db.purged, ["guild_1", "guild_1"]);
  });

  test("delete_guild_missing_is_not_found", async () => {
    const loop = makeLoop(guildDb([]), guildNotes(), tempDir("guilds-gen-"), new FakeSandboxes());
    await assert.rejects(() => loop.deleteGuild("guild_missing"), (error: unknown) => {
      assert.ok(error instanceof RunRequestError);
      assert.match(error.detail, /not found/);
      assert.equal(error.status, 404);
      return true;
    });
  });

  test("delete_guild_conflicts_while_member_generating", async () => {
    const loop = makeLoop(guildDb(["a_1", "a_2"]), guildNotes(), tempDir("guilds-gen-"), new FakeSandboxes());
    await loop.beginGeneration("r_1", "a_2");
    await assert.rejects(() => loop.deleteGuild("guild_1"), (error: unknown) => {
      assert.ok(error instanceof RunRequestError);
      assert.match(error.detail, /already generating/);
      assert.equal(error.status, 409);
      return true;
    });
  });

  test("delete_guild_conflicts_while_dispatching", async () => {
    const loop = makeLoop(guildDb(["a_1"]), guildNotes(), tempDir("guilds-gen-"), new FakeSandboxes());
    loop.groupChat._dispatch_tasks.set("guild_1", { promise: hangForever(), done: () => false });
    await assert.rejects(() => loop.deleteGuild("guild_1"), (error: unknown) => {
      assert.ok(error instanceof RunRequestError);
      assert.match(error.detail, /delivering/);
      assert.equal(error.status, 409);
      return true;
    });
  });
});
