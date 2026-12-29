import assert from "node:assert/strict";
import { asAgentId, primaryInstanceId } from "../../src/lib/instance-ids.js";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { repoRoot } from "../../src/lib/paths.js";
import { agentDirectory } from "../../src/machines/index.js";
import {
  RunSandboxes,
  agentSandbox,
  applyRunScripts,
  connectionConfig,
  endpointUrl,
  prepareWorkspace,
  seatEnvironment,
  browserNeedsBlankReset,
  type AgentSeat,
} from "../../src/sandbox/index.js";
import { INSTANCE_PORTS } from "../../src/sandbox/ports.js";
import { openSandboxSdk, SandboxError, stdoutOf, wrapOpenSandbox } from "../../src/sandbox/sdk.js";
import { formatExecution } from "../../src/toolbox/shell.js";

const SEAT: AgentSeat = { agentId: asAgentId("a_1"), instanceId: primaryInstanceId("a_1"), machineId: "mach_1", browserLanguage: "fr-FR" };

test("connectionConfig parses a compose URL", () => {
  const config = connectionConfig("http://opensandbox:8080", "guilds-dev");
  assert.equal(config.domain, "opensandbox:8080");
  assert.equal(config.protocol, "http");
  assert.equal(config.apiKey, "guilds-dev");
  assert.equal(config.useServerProxy, true);
  assert.equal(config.requestTimeoutSeconds, 180);
  assert.equal(config.disableMetrics, true);
});

test("prepareWorkspace lays the agent's home out without a browser profile", () => {
  const root = mkdtempSync(path.join(tmpdir(), "guilds-sandbox-"));
  const plain = prepareWorkspace(root, "mach_1", primaryInstanceId("a_2"));
  assert.equal(plain, agentDirectory(root, "mach_1", primaryInstanceId("a_2")));
  assert.equal(existsSync(path.join(plain, "scripts")), true);
  assert.equal(existsSync(path.join(plain, ".browser")), false);
});

test("an agent's commands carry its home, its port block, and what the call adds", async () => {
  assert.deepEqual(seatEnvironment(SEAT), {
    HOME: "/home/a_1",
    GUILDS_AGENT_HOME: "/home/a_1",
    PORT: String(INSTANCE_PORTS.portsFrom),
    GUILDS_PORTS: `${INSTANCE_PORTS.portsFrom}-${INSTANCE_PORTS.portsTo}`,
  });
  const calls: Array<[string, Record<string, unknown>]> = [];
  const machine = {
    id: "sbx_1",
    commands: {
      async run(command: string, opts?: Record<string, unknown>) {
        calls.push([command, opts ?? {}]);
        return { exit_code: 0 };
      },
    },
  };
  const view = agentSandbox(machine, "/home/a_1", { ...seatEnvironment(SEAT), API_KEY: "secret" });
  await view.commands.run("ls", { timeoutSeconds: 5 });
  await view.commands.run("pwd", { workingDirectory: "/home/a_1/repos/site", envs: { EXTRA: "1", API_KEY: "call" } });
  assert.equal(calls[0]?.[1].workingDirectory, "/home/a_1");
  assert.deepEqual(calls[0]?.[1].envs, { ...seatEnvironment(SEAT), API_KEY: "secret" });
  assert.equal(calls[1]?.[1].workingDirectory, "/home/a_1/repos/site");
  assert.deepEqual(calls[1]?.[1].envs, { ...seatEnvironment(SEAT), API_KEY: "call", EXTRA: "1" });
});

test("endpointUrl adds a scheme", () => {
  assert.equal(endpointUrl({ endpoint: "opensandbox:8080/proxy/1/6080" }), "http://opensandbox:8080/proxy/1/6080");
  assert.equal(endpointUrl({ endpoint: "https://host/vnc/" }), "https://host/vnc");
});

test("browserNeedsBlankReset detects the hosted origin and Chrome error pages", () => {
  assert.equal(browserNeedsBlankReset("[]"), false);
  assert.equal(browserNeedsBlankReset('[{"url":"about:blank","title":""}]'), false);
  assert.equal(browserNeedsBlankReset('[{"url":"https://example.com/","title":"Example"}]'), false);
  assert.equal(browserNeedsBlankReset('[{"url":"https://guilds.run/","title":"guilds.run"}]'), true);
  assert.equal(
    browserNeedsBlankReset('[{"url":"chrome-error://chromewebdata/","title":"guilds.run refused to connect"}]'),
    true,
  );
});

