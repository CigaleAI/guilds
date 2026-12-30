import { InstanceRuntimes, instanceRuntimesDatabase } from "../../src/generation/runtimes.js";
import type { InstanceId } from "../../src/lib/instance-ids.js";
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { AdmissionCoordinator } from "../../src/admission/coordinator.js";
import type { Database } from "../../src/db/client.js";
import { getAgent } from "../../src/db/agents.js";
import { insertGuild } from "../../src/db/guilds.js";
import { insertOrg } from "../../src/db/orgs.js";
import { ActiveGenerations, activeGenerationsDatabase } from "../../src/generation/active-generations.js";
import { RunRequestError } from "../../src/generation/errors.js";
import { InstanceLifecycle, instanceLifecycleDatabase } from "../../src/generation/instance-lifecycle.js";
import { AgentMachines, agentMachinesDatabase, type GenerationSandboxes } from "../../src/generation/machines.js";
import { OPEN_POLICY } from "../../src/policy/index.js";
import { MountedWorkspace, type MachineWorkspace } from "../../src/sandbox/workspace.js";
import { connect } from "../../src/seed/connect.js";
import { QUIET_HOMES } from "../helpers/containers.js";
import { addTestAgent } from "../helpers/agents.js";
import { tempDir } from "../helpers/env.js";
import { agentConfig, FakeSandboxes } from "../helpers/generation.js";
import { createIsolatedDatabase, dropIsolatedDatabase, uniqueDbName } from "../helpers/postgres.js";

// Phase 4 of agent instances: copying a browser profile from one instance into another, on a
// mounted workspace and on a provider with storage of its own. Harness logins are refused until
// their copy is verified against a provider.

const dbName = uniqueDbName("agent_platform_instance_logins");
const CAPS = { maxInstancesPerAgent: 3, maxPerMachine: null };
let database: Database;
let agentCount = 0;

before(async () => {
  database = await connect(await createIsolatedDatabase(dbName));
  await insertGuild(database.pool, { guildId: "guild_lg", name: "logins", orgId: "org_home" }, new Date());
});

after(async () => {
  await database?.close();
  await dropIsolatedDatabase(dbName);
});

type Provider = "mounted" | "remote" | "without copy";

/** A workspace of a provider that cannot copy between homes. */
function withoutCopy(workspace: MachineWorkspace): MachineWorkspace {
  return {
    identity: workspace.identity,
    prepare: (id, browser) => workspace.prepare(id, browser),
    files: (id) => workspace.files(id),
    remove: (id) => workspace.remove(id),
    removeMachine: () => workspace.removeMachine(),
    snapshot: (id) => workspace.snapshot(id),
  };
}

