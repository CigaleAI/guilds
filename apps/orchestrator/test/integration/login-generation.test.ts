// A login's generation: which of its stored credentials' writes start a new one, and which keep it.

import assert from "node:assert/strict";
import { after, test } from "node:test";
import { getMcpServerBySlug } from "../../src/connectors/servers.js";
import {
  connectMcp,
  getMcpConnection,
  INITIAL_LOGIN_GENERATION,
  markMcpConnectionDisconnected,
  saveMcpConnection,
  saveMcpSignIn,
  saveRefreshedMcpConnection,
  updateMcpConnectionSettings,
  type McpConnectionLogin,
  type NewMcpConnection,
} from "../../src/db/mcp.js";
import { mcpDatabase, authorisedLogin } from "../../src/mcp/database.js";
import { McpLoginReplacedError } from "../../src/mcp/errors.js";
import { connect } from "../../src/seed/connect.js";
import { createIsolatedDatabase, dropIsolatedDatabase, uniqueDbName } from "../helpers/postgres.js";
import { inBox } from "../helpers/notion-box.js";

const dbName = uniqueDbName("agent_platform_login_generation");

after(async () => {
  await dropIsolatedDatabase(dbName);
});

const SIGN_IN: McpConnectionLogin = { ciphertext: Buffer.from("new"), nonce: Buffer.from("n"), status: "connected", accountHint: "Acme", oauthState: null };

test("a login's generation changes when it is connected again, and not when its tokens or settings are saved", { timeout: 60_000 }, async () => {
  const database = await connect(await createIsolatedDatabase(dbName));
  const db = database.pool;
  const now = new Date();
  try {
    const notion = await getMcpServerBySlug(db, "notion");
    assert.ok(notion);
    const login: NewMcpConnection = {
      connectionId: "conn_generation",
      bindingId: "bind_generation",
      serverId: notion.id,
      ownerScope: "org",
      ownerId: "org_home",
      ciphertext: Buffer.from("old"),
      nonce: Buffer.from("n"),
      status: "connected",
      settings: { space: "eng" },
    };
    const first = await connectMcp(db, login, now);
    assert.notEqual(first.login_generation, INITIAL_LOGIN_GENERATION);
    assert.deepEqual(first.settings, { space: "eng" });

    const again = await connectMcp(db, { ...login, connectionId: "conn_other" }, now);
    assert.equal(again.id, first.id);
    assert.notEqual(again.login_generation, first.login_generation);
    const signedIn = await saveMcpSignIn(db, first.id, SIGN_IN, now);
    assert.ok(signedIn);
    assert.notEqual(signedIn.login_generation, again.login_generation);

    const kept = signedIn.login_generation;
    assert.equal((await saveMcpConnection(db, first.id, SIGN_IN, now))?.login_generation, kept);
    assert.equal((await saveRefreshedMcpConnection(db, signedIn, SIGN_IN, now))?.login_generation, kept);
    const saved = await updateMcpConnectionSettings(db, first.id, { settings: { space: "ops", login_generation: "chosen" } }, now);
    assert.equal(saved?.login_generation, kept);
    assert.deepEqual(saved?.settings, { space: "ops" });

    assert.equal(await saveRefreshedMcpConnection(db, again, { ...SIGN_IN, ciphertext: Buffer.from("late") }, now), null);
    const stored = await getMcpConnection(db, first.id);
    assert.deepEqual(stored?.ciphertext, SIGN_IN.ciphertext);
    assert.equal(await markMcpConnectionDisconnected(db, again, now), null);
    assert.deepEqual(await getMcpConnection(db, first.id), stored);
    const disconnected = await markMcpConnectionDisconnected(db, signedIn, now);
    assert.deepEqual(disconnected, { ...stored, status: "disconnected" });

    await db.query("UPDATE mcp_connections SET settings = '{}'::jsonb WHERE id = $1", [first.id]);
    assert.equal((await getMcpConnection(db, first.id))?.login_generation, INITIAL_LOGIN_GENERATION);
    const untouched = await updateMcpConnectionSettings(db, first.id, { settings: { login_generation: "chosen" } }, now);
    assert.equal(untouched?.login_generation, INITIAL_LOGIN_GENERATION);
    assert.deepEqual((await db.query("SELECT settings FROM mcp_connections WHERE id = $1", [first.id])).rows, [{ settings: {} }]);
    assert.ok(await saveRefreshedMcpConnection(db, { id: first.id, login_generation: INITIAL_LOGIN_GENERATION }, SIGN_IN, now));

    const calls = mcpDatabase(db);
    await assert.rejects(authorisedLogin(calls, { connectionId: first.id, loginGeneration: kept }), McpLoginReplacedError);
    const held = { connectionId: first.id, loginGeneration: INITIAL_LOGIN_GENERATION };
    assert.equal((await authorisedLogin(calls, held)).connection.id, first.id);
    assert.equal((await authorisedLogin(calls, { connectionId: first.id })).connection.id, first.id);
  } finally {
    await database.close();
  }
});

test("a login's generation is not in what the API answers", { timeout: 60_000 }, () =>
  inBox(async (box) => {
    const stored = await getMcpConnection(box.db, box.orgLogin);
    assert.ok(stored);
    for (const url of ["/api/mcp/connections", `/api/mcp/connections/${box.orgLogin}`]) {
      const answer = await box.send("GET", url);
      assert.equal(answer.statusCode, 200);
      assert.ok(!answer.body.includes("login_generation"), answer.body);
      assert.ok(!answer.body.includes(stored.login_generation));
    }
  }));