test("waitForBrowser includes the start log", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "guilds-sandbox-"));
  const sandboxes = new RunSandboxes({
    url: "http://opensandbox:8080",
    apiKey: "test",
    image: "agent-runtime:0.4",
    installId: "install_1",
    workspaceRoot: root,
    readySeconds: 1,
  }, { sleep: async () => undefined });
  const fake = {
    id: "sbx_fake",
    commands: {
      async run(command: string) {
        if (command.includes("/run/guilds/a_1/browser.log")) {
          return {
            exit_code: 0,
            logs: { stdout: [{ text: "clearing stale chromium SingletonLock -> old-host-59" }] },
          };
        }
        if (command.includes("-w") && command.includes(String(INSTANCE_PORTS.novnc))) {
          return { exit_code: 0, logs: { stdout: [{ text: "200" }] } };
        }
        if (command.includes("-w") && command.includes(String(INSTANCE_PORTS.cdp))) {
          return { exit_code: 0, logs: { stdout: [{ text: "down" }] } };
        }
        if (command.includes("-w") && command.includes(String(INSTANCE_PORTS.cdpRelay))) {
          return { exit_code: 0, logs: { stdout: [{ text: "502" }] } };
        }
        return { exit_code: 1, logs: { stdout: [] } };
      },
    },
  };
  await assert.rejects(
    () => sandboxes.waitForBrowser(fake, SEAT),
    (error: unknown) => {
      assert.ok(error instanceof SandboxError);
      assert.match(error.message, /browser session failed to start/);
      assert.match(error.message, /vnc=200/);
      assert.match(error.message, /cdp=down/);
      assert.match(error.message, /relay=502/);
      assert.match(error.message, /clearing stale chromium SingletonLock -> old-host-59/);
      return true;
    },
  );
});

test("waitForBrowser navigates off guilds.run onto about:blank", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "guilds-sandbox-"));
  const sandboxes = new RunSandboxes({
    url: "http://opensandbox:8080",
    apiKey: "test",
    image: "agent-runtime:0.4",
    installId: "install_1",
    workspaceRoot: root,
    readySeconds: 1,
  }, { sleep: async () => undefined });
  const commands: string[] = [];
  const fake = {
    id: "sbx_fake",
    commands: {
      async run(command: string) {
        commands.push(command);
        if (command.includes("/json/list")) {
          return {
            exit_code: 0,
            logs: { stdout: [{ text: '[{"url":"https://guilds.run/","title":"guilds.run"}]' }] },
          };
        }
        return { exit_code: 0, logs: { stdout: [] } };
      },
    },
  };
  await sandboxes.waitForBrowser(fake, SEAT);
  const ports = INSTANCE_PORTS;
  assert.ok(
    commands.some((command) =>
      command.includes(`${ports.novnc}/vnc.html`)
      && command.includes(`${ports.cdp}/json/version`)
      && command.includes(`${ports.cdpRelay}/json/version`)),
  );
  assert.ok(commands.some((command) => command.includes(`${ports.cdp}/json/list`)));
  const navigate = commands.find((command) => command.includes("guilds-browser"));
  assert.ok(navigate);
  const blob = navigate.split(" ").pop() ?? "";
  assert.deepEqual(JSON.parse(Buffer.from(blob, "base64").toString("utf8")), {
    op: "navigate",
    url: "about:blank",
    cdp_port: ports.cdp,
  });
});

