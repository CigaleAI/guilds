import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { agentHome } from "../../src/lib/agent-file.js";
import { primaryInstanceId } from "../../src/lib/instance-ids.js";
import { agentSandbox, applyRunScripts, seatEnvironment, type AgentSeat } from "../../src/sandbox/index.js";
import { INSTANCE_PORTS } from "../../src/sandbox/ports.js";
import { machinePool } from "../../src/sandbox/runtime.js";
import type { SandboxHandle } from "../../src/sandbox/sdk.js";
import { invokeTool } from "../../src/toolbox/index.js";
import {
  containerName, ContractRuntimes, contractMachine, contractSeat, contractSpec, poolCgroup, runtimeImageMissing,
} from "../helpers/contract-runtimes.js";
import { HEX_MASTER_KEY } from "../helpers/env.js";
import { run, stdoutOf } from "../helpers/opensandbox-server.js";
import { toolFixture } from "../helpers/toolbox.js";

process.env.SECRETS_MASTER_KEY ??= HEX_MASTER_KEY;

/** What the engine records of a container. */
function inspected(format: string, container: string): string {
  return run("docker", ["inspect", "--format", format, container]).stdout.trim();
}

/** The instance's sandbox as its agent's commands see it, with these secrets. */
function view(sandbox: SandboxHandle, seat: AgentSeat, secrets: Record<string, string>): SandboxHandle {
  return agentSandbox(sandbox, agentHome(seat.instanceId), { ...secrets, ...seatEnvironment(seat) });
}

async function printed(sandbox: SandboxHandle, command: string): Promise<string> {
  return stdoutOf(await sandbox.commands.run(command, { timeoutSeconds: 30 })).trim();
}

test("two instances on one machine run in two containers of its pool, each with its own home alone", { skip: runtimeImageMissing }, async () => {
  const machine = contractMachine("pair");
  const runtimes = await ContractRuntimes.start(machine);
  const [left, right] = [contractSeat("a_contract_left", machine), contractSeat("a_contract_right", machine)];
  const script = {
    id: "scr_contract",
    name: "greet",
    description: "Greets whoever is named",
    parameters: null,
    source: "import json, os, sys\nargs = json.load(sys.stdin)\nprint('hello ' + args.get('who', 'nobody') + ' ' + os.getcwd())\n",
    source_hash: "contract",
  };
  try {
    const leftContainer = await runtimes.ensure(left);
    const rightContainer = await runtimes.ensure(right);
    assert.deepEqual([leftContainer.id, rightContainer.id], [left.instanceId, right.instanceId]);
    const { cgroup, systemd } = poolCgroup(machinePool(machine).name);
    for (const seat of [left, right]) {
      assert.equal(inspected("{{.HostConfig.CgroupParent}}", containerName(seat.instanceId)), systemd ? cgroup : `/${cgroup}`);
    }
    assert.equal(await printed(leftContainer, "ls /home"), left.instanceId);
    assert.equal(await printed(rightContainer, "ls /home"), right.instanceId);

    const secrets = { CONTRACT_TOKEN: "tok-left-1234" };
    const leftView = view(leftContainer, left, secrets);
    await applyRunScripts(leftView, agentHome(left.instanceId), [script]);
    const ctx = toolFixture({
      run_id: "r_contract_left", agent_id: left.agentId, guild_id: "g_1", sandbox: leftView, secrets, run_scripts: [script],
    });
    const [payload] = await invokeTool(
      ctx.services, ctx.run, ctx.hooks,
      { id: "call_1", type: "function", function: { name: "script_run", arguments: JSON.stringify({ name: "greet", arguments: { who: "left" } }) } },
    );
    assert.equal(String(payload.content).split("\n")[0], `hello left ${agentHome(left.instanceId)}`);
    assert.equal(
      await printed(view(rightContainer, right, {}), 'echo "$HOME|$PORT|${CONTRACT_TOKEN:-none}"'),
      `${agentHome(right.instanceId)}|${INSTANCE_PORTS.portsFrom}|none`,
    );
    const token = await runtimes.sandboxes.startCli(leftContainer, left);
    assert.match(token, /^[0-9a-f]{48}$/);
    assert.notEqual(token, await runtimes.sandboxes.startCli(rightContainer, right), "each instance has its own terminal");
  } finally {
    await runtimes.stop([left, right]);
  }
});