/** A fresh agent with a browser, and a lifecycle over the real database with homes under a temporary root. */
async function setup(provider: Provider, ownOrg?: string) {
  agentCount += 1;
  const agentId = `a_lg_${agentCount}`;
  const config = agentConfig({ browser: true });
  let orgId = "org_home";
  let guildId = "guild_lg";
  if (ownOrg) {
    // An organisation of its own, so its instances count on no other test's machine.
    const owner = await database.pool.query<{ id: string }>("SELECT id FROM users LIMIT 1");
    await insertOrg(database.pool, { orgId: ownOrg, name: ownOrg, slug: ownOrg.replaceAll("_", "-"), userId: owner.rows[0]?.id ?? "" }, new Date());
    orgId = ownOrg;
    guildId = `guild_${ownOrg}`;
    await insertGuild(database.pool, { guildId, name: ownOrg, orgId }, new Date());
  }
  await addTestAgent(database.pool, orgId, { agentId, guildId, name: `lg-${agentCount}`, config }, new Date());
  const root = tempDir("guilds-logins-");
  class Worker extends MountedWorkspace {
    constructor(id: string) {
      super(root, id, { hostId: "west", volume: "disk", generation: "1" });
    }
  }
  const sandboxes = provider === "mounted"
    ? new FakeSandboxes()
    : Object.assign(new FakeSandboxes(), {
      workspace: async (id: string) => provider === "remote" ? new Worker(id) : withoutCopy(new Worker(id)),
    });
  const machineId = (await getAgent(database.pool, agentId))?.machine_id ?? "";
  const generations = new ActiveGenerations(activeGenerationsDatabase(database.pool), new AdmissionCoordinator(), OPEN_POLICY);
  const containers = sandboxes as unknown as GenerationSandboxes;
  const runtimes = new InstanceRuntimes({ db: instanceRuntimesDatabase(database.pool), sandboxes: containers, generations, homes: QUIET_HOMES }, 0);
  const machines = new AgentMachines({
    db: agentMachinesDatabase(database.pool), sandboxes: containers, workspaceRoot: root, generations, runtimes,
  });
  const db = { ...instanceLifecycleDatabase(database.pool), getAgent: (id: string) => getAgent(database.pool, id) };
  const lifecycle = new InstanceLifecycle({ db, machines, generations, runtimes });
  const home = (id: string) => path.join(root, machineId, id);
  const profile = (id: string) => path.join(home(id), ".browser");
  /** The primary's profile: a cookie file, a running Chrome's lock link, and a nested folder. */
  const seedPrimary = () => {
    mkdirSync(path.join(profile(agentId), "Default"), { recursive: true });
    writeFileSync(path.join(profile(agentId), "Default", "Cookies"), "primary-cookies", { mode: 0o644 });
    symlinkSync("host-123", path.join(profile(agentId), "SingletonLock"));
    symlinkSync("Default/Cookies", path.join(profile(agentId), "cookies-link"));
  };
  return { agentId, root, sandboxes, generations, runtimes, machines, lifecycle, home, profile, seedPrimary };
}

/** Starts the agent's primary and its added instance. */
async function startBoth(runtimes: InstanceRuntimes, agentId: string, addedId: InstanceId): Promise<void> {
  for (const instanceId of [undefined, addedId]) {
    const agent = await getAgent(database.pool, agentId, instanceId);
    assert.ok(agent);
    await runtimes.start(agent);
  }
}

const refusal = (status: number, pattern: RegExp) => (error: unknown) =>
  error instanceof RunRequestError && error.status === status && pattern.test(error.message);

/** Files a home holds besides its own: what a cut-off copy would leave behind. */
const leftovers = (dir: string) => readdirSync(dir).filter((name) => name.endsWith(".copying") || name.endsWith(".replaced"));