test("wrapOpenSandbox maps JS SDK signatures onto the Python-used surface", async () => {
  const calls: unknown[] = [];
  const wrapped = wrapOpenSandbox({
    SandboxManager: {
      create(opts: unknown) {
        calls.push(["manager", opts]);
        return {
          async listSandboxInfos(filter: unknown) {
            calls.push(["list", filter]);
            return { items: [{ id: "sbx_1", createdAt: new Date("2026-09-10T11:00:00Z") }] };
          },
          async killSandbox(id: string) {
            calls.push(["kill", id]);
          },
          async getSandboxInfo(id: string) {
            return { id, expiresAt: null, createdAt: new Date("2026-09-10T11:00:00Z") };
          },
        };
      },
    },
    Sandbox: {
      async create(opts: unknown) {
        calls.push(["create", opts]);
        return { id: "sbx_1", commands: { async run() { throw new Error("only a delete goes through this one"); } } };
      },
      async connect(opts: unknown) {
        calls.push(["connect", opts]);
        return {
          id: "sbx_1",
          commands: {
            async run(command: string, runOpts?: unknown, handlers?: { onInit?: (init: { id: string }) => void }) {
              calls.push(["run", command, runOpts]);
              await handlers?.onInit?.({ id: "exec_1" });
              return { id: "exec_1", exitCode: 0, logs: { stdout: [{ text: "ok" }] } };
            },
            async createSession(opts?: { workingDirectory?: string }) {
              calls.push(["session", opts]);
              return "sess_1";
            },
          },
          async getEndpoint(port: number) {
            return { endpoint: `opensandbox:8080/proxy/1/${port}`, headers: { "x-test": "1" } };
          },
          async kill() {
            calls.push(["destroy"]);
          },
        };
      },
    },
  });
  const config = connectionConfig("http://opensandbox:8080", "guilds-dev");
  const manager = await Promise.resolve(wrapped.SandboxManager.create(config));
  const info = await manager.getSandboxInfo!("sbx_1");
  assert.equal(info.expires_at, null);
  await manager.listSandboxInfos!({ states: ["Running"], metadata: { run_id: "r_1" }, page_size: 50 });
  const sandbox = await wrapped.Sandbox.create("python:3.12-slim", {
    timeout: null,
    metadata: { run_id: "r_1" },
    resource: { cpu: "1", memory: "512Mi" },
    volumes: [{ name: "workspace", host: { path: "/tmp/ws" }, mount_path: "/home/agent", read_only: false }],
    extensions: { sandboxId: "mach_1", pool: { name: "mach_1", cpu: 1.1, memoryMib: 2048, maxProcesses: 4096 } },
    connection_config: config,
  });
  let initId = "";
  const result = await sandbox.commands.run("echo ok", {
    working_directory: "/home/agent",
    on_init: (init: { id: string }) => {
      initId = init.id;
    },
  } as never);
  assert.equal(initId, "exec_1");
  const runCall = calls.find((item) => Array.isArray(item) && item[0] === "run") as [string, string];
  assert.equal(runCall[1], "echo 200 > /proc/self/oom_score_adj; echo ok", "the command is ended before the daemon");
  assert.equal(result.exitCode ?? result.exit_code, 0);
  assert.equal(await sandbox.commands.createSession!("/home/agent"), "sess_1");
  const endpoint = await sandbox.getEndpoint!(6080);
  assert.equal(endpoint.endpoint, "opensandbox:8080/proxy/1/6080");
  assert.deepEqual(endpoint.build_request_headers?.(config), { "x-test": "1" });
  await sandbox.destroy?.();
  const createCall = calls.find((item) => Array.isArray(item) && item[0] === "create") as [string, Record<string, unknown>];
  assert.equal(createCall[1].image, "python:3.12-slim");
  assert.equal(createCall[1].timeoutSeconds, null);
  assert.deepEqual(createCall[1].extensions, {
    "opensandbox.extensions.sandbox-id": "mach_1",
    "opensandbox.extensions.resource-pool": "mach_1",
    "opensandbox.extensions.resource-pool-cpu-millis": "1100",
    "opensandbox.extensions.resource-pool-memory-mib": "2048",
    "opensandbox.extensions.resource-pool-pids": "4096",
  });
  assert.deepEqual((createCall[1].volumes as Array<Record<string, unknown>>)[0]?.mountPath, "/home/agent");
  const managerCall = calls.find((item) => Array.isArray(item) && item[0] === "manager") as [string, Record<string, unknown>];
  assert.equal((managerCall[1].connectionConfig as { useServerProxy?: boolean }).useServerProxy, true);
  const connectCall = calls.find((item) => Array.isArray(item) && item[0] === "connect") as [string, Record<string, unknown>];
  assert.deepEqual(connectCall[1], { sandboxId: "sbx_1", connectionConfig: config });
  assert.deepEqual(createCall[1].connectionConfig, { ...config, headers: { "X-Sandbox-If-Labels": '{"run_id":"r_1"}' } });
});

