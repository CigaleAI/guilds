// Seeds a running preview for its Studio walk (docs/contributing/preview-fake-coach.md): for each
// tester pass, an operator and an owner in the organisation, three private guilds, a similar agent in
// two of them, on a machine of their own, a private note and a shared file. Everything goes through
// the orchestrator's API over loopback, each request as the user it names. A name already taken stops it.
//
//   node seed.mjs <org id>    PORT names the orchestrator's port, 8080 by default

import { AGENT_FOCUS, AGENT_NAMES, COACH_MODEL, namesOf, PASSES } from "./fixture.mjs";

const [orgId] = process.argv.slice(2);
const { PORT = "8080" } = process.env;
if (!orgId) {
  throw new Error("seed.mjs needs an org id");
}

/** Sends a request and returns its JSON answer; an answer that is not a success throws. */
async function send(method, path, { headers, body } = {}) {
  const response = await fetch(`http://127.0.0.1:${PORT}${path}`, { method, headers, body });
  const answer = await response.text();
  if (!response.ok) {
    throw new Error(`${method} ${path} answered ${response.status}: ${answer}`);
  }
  return JSON.parse(answer);
}

/** Sends JSON as `user` in the organisation. */
function sendAs(user, method, path, body) {
  return send(method, path, {
    headers: { "X-Guilds-User": user.id, "X-Guilds-Org": orgId, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** Creates a user and makes them a member of the organisation, as its owner `orgOwner`. */
async function addMember(orgOwner, name) {
  const user = await sendAs(orgOwner, "POST", "/api/users", { name });
  await sendAs(orgOwner, "POST", `/api/orgs/${orgId}/members`, { user_id: user.id, role: "member" });
  return user;
}

/** Creates a private guild `admin` administers, which `viewer`, when given, sees without administering it. */
async function addGuild(admin, name, viewer = null) {
  const guild = await sendAs(admin, "POST", "/api/guilds", { name, visibility: "private" });
  if (viewer) {
    await sendAs(admin, "PUT", `/api/guilds/${guild.id}/operators/${viewer.id}`, { role: "operator" });
  }
  return guild;
}

async function addAgent(admin, guild, machine, name) {
  const agent = await sendAs(admin, "POST", `/api/guilds/${guild.id}/agents`, {
    name,
    machine_id: machine.id,
    config: { model: `local/${COACH_MODEL}` },
    focus: AGENT_FOCUS,
  });
  await sendAs(admin, "PUT", `/api/agents/${agent.id}/notes/task.md`, { content: "Wait for a message." });
}

/** Uploads a text file homed in `home`, whose agents alone write it. */
function addFile(user, home, name) {
  return send("POST", "/api/org/files", {
    headers: {
      "X-Guilds-User": user.id,
      "X-Guilds-Org": orgId,
      "Content-Type": "application/octet-stream",
      "X-Filename": name,
      "X-Description": encodeURIComponent("A test file shared with two guilds."),
      "X-Mime": "text/plain",
      "X-Home-Guild": home.id,
      "X-Access-Type": "guild",
      "X-Access-Id": home.id,
      "X-Access-Mode": "write",
    },
    body: `Text of ${name}.`,
  });
}

async function seedPass(orgOwner, pass) {
  const names = namesOf(pass);
  const operator = await addMember(orgOwner, names.operator);
  const owner = await addMember(orgOwner, names.owner);
  // The owner sees A, so that one person sees every grant of the shared file, which is homed there.
  const guildA = await addGuild(operator, names.guildA, owner);
  const guildB = await addGuild(owner, names.guildB, operator);
  const guildC = await addGuild(owner, names.guildC);
  // An agent goes only on a machine whose every agent its creator can see, so no two passes share one.
  const machine = await sendAs(orgOwner, "POST", `/api/orgs/${orgId}/machines`, { name: names.machine });
  await addAgent(operator, guildA, machine, AGENT_NAMES[pass].a);
  await addAgent(owner, guildB, machine, AGENT_NAMES[pass].b);
  await sendAs(operator, "PUT", `/api/org/notes/${names.privateNote}`, {
    content: `# ${names.privateNote}\n\nText of the private note of ${guildA.name}.`,
    expected_version: 0,
    access: { type: "guild", id: guildA.id, mode: "write" },
    home_guild_id: guildA.id,
  });
  const file = await addFile(operator, guildA, names.sharedFile);
  await sendAs(owner, "PUT", `/api/files/${file.id}/access`, {
    subjects: [
      { type: "guild", id: guildA.id, mode: "write" },
      { type: "guild", id: guildB.id, mode: "read" },
      { type: "guild", id: guildC.id, mode: "read" },
    ],
  });
}

const [orgOwner] = await send("GET", "/api/users");
for (const pass of PASSES) {
  await seedPass(orgOwner, pass);
}