for (const provider of ["mounted", "remote"] as const) {
  const where = `a ${provider} workspace`;

  test(`a copy replaces the destination's profile with the source's, both instances stopped, on ${where}`, async () => {
    const { agentId, sandboxes, runtimes, lifecycle, home, profile, seedPrimary } = await setup(provider);
    seedPrimary();
    const added = await lifecycle.add(agentId, 2, CAPS);
    writeFileSync(path.join(profile(added.id), "Old"), "the destination's own");
    await startBoth(runtimes, agentId, added.id);

    await lifecycle.copyLogins(agentId, { source: agentId, destination: added.id, browser: true, harnesses: [] });
    const cookies = path.join(profile(added.id), "Default", "Cookies");
    assert.equal(readFileSync(cookies, "utf8"), "primary-cookies");
    assert.equal(lstatSync(cookies).mode & 0o777, 0o600, "files keep mode 600");
    assert.equal(existsSync(path.join(profile(added.id), "Old")), false, "the profile is replaced whole");
    assert.equal(existsSync(path.join(profile(added.id), "SingletonLock")), false, "a running Chrome's lock is left out");
    assert.ok(lstatSync(path.join(profile(added.id), "cookies-link")).isSymbolicLink(), "a link inside the home stays a link");
    assert.equal(readFileSync(path.join(profile(agentId), "Default", "Cookies"), "utf8"), "primary-cookies", "the source is untouched");
    assert.deepEqual(leftovers(home(added.id)), []);
    assert.deepEqual(sandboxes.destroyed, [agentId, added.id], "both instances stop first");
  });

  test(`a link that leaves the home refuses the copy and leaves the destination as it was, on ${where}`, async () => {
    const { agentId, root, lifecycle, home, profile, seedPrimary } = await setup(provider);
    seedPrimary();
    const added = await lifecycle.add(agentId, 2, CAPS);
    writeFileSync(path.join(profile(added.id), "Old"), "the destination's own");
    writeFileSync(path.join(root, "outside"), "secret");
    symlinkSync(path.join(root, "outside"), path.join(profile(agentId), "Default", "escape"));

    await assert.rejects(
      lifecycle.copyLogins(agentId, { source: agentId, destination: added.id, browser: true, harnesses: [] }),
      /a link leaves the home/,
    );
    assert.equal(readFileSync(path.join(profile(added.id), "Old"), "utf8"), "the destination's own");
    assert.equal(existsSync(path.join(profile(added.id), "Default")), false);
    assert.deepEqual(leftovers(home(added.id)), []);
  });

  test(`an absolute link, or one leading out through another, refuses the copy and leaves the destination as it was, on ${where}`, async () => {
    const { agentId, root, lifecycle, home, profile, seedPrimary } = await setup(provider, `org_lg_links_${provider}`);
    seedPrimary();
    const added = await lifecycle.add(agentId, 2, CAPS);
    writeFileSync(path.join(profile(added.id), "Old"), "the destination's own");
    const copy = { source: agentId, destination: added.id, browser: true, harnesses: [] };
    const unchanged = () => {
      assert.deepEqual(readdirSync(profile(added.id)), ["Old"]);
      assert.equal(readFileSync(path.join(profile(added.id), "Old"), "utf8"), "the destination's own");
      assert.deepEqual(leftovers(home(added.id)), []);
    };

    // Absolute, into the source's own home: the copy would still point at the source.
    const absolute = path.join(profile(agentId), "Default", "absolute");
    symlinkSync(path.join(profile(agentId), "Default", "Cookies"), absolute);
    await assert.rejects(lifecycle.copyLogins(agentId, copy), /a link leaves the home/);
    unchanged();
    rmSync(absolute);

    // Relative and inside the source home, but through a link there that leads out of it.
    writeFileSync(path.join(root, "outside"), "secret");
    symlinkSync(path.join(root, "outside"), path.join(home(agentId), "hop"));
    const indirect = path.join(profile(agentId), "Default", "indirect");
    symlinkSync("../../hop", indirect);
    await assert.rejects(lifecycle.copyLogins(agentId, copy), /a link leaves the home/);
    unchanged();
    rmSync(indirect);

    // Through a folder link and back up: lexically inside, really outside.
    mkdirSync(path.join(root, "far", "deep"), { recursive: true });
    symlinkSync(path.join(root, "far", "deep"), path.join(home(agentId), "tunnel"));
    const climb = path.join(profile(agentId), "Default", "climb");
    symlinkSync("../../tunnel/../../outside", climb);
    await assert.rejects(lifecycle.copyLogins(agentId, copy), /a link leaves the home/);
    unchanged();
    rmSync(climb);

    // Inside the source home, but where it lands the destination's own link leads out of its home.
    mkdirSync(path.join(home(agentId), "shared"));
    writeFileSync(path.join(home(agentId), "shared", "file"), "the source's");
    symlinkSync(path.join(root, "far"), path.join(home(added.id), "shared"));
    writeFileSync(path.join(root, "far", "file"), "elsewhere");
    const across = path.join(profile(agentId), "Default", "across");
    symlinkSync("../../shared/file", across);
    await assert.rejects(lifecycle.copyLogins(agentId, copy), /a link leaves the home/);
    unchanged();
    rmSync(across);

    // A link that resolves nowhere cannot be checked.
    symlinkSync("missing", path.join(profile(agentId), "Default", "dangling"));
    await assert.rejects(lifecycle.copyLogins(agentId, copy), /a link leaves the home/);
    unchanged();
  });

  test(`a link back into the profile through the home is followed in the copy, not the profile it replaces, on ${where}`, async () => {
    const { agentId, lifecycle, home, profile, seedPrimary } = await setup(provider, `org_lg_final_${provider}`);
    seedPrimary();
    // Out of the profile into the home and back in by its name: on the destination, that is the copy.
    symlinkSync("../../.browser/Default/Cookies", path.join(profile(agentId), "Default", "round"));
    const fresh = await lifecycle.add(agentId, 2, CAPS);
    assert.deepEqual(readdirSync(profile(fresh.id)), [], "a fresh instance's profile has none of the source's files");
    const copy = { source: agentId, destination: fresh.id, browser: true, harnesses: [] };

    await lifecycle.copyLogins(agentId, copy);
    const round = path.join(profile(fresh.id), "Default", "round");
    assert.ok(lstatSync(round).isSymbolicLink());
    assert.equal(readFileSync(round, "utf8"), "primary-cookies", "the link ends on the copied cookies");
    assert.deepEqual(leftovers(home(fresh.id)), []);

    // A populated destination: a link its own, replaced profile satisfies but the copy does not,
    // ending on a runtime file both profiles have and a copy leaves out.
    writeFileSync(path.join(profile(fresh.id), "SingletonCookie"), "the destination's own");
    writeFileSync(path.join(profile(agentId), "SingletonCookie"), "the source's own");
    const before = readdirSync(profile(fresh.id)).sort();
    const stale = path.join(profile(agentId), "Default", "stale");
    symlinkSync("../../.browser/SingletonCookie", stale);
    await assert.rejects(lifecycle.copyLogins(agentId, copy), /a link leaves the home/);
    assert.deepEqual(readdirSync(profile(fresh.id)).sort(), before, "the destination is as it was");
    assert.equal(readFileSync(path.join(profile(fresh.id), "SingletonCookie"), "utf8"), "the destination's own");
    assert.equal(readFileSync(path.join(profile(fresh.id), "Default", "Cookies"), "utf8"), "primary-cookies");
    assert.deepEqual(leftovers(home(fresh.id)), []);
    rmSync(stale);

    // Through the staging name, which is gone once the copy is swapped in.
    const staged = path.join(profile(agentId), "Default", "staged");
    symlinkSync("../../.browser.copying/Default/Cookies", staged);
    mkdirSync(path.join(home(agentId), ".browser.copying", "Default"), { recursive: true });
    writeFileSync(path.join(home(agentId), ".browser.copying", "Default", "Cookies"), "source side");
    await assert.rejects(lifecycle.copyLogins(agentId, copy), /a link leaves the home/);
    assert.deepEqual(readdirSync(profile(fresh.id)).sort(), before);
    assert.deepEqual(leftovers(home(fresh.id)), []);
    rmSync(staged);

    // The populated destination still takes a valid copy, the round trip ending on the new cookies.
    writeFileSync(path.join(profile(agentId), "Default", "Cookies"), "newer-cookies");
    await lifecycle.copyLogins(agentId, copy);
    assert.equal(readFileSync(round, "utf8"), "newer-cookies");
    assert.equal(existsSync(path.join(profile(fresh.id), "SingletonCookie")), false, "the old profile is gone");
    assert.deepEqual(leftovers(home(fresh.id)), []);
  });

  test(`a source profile that is a file or a link refuses the copy and the destination still prepares, on ${where}`, async () => {
    const { agentId, machines, lifecycle, home, profile, seedPrimary } = await setup(provider, `org_lg_kind_${provider}`);
    seedPrimary();
    const added = await lifecycle.add(agentId, 2, CAPS, true);
    const third = await lifecycle.add(agentId, 3, CAPS);
    const cookies = path.join(profile(third.id), "Default", "Cookies");
    mkdirSync(path.dirname(cookies));
    writeFileSync(cookies, "third-cookies");
    const agent = await getAgent(database.pool, agentId);
    assert.ok(agent);
    const copy = { source: added.id, destination: third.id, browser: true, harnesses: [] };
    const kept = () => {
      assert.equal(readFileSync(cookies, "utf8"), "third-cookies", "the destination keeps its cookies");
      assert.ok(lstatSync(profile(third.id)).isDirectory() && !lstatSync(profile(third.id)).isSymbolicLink());
      assert.deepEqual(leftovers(home(third.id)), []);
    };
    const own = path.join(home(added.id), "own-profile");
    renameSync(profile(added.id), own);

    // A file, a link to the home itself, a link to a real profile, and each beside a profile aside.
    const kinds: Array<[string, () => void]> = [
      ["a file", () => writeFileSync(profile(added.id), "not a profile")],
      ["a link to the home", () => symlinkSync(".", profile(added.id))],
      ["a link to a profile", () => symlinkSync("own-profile", profile(added.id))],
    ];
    for (const [kind, make] of kinds) {
      for (const aside of [false, true]) {
        make();
        if (aside) mkdirSync(path.join(home(added.id), ".browser.replaced"));
        await assert.rejects(lifecycle.copyLogins(agentId, copy), /\.browser is not a folder on the source instance/, `${kind}, aside ${aside}`);
        kept();
        if (aside) assert.ok(existsSync(path.join(home(added.id), ".browser.replaced")), "nothing of the source is dropped");
        await machines.prepareInstanceHome(agent, third);
        kept();
        rmSync(path.join(home(added.id), ".browser.replaced"), { recursive: true, force: true });
        rmSync(profile(added.id), { force: true });
      }
    }

    // The source's real profile back: the copy goes through and the destination prepares on it.
    renameSync(own, profile(added.id));
    await lifecycle.copyLogins(agentId, copy);
    await machines.prepareInstanceHome(agent, third);
    assert.equal(readFileSync(cookies, "utf8"), "primary-cookies");
    assert.deepEqual(leftovers(home(third.id)), []);
  });

  test(`a link asking for a folder with a trailing slash refuses the copy where the destination has a file, on ${where}`, async () => {
    const { agentId, machines, lifecycle, home, profile, seedPrimary } = await setup(provider, `org_lg_slash_${provider}`);
    seedPrimary();
    const added = await lifecycle.add(agentId, 2, CAPS);
    const cookies = path.join(profile(added.id), "Default", "Cookies");
    mkdirSync(path.dirname(cookies));
    writeFileSync(cookies, "own-cookies");
    const agent = await getAgent(database.pool, agentId);
    assert.ok(agent);
    const copy = { source: agentId, destination: added.id, browser: true, harnesses: [] };
    // A folder on the source, a file of the same name on the destination.
    mkdirSync(path.join(home(agentId), "shared"));
    writeFileSync(path.join(home(added.id), "shared"), "a file");

    for (const text of ["../shared/", "../shared/.", "../shared//", "../shared/./"]) {
      const link = path.join(profile(agentId), "shared");
      symlinkSync(text, link);
      await assert.rejects(lifecycle.copyLogins(agentId, copy), /a link leaves the home/, text);
      assert.equal(readFileSync(cookies, "utf8"), "own-cookies", "the destination keeps its cookies");
      assert.deepEqual(leftovers(home(added.id)), []);
      await machines.prepareInstanceHome(agent, added);
      assert.equal(readFileSync(cookies, "utf8"), "own-cookies");
      rmSync(link);
    }

    // A folder on the destination too: the same link is kept and the destination prepares.
    rmSync(path.join(home(added.id), "shared"));
    mkdirSync(path.join(home(added.id), "shared"));
    symlinkSync("../shared/", path.join(profile(agentId), "shared"));
    await lifecycle.copyLogins(agentId, copy);
    await machines.prepareInstanceHome(agent, added);
    assert.equal(readFileSync(cookies, "utf8"), "primary-cookies");
    assert.ok(lstatSync(path.join(profile(added.id), "shared")).isSymbolicLink());
    assert.deepEqual(leftovers(home(added.id)), []);
  });

  test(`a link to a name starting with two dots is followed through the copy, on fresh and populated destinations, on ${where}`, async () => {
    const { agentId, machines, lifecycle, home, profile, seedPrimary } = await setup(provider, `org_lg_dots_${provider}`);
    seedPrimary();
    const fresh = await lifecycle.add(agentId, 2, CAPS);
    const populated = await lifecycle.add(agentId, 3, CAPS);
    const cookies = path.join(profile(populated.id), "Default", "Cookies");
    mkdirSync(path.dirname(cookies), { recursive: true });
    writeFileSync(cookies, "own-cookies");
    // The old profile has the same `..cache` with the skipped lockfile in it.
    mkdirSync(path.join(profile(populated.id), "..cache"));
    writeFileSync(path.join(profile(populated.id), "..cache", "lockfile"), "old");
    const agent = await getAgent(database.pool, agentId);
    assert.ok(agent);
    const source = profile(agentId);
    mkdirSync(path.join(source, "..cache"));
    writeFileSync(path.join(source, "..cache", "data"), "cached");
    writeFileSync(path.join(source, "..cache", "lockfile"), "runtime");

    // A link to the skipped lockfile would dangle once the copy is in place, old profile or not.
    symlinkSync("..cache/lockfile", path.join(source, "lock"));
    for (const added of [fresh, populated]) {
      const destination = added.id;
      const copy = { source: agentId, destination, browser: true, harnesses: [] };
      await assert.rejects(lifecycle.copyLogins(agentId, copy), /a link leaves the home/, destination);
      assert.deepEqual(leftovers(home(destination)), []);
      await machines.prepareInstanceHome(agent, added);
    }
    assert.equal(readFileSync(cookies, "utf8"), "own-cookies", "the destination keeps its cookies");
    rmSync(path.join(source, "lock"));

    // A link to the copied `..cache` resolves in the copy itself, on either destination.
    symlinkSync("..cache", path.join(source, "cache"));
    symlinkSync("..cache/data", path.join(source, "data"));
    for (const added of [fresh, populated]) {
      const destination = added.id;
      await lifecycle.copyLogins(agentId, { source: agentId, destination, browser: true, harnesses: [] });
      await machines.prepareInstanceHome(agent, added);
      assert.equal(readFileSync(path.join(profile(destination), "cache", "data"), "utf8"), "cached");
      assert.equal(readFileSync(path.join(profile(destination), "data"), "utf8"), "cached");
      assert.equal(readFileSync(path.join(profile(destination), "Default", "Cookies"), "utf8"), "primary-cookies");
      assert.equal(existsSync(path.join(profile(destination), "..cache", "lockfile")), false);
      assert.deepEqual(leftovers(home(destination)), []);
    }
  });

  test(`a source cut off between its renames is put back before it is copied, on ${where}`, async () => {
    const { agentId, lifecycle, home, profile, seedPrimary } = await setup(provider, `org_lg_source_${provider}`);
    seedPrimary();
    const added = await lifecycle.add(agentId, 2, CAPS, true);
    const third = await lifecycle.add(agentId, 3, CAPS);
    mkdirSync(path.join(profile(third.id), "Default"));
    writeFileSync(path.join(profile(third.id), "Default", "Cookies"), "third-cookies");
    const copy = { source: added.id, destination: third.id, browser: true, harnesses: [] };

    // The source's own profile aside and an empty one made since by a prepare.
    renameSync(profile(added.id), path.join(home(added.id), ".browser.replaced"));
    mkdirSync(profile(added.id));
    // A copy refused on the source's link: the source gets its profile back, the destination keeps its own.
    symlinkSync("/etc/passwd", path.join(home(added.id), ".browser.replaced", "escape"));
    await assert.rejects(lifecycle.copyLogins(agentId, copy), /a link leaves the home/);
    assert.equal(readFileSync(path.join(profile(added.id), "Default", "Cookies"), "utf8"), "primary-cookies");
    assert.deepEqual(leftovers(home(added.id)), []);
    assert.equal(readFileSync(path.join(profile(third.id), "Default", "Cookies"), "utf8"), "third-cookies");
    assert.deepEqual(leftovers(home(third.id)), []);
    rmSync(path.join(profile(added.id), "escape"));

    // Aside again, with an empty profile: the copy carries the source's real cookies, not the empty folder.
    renameSync(profile(added.id), path.join(home(added.id), ".browser.replaced"));
    mkdirSync(profile(added.id));
    await lifecycle.copyLogins(agentId, copy);
    assert.equal(readFileSync(path.join(profile(third.id), "Default", "Cookies"), "utf8"), "primary-cookies");
    assert.equal(readFileSync(path.join(profile(added.id), "Default", "Cookies"), "utf8"), "primary-cookies");
    assert.deepEqual(leftovers(home(added.id)), []);
    assert.deepEqual(leftovers(home(third.id)), []);
  });

  test(`a copy cut off at either step is undone or finished by the next, on ${where}`, async () => {
    const { agentId, lifecycle, home, profile, seedPrimary } = await setup(provider);
    seedPrimary();
    const added = await lifecycle.add(agentId, 2, CAPS);
    const other = await lifecycle.add(agentId, 3, CAPS);
    writeFileSync(path.join(profile(other.id), "Own"), "unrelated");

    // Cut off while staging: a partial copy beside the destination.
    mkdirSync(path.join(home(added.id), ".browser.copying"), { recursive: true });
    writeFileSync(path.join(home(added.id), ".browser.copying", "partial"), "x");
    await lifecycle.copyLogins(agentId, { source: agentId, destination: added.id, browser: true, harnesses: [] });
    assert.equal(existsSync(path.join(profile(added.id), "partial")), false);
    assert.deepEqual(leftovers(home(added.id)), []);

    // Cut off between the two renames: the destination's profile aside, the staged copy beside it.
    renameSync(profile(added.id), path.join(home(added.id), ".browser.replaced"));
    mkdirSync(path.join(home(added.id), ".browser.copying"));
    // The next copy fails on a link that leaves the home: the destination gets its own profile back.
    symlinkSync("/etc/passwd", path.join(profile(agentId), "escape"));
    await assert.rejects(
      lifecycle.copyLogins(agentId, { source: agentId, destination: added.id, browser: true, harnesses: [] }),
      /a link leaves the home/,
    );
    assert.equal(readFileSync(path.join(profile(added.id), "Default", "Cookies"), "utf8"), "primary-cookies");
    assert.deepEqual(leftovers(home(added.id)), []);
    assert.equal(readFileSync(path.join(profile(other.id), "Own"), "utf8"), "unrelated", "an unrelated instance is untouched");
  });

  test(`a home prepared after a copy cut off between its renames gets its own profile back first, on ${where}`, async () => {
    const { agentId, machines, lifecycle, home, profile, seedPrimary } = await setup(provider);
    seedPrimary();
    const added = await lifecycle.add(agentId, 2, CAPS, true);
    const cookies = path.join(profile(added.id), "Default", "Cookies");
    assert.equal(readFileSync(cookies, "utf8"), "primary-cookies");
    const agent = await getAgent(database.pool, agentId);
    assert.ok(agent);

    // Cut off between the two renames: the profile aside, a staged copy beside it, no profile.
    renameSync(profile(added.id), path.join(home(added.id), ".browser.replaced"));
    mkdirSync(path.join(home(added.id), ".browser.copying"));
    // The instance's next run prepares its home before any copy is retried.
    await machines.prepareInstanceHome(agent, added);
    assert.equal(readFileSync(cookies, "utf8"), "primary-cookies", "the browser starts on its own profile");
    assert.deepEqual(leftovers(home(added.id)), []);

    // A home already holding an empty profile beside the one aside, as an earlier prepare made it.
    renameSync(profile(added.id), path.join(home(added.id), ".browser.replaced"));
    mkdirSync(profile(added.id));
    // A retried copy that fails still leaves the instance its own profile.
    symlinkSync("/etc/passwd", path.join(profile(agentId), "escape"));
    await assert.rejects(
      lifecycle.copyLogins(agentId, { source: agentId, destination: added.id, browser: true, harnesses: [] }),
      /a link leaves the home/,
    );
    assert.equal(readFileSync(cookies, "utf8"), "primary-cookies", "the failing retry keeps the original cookies");
    assert.deepEqual(leftovers(home(added.id)), []);

    // Cut off after the swap: the copy is in place and the old profile aside is dropped.
    mkdirSync(path.join(home(added.id), ".browser.replaced"));
    writeFileSync(path.join(home(added.id), ".browser.replaced", "Stale"), "old");
    await machines.prepareInstanceHome(agent, added);
    assert.equal(readFileSync(cookies, "utf8"), "primary-cookies");
    assert.deepEqual(leftovers(home(added.id)), []);
  });

  test(`an instance added with copy_logins starts with the primary's profile, on ${where}`, async () => {
    const { agentId, lifecycle, profile, seedPrimary } = await setup(provider);
    seedPrimary();
    const added = await lifecycle.add(agentId, 2, CAPS, true);
    assert.equal(added.logins, "copied");
    assert.equal(added.state, "ready");
    assert.equal(readFileSync(path.join(profile(added.id), "Default", "Cookies"), "utf8"), "primary-cookies");
    const plain = await lifecycle.add(agentId, 3, CAPS);
    assert.equal(plain.logins, "none");
    assert.deepEqual(readdirSync(profile(plain.id)), [], "without copy_logins the profile is empty");
  });
}