test("an empty line a command printed is one line of its output", async () => {
  const wrapped = wrapOpenSandbox({
    SandboxManager: { create: () => ({}) },
    Sandbox: {
      async create() {
        return { id: "sbx_1", commands: { run: async () => ({ exitCode: 0 }) } };
      },
      async connect() {
        const lines = [{ text: "title" }, { text: "\n" }, { text: "body" }];
        return {
          id: "sbx_1",
          commands: {
            run: async (command: string) =>
              command.endsWith("true") ? { exitCode: 0 } : { exitCode: 1, logs: { stdout: lines, stderr: lines } },
          },
        };
      },
    },
  });
  const created = await wrapped.Sandbox.create("image", {});
  const result = await created.commands.run("cat page");
  assert.equal(stdoutOf(result), "title\n\nbody");
  assert.equal(formatExecution(result), "title\n\nbody\ntitle\n\nbody\nexit_code: 1");
  assert.equal(formatExecution(await created.commands.run("true")), "");
});

test("a sandbox that does not answer once created is deleted, and the create fails for that, whatever the delete does", async () => {
  for (const refused of [false, true]) {
    let [deletes, closes] = [0, 0];
    const wrapped = wrapOpenSandbox({
      SandboxManager: { create: () => ({}) },
      Sandbox: {
        create: async () => ({
          id: "sbx_1",
          commands: { run: async () => ({ exitCode: 0 }) },
          kill: async () => {
            deletes += 1;
            if (refused) {
              throw new Error("the labels differ");
            }
          },
          close: async () => {
            closes += 1;
          },
        }),
        connect: async () => {
          throw new Error("not ready");
        },
      },
    });
    await assert.rejects(wrapped.Sandbox.create("image", {}), /not ready/);
    assert.deepEqual([deletes, closes], [1, 1]);
  }
});

test("wrapOpenSandbox refuses a manager or a sandbox the SDK returns in another shape", async () => {
  const wrapped = wrapOpenSandbox({
    SandboxManager: {
      create() {
        return null;
      },
    },
    Sandbox: {
      async create() {
        return { id: 1, commands: {} };
      },
      async connect() {
        return { id: "sbx_1", commands: { async run() { return {}; } }, kill: "now" };
      },
    },
  });
  const config = connectionConfig("http://opensandbox:8080", "guilds-dev");
  await assert.rejects(async () => wrapped.SandboxManager.create(config), SandboxError);
  await assert.rejects(() => wrapped.Sandbox.create("agent-runtime:0.4", {}), SandboxError);
  await assert.rejects(() => wrapped.Sandbox.connect("sbx_1", {}), SandboxError);
});

test("openSandboxSdk refuses a module that does not export the SDK's calls", async () => {
  const saved = process.env.OPENSANDBOX_SDK_MODULE;
  process.env.OPENSANDBOX_SDK_MODULE = "node:path";
  try {
    await assert.rejects(openSandboxSdk, (error: unknown) => {
      assert.ok(error instanceof SandboxError);
      assert.match(error.message, /does not export SandboxManager\.create, Sandbox\.create and Sandbox\.connect/);
      return true;
    });
  } finally {
    if (saved === undefined) {
      delete process.env.OPENSANDBOX_SDK_MODULE;
    } else {
      process.env.OPENSANDBOX_SDK_MODULE = saved;
    }
  }
});

test("runtime desktop is HD", () => {
  const text = readFileSync(path.join(repoRoot(import.meta.url), "runtime/agent-browser-start"), "utf8");
  assert.match(text, /GEOMETRY="\$\{BROWSER_GEOMETRY:-1280x720\}"/);
  assert.match(text, /-AcceptSetDesktopSize=0/);
  assert.match(text, /--window-size=1280,720/);
});

