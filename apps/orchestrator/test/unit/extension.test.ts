import assert from "node:assert/strict";
import { test } from "node:test";
import type pg from "pg";
import type { AppConfig } from "../../src/config/index.js";
import {
  extensionIdentity,
  extensionInstanceAdmin,
  extensionModelCredentials,
  extensionOrgCreated,
  extensionPolicy,
  extensionSandboxes,
  extensionWebApp,
  type SandboxProvider,
  type ServerExtension,
} from "../../src/extension.js";
import { OPEN_POLICY } from "../../src/policy/index.js";
import { userRow } from "../helpers/users.js";

const db = {} as pg.Pool;
const client = {} as pg.PoolClient;

test("extensions without a hook, a policy, or an identity leave core's own in place", () => {
  const plain: ServerExtension[] = [{ name: "a" }, { name: "b" }];
  assert.equal(extensionOrgCreated(plain), undefined);
  assert.equal(extensionPolicy(plain, { db }), undefined);
  assert.equal(extensionIdentity(plain, { db }), undefined);
  assert.equal(extensionInstanceAdmin(plain, { db }), undefined);
  assert.equal(extensionModelCredentials(plain, { db }), undefined);
});

test("the first extension that supplies model credentials is the one used", () => {
  const credentials = { modelCredentials: async () => ({ apiKey: "extension" }) };
  const supplied = extensionModelCredentials(
    [{ name: "a" }, { name: "b", modelCredentials: () => credentials }, { name: "c", modelCredentials: () => credentials }],
    { db },
  );
  assert.equal(supplied, credentials);
});

test("every extension's hook for a new organisation runs, in order", async () => {
  const calls: string[] = [];
  const hook = extensionOrgCreated([
    { name: "a", orgCreated: async (_client, org) => void calls.push(`a:${org.id}`) },
    { name: "b", orgCreated: async () => "defer-machine" },
    { name: "c", orgCreated: async (_client, org) => void calls.push(`c:${org.id}`) },
  ]);
  assert.equal(await hook?.(client, { id: "org_1" }, new Date()), "defer-machine");
  assert.deepEqual(calls, ["a:org_1", "c:org_1"]);
});

test("the first extension that supplies a policy or an identity is the one used", async () => {
  const identity = { currentUser: async () => userRow({ id: "user_1" }) };
  const extensions: ServerExtension[] = [
    { name: "a", identity: () => undefined },
    { name: "b", policy: () => OPEN_POLICY, identity: () => identity },
    {
      name: "c",
      policy: () => {
        throw new Error("not reached");
      },
    },
  ];
  assert.equal(extensionPolicy(extensions, { db }), OPEN_POLICY);
  assert.equal(extensionIdentity(extensions, { db }), identity);

  const rule = async (userId: string) => userId === "user_admin";
  const supplied = extensionInstanceAdmin([{ name: "a" }, { name: "b", instanceAdmin: () => rule }], { db });
  assert.equal(supplied, rule);
});

test("an extension's sandbox provider replaces core's, built from the services it is given", () => {
  const config = { sandboxImage: "agent-runtime:0.4" } as AppConfig;
  const masterKey = Buffer.alloc(32);
  assert.equal(extensionSandboxes([{ name: "a" }], { db, config, masterKey, installId: "install_1" }), undefined);
  const provider = {} as SandboxProvider;
  const seen: unknown[] = [];
  const supplied = extensionSandboxes(
    [
      { name: "a" },
      {
        name: "b",
        sandboxes: (services) => {
          seen.push(services.db, services.config.sandboxImage, services.masterKey, services.installId);
          return provider;
        },
      },
    ],
    { db, config, masterKey, installId: "install_1" },
  );
  assert.equal(supplied, provider);
  assert.deepEqual(seen, [db, "agent-runtime:0.4", masterKey, "install_1"]);
});

test("the first extension that names a build of the operator app is the one served", () => {
  assert.equal(extensionWebApp([{ name: "a" }, { name: "b" }]), undefined);
  assert.equal(
    extensionWebApp([{ name: "a" }, { name: "b", webApp: "/srv/b/dist" }, { name: "c", webApp: "/srv/c/dist" }]),
    "/srv/b/dist",
  );
});