test("harness logins, an empty copy, a self copy, and a busy instance are refused before anything changes", async () => {
  const { agentId, generations, lifecycle, profile, seedPrimary } = await setup("mounted");
  seedPrimary();
  const added = await lifecycle.add(agentId, 2, CAPS);
  const copy = { source: agentId, destination: added.id, browser: true, harnesses: [] };
  await assert.rejects(lifecycle.copyLogins(agentId, { ...copy, harnesses: ["claude"] }), refusal(422, /harness logins/));
  await assert.rejects(lifecycle.copyLogins(agentId, { ...copy, browser: false }), refusal(422, /nothing to copy/));
  await assert.rejects(lifecycle.copyLogins(agentId, { ...copy, destination: agentId }), refusal(422, /itself/));
  await assert.rejects(lifecycle.copyLogins(agentId, { ...copy, destination: "inst_missing" }), refusal(404, /not found/));
  generations.holdInstance(added.id);
  await assert.rejects(lifecycle.copyLogins(agentId, copy), refusal(409, /held/));
  generations.releaseInstance(added.id);
  assert.deepEqual(readdirSync(profile(added.id)), []);

  // The primary busy while an instance is added with copy_logins: the add succeeds, the copy is reported failed.
  generations.holdInstance(agentId);
  const third = await lifecycle.add(agentId, 3, CAPS, true);
  generations.releaseInstance(agentId);
  assert.deepEqual([third.state, third.logins], ["ready", "failed"]);
  assert.deepEqual(readdirSync(profile(third.id)), [], "a failed copy leaves the new home empty");
});