test("runtime installs regular Chrome not Chrome for Testing", () => {
  const text = readFileSync(path.join(repoRoot(import.meta.url), "runtime/install-chrome.py"), "utf8");
  assert.match(text, /google-chrome-stable_current_amd64\.deb/);
  assert.match(text, /official Google Chrome is not published; using Debian chromium/);
  assert.doesNotMatch(text, /chrome-for-testing/);
  assert.doesNotMatch(text, /last-known-good-versions-with-downloads/);
});

test("runtime launches desktop Chrome with PC-like flags", () => {
  const text = readFileSync(path.join(repoRoot(import.meta.url), "runtime/agent-browser-start"), "utf8");
  assert.match(text, /google-chrome/);
  assert.match(text, /LOCALE_SCRIPT="\$\{GUILDS_LOCALE_SCRIPT:-\/usr\/local\/bin\/guilds-locale\}"/);
  assert.match(text, /python3 "\$LOCALE_SCRIPT" --write-profile/);
  assert.match(text, /--no-sandbox/);
  assert.match(text, /--use-angle=swiftshader/);
  assert.match(text, /--enable-unsafe-swiftshader/);
  // Software compositing: SwiftShader stays for WebGL contexts only.
  assert.match(text, /--disable-gpu-compositing/);
  assert.match(text, /--disable-blink-features=AutomationControlled/);
  assert.match(text, /--lang="\$\{CHROME_LANG:-en-US\}"/);
  assert.match(text, /--accept-lang="\$\{CHROME_ACCEPT_LANG:-en-US,en\}"/);
  assert.doesNotMatch(text, /--disable-gpu(?![\w-])/);
  assert.doesNotMatch(text, /--disable-software-rasterizer/);
  assert.doesNotMatch(text, /--test-type/);
});

test("an instance's browser starts on the ports every instance has", async () => {
  const commands: string[] = [];
  const sandboxes = new RunSandboxes({
    url: "http://opensandbox:8080",
    apiKey: "test",
    image: "agent-runtime:0.4",
    installId: "install_1",
    workspaceRoot: mkdtempSync(path.join(tmpdir(), "guilds-sandbox-")),
    readySeconds: 1,
  }, { sleep: async () => undefined });
  const fake = {
    id: "sbx_fake",
    commands: {
      async run(command: string) {
        commands.push(command);
        return { exit_code: 0, logs: { stdout: [{ text: "[]" }] } };
      },
    },
  };
  await sandboxes.startBrowser(fake, SEAT);
  const ports = INSTANCE_PORTS;
  assert.equal(
    commands[0],
    `/usr/local/bin/agent-browser-start a_1 ${ports.display} ${ports.vnc} ${ports.cdp} ${ports.cdpRelay} ${ports.novnc} fr-FR`,
  );
  const [base] = await sandboxes.novncTarget(
    { ...fake, getEndpoint: async (port: number) => ({ endpoint: `host/route/${port}` }) },
  );
  assert.equal(base, `http://host/route/${INSTANCE_PORTS.novnc}`);
});

test("an agent's CDP target is its DevTools relay endpoint with the host's headers", async () => {
  const sandboxes = new RunSandboxes({
    url: "http://opensandbox:8080",
    apiKey: "test",
    image: "agent-runtime:0.4",
    installId: "install_1",
    workspaceRoot: mkdtempSync(path.join(tmpdir(), "guilds-sandbox-")),
  });
  const commands = { async run() { return { exit_code: 0, logs: { stdout: [] } }; } };
  const [base, headers] = await sandboxes.cdpTarget(
    {
      id: "sbx_fake",
      commands,
      getEndpoint: async (port: number) => ({ endpoint: `host/route/${port}/`, headers: { "X-Route": "r" } }),
    },
  );
  assert.equal(base, `http://host/route/${INSTANCE_PORTS.cdpRelay}`);
  assert.equal(headers["X-Route"], "r");
  await assert.rejects(() => sandboxes.cdpTarget({ id: "sbx_fake", commands }), SandboxError);
});