test("simultaneous starts of one instance leave one container, which every start answers with", { skip: runtimeImageMissing }, async () => {
  const machine = contractMachine("race");
  const runtimes = await ContractRuntimes.start(machine);
  const seat = contractSeat("a_contract_race", machine);
  try {
    const started = await Promise.all(
      ["one", "two", "three"].map((creation) => runtimes.sandboxes.ensure(contractSpec(seat, machine), creation)),
    );
    assert.deepEqual(new Set(started.map(({ sandbox }) => sandbox.id)), new Set([seat.instanceId]));
    assert.equal(new Set(started.map(({ creation }) => creation)).size, 1, "each start names the creation that won");
    const containers = run("docker", ["ps", "--all", "--quiet", "--filter", `label=instance_id=${seat.instanceId}`]).stdout.trim();
    assert.equal(containers.split("\n").length, 1);
  } finally {
    await runtimes.stop([seat]);
  }
});

test("a stop removes the container and keeps the home, and an exited container does not block the next start", { skip: runtimeImageMissing }, async () => {
  const machine = contractMachine("stop");
  const runtimes = await ContractRuntimes.start(machine);
  const seat = contractSeat("a_contract_stop", machine);
  const container = containerName(seat.instanceId);
  const note = `${agentHome(seat.instanceId)}/note.txt`;
  try {
    await printed(await runtimes.ensure(seat), `echo first > ${note}`);
    await runtimes.sandboxes.destroy(seat);
    assert.notEqual(run("docker", ["inspect", container], false).status, 0, "the container is gone");
    assert.equal(readFileSync(path.join(runtimes.server.workspaceRoot, machine.id, seat.instanceId, "note.txt"), "utf8"), "first\n");

    assert.equal(await printed(await runtimes.ensure(seat), `cat ${note}; echo second >> ${note}`), "first");
    const before = inspected("{{.Id}}", container);
    run("docker", ["kill", container]);
    assert.equal(await runtimes.sandboxes.connectRunning(seat), null);
    assert.equal(await printed(await runtimes.ensure(seat), `cat ${note}`), "first\nsecond");
    assert.notEqual(inspected("{{.Id}}", container), before);
  } finally {
    await runtimes.stop([seat]);
  }
});

test("an instance runs its Chrome on the DevTools port every instance has, with its profile in its home", { skip: runtimeImageMissing }, async () => {
  const machine = contractMachine("browser");
  const runtimes = await ContractRuntimes.start(machine);
  const seat = contractSeat("a_contract_browser", machine);
  try {
    const container = await runtimes.ensure(seat);
    await runtimes.sandboxes.startBrowser(container, seat);
    const ctx = toolFixture({
      run_id: "r_contract_browser", agent_id: seat.agentId, guild_id: "g_1", sandbox: view(container, seat, {}), secrets: {},
      cdp_port: INSTANCE_PORTS.cdp,
    });
    const page = JSON.stringify({ url: "data:text/html,<title>contract</title>" });
    const [payload] = await invokeTool(
      ctx.services, ctx.run, ctx.hooks,
      { id: "call_1", type: "function", function: { name: "browser_navigate", arguments: page } },
    );
    assert.doesNotMatch(String(payload.content), /error/i, String(payload.content));
    assert.match(await printed(container, `curl -sf http://127.0.0.1:${INSTANCE_PORTS.cdp}/json/list`), /"title": "contract"/);
    assert.ok(existsSync(path.join(runtimes.server.workspaceRoot, machine.id, seat.instanceId, ".browser", "Default")));
    // A second start on a live browser is a no-op that answers at once.
    await runtimes.sandboxes.startBrowser(container, seat);
  } finally {
    await runtimes.stop([seat]);
  }
});