test("a copy is refused before anything changes while the last pass did not read the host of the homes", async () => {
  const { agentId, sandboxes, runtimes, lifecycle, profile, seedPrimary } = await setup("remote");
  seedPrimary();
  const added = await lifecycle.add(agentId, 2, CAPS);
  await startBoth(runtimes, agentId, added.id);
  sandboxes.unreadMachines = [added.home_machine_id];
  await runtimes.reconcile();
  sandboxes.unreadMachines = [];
  const copy = { source: agentId, destination: added.id, browser: true, harnesses: [] };
  await assert.rejects(lifecycle.copyLogins(agentId, copy), refusal(503, /cannot be read now, and nothing was copied/));
  assert.deepEqual([sandboxes.destroyed, readdirSync(profile(added.id))], [[], []]);

  await runtimes.reconcile();
  await lifecycle.copyLogins(agentId, copy);
  assert.ok(readdirSync(profile(added.id)).includes("Default"));
});

test("a provider that cannot copy between homes refuses the copy before anything changes", async () => {
  const { agentId, sandboxes, runtimes, lifecycle, profile, seedPrimary } = await setup("without copy");
  seedPrimary();
  const added = await lifecycle.add(agentId, 2, CAPS);
  await startBoth(runtimes, agentId, added.id);
  await assert.rejects(
    lifecycle.copyLogins(agentId, { source: agentId, destination: added.id, browser: true, harnesses: [] }),
    refusal(409, /cannot copy logins/),
  );
  assert.deepEqual(sandboxes.destroyed, [], "no instance stopped");
  assert.deepEqual(readdirSync(profile(added.id)), []);
});