/** The runtime's agent scripts laid out as in the image: helpers in bin, their library in lib/guilds. */
function runtimeScripts(): string {
  const root = mkdtempSync(path.join(tmpdir(), "guilds-runtime-"));
  const runtime = path.join(repoRoot(import.meta.url), "runtime");
  mkdirSync(path.join(root, "bin"));
  mkdirSync(path.join(root, "lib", "guilds"), { recursive: true });
  for (const name of ["agent-browser-start", "agent-browser-stop", "agent-cli-start"]) {
    copyFileSync(path.join(runtime, name), path.join(root, "bin", name));
  }
  copyFileSync(path.join(runtime, "agent-lib.sh"), path.join(root, "lib", "guilds", "agent-lib.sh"));
  return root;
}

function bash(args: string[]): { status: number | null; stderr: string } {
  const result = spawnSync("bash", args, { encoding: "utf8", timeout: 10_000 });
  return { status: result.status, stderr: result.stderr };
}

test("the agent helpers refuse a malformed agent id, port, or display before touching anything", () => {
  const root = runtimeScripts();
  const bin = (name: string) => path.join(root, "bin", name);
  const ports = INSTANCE_PORTS;
  const browser = [String(ports.display), String(ports.vnc), String(ports.cdp), String(ports.cdpRelay), String(ports.novnc)];
  const relayed = [String(ports.cdpRelay), String(ports.novnc)];
  const refused = [
    [bin("agent-browser-start"), "../a_1", ...browser, "fr-FR"],
    [bin("agent-browser-start"), "a_1", "0", String(ports.vnc), String(ports.cdp), ...relayed, "fr-FR"],
    [bin("agent-browser-start"), "a_1", String(ports.display), "80", String(ports.cdp), ...relayed, "fr-FR"],
    [bin("agent-browser-start"), "a_1", String(ports.display), String(ports.vnc), String(ports.cdp), "80", String(ports.novnc), "fr-FR"],
    [bin("agent-browser-start"), "a_1", ...browser, "fr FR"],
    [bin("agent-browser-start"), "a_1", "2", "fr-FR"],
    [bin("agent-browser-stop"), "../a_1"],
    [bin("agent-browser-stop")],
    [bin("agent-cli-start"), "a 1", String(ports.ttyd), String(ports.portsFrom), String(ports.portsTo)],
    [bin("agent-cli-start"), "a_1", "70000", String(ports.portsFrom), String(ports.portsTo)],
    [bin("agent-cli-start"), "a_1", String(ports.ttyd), String(ports.portsTo), String(ports.portsFrom)],
    [bin("agent-cli-start"), "a_1", "2"],
  ];
  for (const args of refused) {
    const result = bash(args);
    assert.equal(result.status, 2, args.join(" "));
    assert.match(result.stderr, /^usage: /, args.join(" "));
  }
});

test("the agent library validates ports and displays and waits a bounded time", () => {
  const library = path.join(runtimeScripts(), "lib", "guilds", "agent-lib.sh");
  const check = (body: string) => bash(["-c", `source "$0"; ${body}`, library]).status;
  assert.equal(check("valid_port 1024 && valid_port 65535 && valid_port 08080"), 0);
  assert.equal(check("valid_port 1023"), 1);
  assert.equal(check("valid_port 65536"), 1);
  assert.equal(check("valid_port 70x"), 1);
  assert.equal(check("valid_display 10 && valid_display 41"), 0);
  assert.equal(check("valid_display 0"), 1);
  assert.equal(check("valid_agent a_1-B && ! valid_agent ../a && ! valid_agent ''"), 0);
  assert.equal(check("n=0; bump() { n=$((n + 1)); [ $n -ge 3 ]; }; wait_until 10 bump && [ $n = 3 ]"), 0);
  assert.equal(check("wait_until 2 false"), 1);
});