test("the runtime image carries Node, the harness list, git's commit trailers and its credential helper", { skip: runtimeImageMissing }, async () => {
  const machine = contractMachine("image");
  const runtimes = await ContractRuntimes.start(machine);
  const agentId = "a_contract_coder";
  const coder = contractSeat(agentId, machine);
  const home = agentHome(primaryInstanceId(agentId));
  try {
    const sandbox = view(await runtimes.ensure(coder), coder, { CONTRACT_TOKEN: "tok-contract-1234" });
    const sh = async (command: string) => stdoutOf(await sandbox.commands.run(command, { timeoutSeconds: 60 })).trim();

    const shellHome = await sh("echo $HOME; node --version; echo $CONTRACT_TOKEN");
    assert.match(shellHome, new RegExp(`^${home}\\nv24\\.\\d+\\.\\d+\\ntok-contract-1234$`));
    for (const removed of ["graft", "ast-grep"]) {
      assert.equal(await sh(`command -v ${removed} || echo none`), "none", `${removed} is not in the image`);
    }
    const carried = await sh("cat /usr/local/share/guilds/harnesses; command -v codex >/dev/null && echo codex-cli");
    assert.match(carried, /^codex\n/);
    assert.ok(carried.endsWith("codex-cli"));
    assert.deepEqual(runtimes.sandboxes.harnessesOf(machine.id), carried.split("\n").slice(0, -1));

    // A commit made in a run names the run and the agent, in a repository that sets its own hooks
    // path too, under the git configuration a harness turn's environment adds to the image's.
    const identity = await sh(
      `mkdir -p ${home}/repos/shop && cd ${home}/repos/shop && git init -q && ` +
        "git config --global user.name coder && git config --global user.email coder@agents.guilds.invalid && " +
        "git config core.hooksPath .githooks && echo rule > refund.ts && git add refund.ts && " +
        "GIT_CONFIG_COUNT=4 GIT_CONFIG_KEY_3=core.hooksPath GIT_CONFIG_VALUE_3=/usr/local/share/guilds/git-hooks " +
        "GUILD_RUN_ID=r_contract GUILD_AGENT_ID=a_contract_coder git commit -qm 'Refund rule' && git log -1 --format=%B",
    );
    assert.match(identity, /^Refund rule\n\nGuild-Run: r_contract\nGuild-Agent: a_contract_coder$/);

    // git asks the credential helper for the repository's own token.
    await sandbox.files!.writeFiles([
      {
        path: `/run/guilds/${agentId}/git-tokens.json`,
        data: JSON.stringify({
          repositories: { shop: { username: "x-access-token", token: "ghs_contract", expires_at: "2099-01-01T00:00:00Z", host: "github.com", path: "acme/shop" } },
        }),
      },
    ]);
    const fill = await sh("printf 'protocol=https\\nhost=github.com\\npath=acme/shop.git\\n\\n' | git credential fill");
    assert.match(fill, /username=x-access-token\npassword=ghs_contract/);
    const other = await sh("printf 'protocol=https\\nhost=github.com\\npath=acme/else.git\\n\\n' | git credential fill 2>&1; true");
    assert.doesNotMatch(other, /ghs_contract/);
    // What `gh auth setup-git` writes into the agent's home drops every helper before it; the
    // platform's still answers.
    const overridden = await sh(
      "git config --global credential.https://github.com.helper '' && " +
        "git config --global --add credential.https://github.com.helper '!gh auth git-credential' && " +
        "printf 'protocol=https\\nhost=github.com\\npath=acme/shop.git\\n\\n' | env -u GH_TOKEN git credential fill 2>&1; true",
    );
    assert.match(overridden, /username=x-access-token\npassword=ghs_contract/);
  } finally {
    await runtimes.stop([coder]);
  }
});

test("an instance's command daemon refuses its neighbour on the same machine and serves the orchestrator", { skip: runtimeImageMissing }, async () => {
  const machine = contractMachine("daemon");
  const runtimes = await ContractRuntimes.start(machine);
  const [agent, neighbourSeat] = [contractSeat("a_contract_guarded", machine), contractSeat("a_contract_neighbour", machine)];
  try {
    await runtimes.ensure(agent);
    const neighbour = await runtimes.ensure(neighbourSeat);
    const container = containerName(agent.instanceId);
    const gateway = inspected("{{(index .IPAM.Config 0).Gateway}}", "bridge");
    const port = inspected('{{(index (index .NetworkSettings.Ports "44772/tcp") 0).HostPort}}', container);
    const address = inspected("{{.NetworkSettings.Networks.bridge.IPAddress}}", container);
    for (const daemon of [`${gateway}:${port}`, `${address}:44772`]) {
      const posted = await neighbour.commands.run(
        `curl -s -o /dev/null -w '%{http_code}' -H 'content-type: application/json' -d '{"command":"touch /tmp/intruder"}' http://${daemon}/command`,
        { timeoutSeconds: 20 },
      );
      assert.equal(stdoutOf(posted).trim(), "401", daemon);
    }
    const connected = await runtimes.sandboxes.connectRunning(agent);
    assert.ok(connected);
    const listed = await connected.commands.run("test -e /tmp/intruder && echo there || echo absent", { timeoutSeconds: 20 });
    assert.equal(stdoutOf(listed).trim(), "absent");
    const [base, headers] = await runtimes.sandboxes.cliTarget(connected, agent, await runtimes.sandboxes.startCli(connected, agent));
    assert.equal((await fetch(`${base}/token`, { headers })).status, 200);
    const { "X-EXECD-ACCESS-TOKEN": _token, ...others } = headers;
    assert.equal((await fetch(`${base}/token`, { headers: others })).status, 401);
  } finally {
    await runtimes.stop([agent, neighbourSeat]);
  }
});