test("runtime hides the --no-sandbox infobar and ships Chromium language packs", () => {
  const image = readFileSync(path.join(repoRoot(import.meta.url), "runtime/Dockerfile"), "utf8");
  assert.match(image, /chromium-l10n/);
  assert.match(image, /CommandLineFlagSecurityWarningsEnabled/);
  assert.match(image, /HomepageLocation": "about:blank/);
  assert.match(image, /RestoreOnStartup": 4/);
  assert.match(image, /\/etc\/chromium\/policies\/managed/);
  assert.match(image, /\/etc\/opt\/chrome\/policies\/managed/);
});

test("runtime relays the DevTools port from every interface with gost, Host set to Chrome's, and waits for the relay", () => {
  const text = readFileSync(path.join(repoRoot(import.meta.url), "runtime/agent-browser-start"), "utf8");
  assert.match(text, /^\s+run_component gost -C "\$relay_config" &$/m);
  const config = /printf -v relay_config '([^']+)' \\\n\s+"\$RELAY_PORT" "\$CDP_PORT" "\$CDP_PORT"/.exec(text);
  assert.ok(config, "the relay config is printed from the relay and DevTools ports");
  const [, template = ""] = config;
  const relay = JSON.parse(template.replace("%s", "9401").replaceAll("%s", "9201"));
  assert.deepEqual(relay.services[0].addr, ":9401");
  assert.deepEqual(relay.services[0].handler, { type: "tcp", metadata: { sniffing: true } });
  assert.deepEqual(relay.services[0].forwarder.nodes[0], {
    name: "chrome",
    addr: "127.0.0.1:9201",
    http: { host: "127.0.0.1:9201" },
  });
  assert.match(text, /curl -sf -o \/dev\/null "http:\/\/127\.0\.0\.1:\$\{RELAY_PORT\}\/json\/version"/);
  assert.match(text, /--remote-debugging-address=127\.0\.0\.1/);
  const image = readFileSync(path.join(repoRoot(import.meta.url), "runtime/Dockerfile"), "utf8");
  assert.match(image, /install -m 755 \/tmp\/gost\/gost \/usr\/local\/bin\/gost/);
});

test("runtime clears stale chromium locks", () => {
  const text = readFileSync(path.join(repoRoot(import.meta.url), "runtime/agent-browser-start"), "utf8");
  assert.match(text, /clear_stale_chromium_locks/);
  assert.match(text, /SingletonLock/);
  assert.match(text, /SingletonCookie/);
  assert.match(text, /SingletonSocket/);
  assert.match(text, /chromium exited \$status/);
});

test("runtime opens Chrome on about:blank instead of restoring the last URL", () => {
  const text = readFileSync(path.join(repoRoot(import.meta.url), "runtime/agent-browser-start"), "utf8");
  assert.match(text, /clear_restored_tabs/);
  assert.match(text, /--homepage=about:blank/);
  assert.match(text, /^\s+about:blank &$/m);
});

test("applyRunScripts materialises snapshotted scripts in the agent's home via write then move", async () => {
  const fileCalls: Array<[string, unknown]> = [];
  const sandbox = {
    id: "sbx_scripts",
    commands: {
      async run() {
        return { exitCode: 0, logs: { stdout: [] } };
      },
    },
    files: {
      async writeFiles(entries: Array<{ path: string; data?: string | Uint8Array | ArrayBuffer }>) {
        fileCalls.push(["write", entries]);
      },
      async moveFiles(entries: Array<{ src: string; dest: string }>) {
        fileCalls.push(["move", entries]);
      },
      async listDirectory() {
        return [];
      },
      async deleteFiles(paths: string[]) {
        fileCalls.push(["delete", paths]);
      },
    },
  };
  await applyRunScripts(sandbox, "/home/a_1", [
    {
      id: "scr_1",
      name: "send_usdc",
      description: "Sign and send USDC",
      parameters: null,
      source: "print('ok')\n",
      source_hash: "abc",
    },
  ]);
  assert.equal(fileCalls[0]?.[0], "write");
  assert.equal(fileCalls[1]?.[0], "move");
  const writes = fileCalls[0]?.[1] as Array<{ path: string; data: string }>;
  const moves = fileCalls[1]?.[1] as Array<{ src: string; dest: string }>;
  assert.equal(writes.length, 1);
  assert.match(writes[0]?.path ?? "", /^\/home\/a_1\/scripts\/\.send_usdc\.[0-9a-f]+\.tmp$/);
  assert.equal(writes[0]?.data, "print('ok')\n");
  assert.equal(moves.length, 1);
  assert.equal(moves[0]?.src, writes[0]?.path);
  assert.equal(moves[0]?.dest, "/home/a_1/scripts/send_usdc.py");
});
