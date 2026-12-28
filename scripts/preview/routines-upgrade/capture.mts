// Records proposals.json: the access request of each bundle in fixture.mjs, as the build at commit
// 04fd976d, the last before the routine tools were renamed, returns it. The arguments and the
// widget are that build's own, verbatim; nothing in them is computed by this tree.
//
// Run it again after a change to fixture.mjs or to the state seed.ts writes. It needs a checkout of
// 04fd976d with its packages installed, and an empty database:
//
//   git worktree add --detach /tmp/guilds-04fd976d 04fd976d
//   (cd /tmp/guilds-04fd976d && pnpm install --frozen-lockfile)
//   createdb routines_upgrade_capture
//   cd apps/orchestrator
//   CHECKOUT=/tmp/guilds-04fd976d DATABASE_URL=postgresql://…/routines_upgrade_capture \
//     node --import tsx ../../scripts/preview/routines-upgrade/capture.mts
//   dropdb routines_upgrade_capture
//
// The 04fd976d build migrates and seeds the database and writes what scripts/preview-stack.sh seeds
// before seed.ts: a connected provider, its model as the default, and the guild and agent `preview`.
// Then seed.ts's `writeBundleState` writes each bundle, and 04fd976d's `studioEditAccess` handler
// proposes the change. No model and no service is called.
//
// The hashes in a widget bind the text of the target agent's access, which depends on:
//   - the agent's name;
//   - the native tools of the build, their order, and whether each is on for the agent and set on it,
//     from the platform's, the organisation's, the guild's and the agent's bindings;
//   - each connector login the agent's bindings resolve: its connector's name, owner, account and
//     status, and its tools with their settings. A new preview has none.
// They depend on no id, model, provider, other guild or agent, Task, or time.

import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { STORED_TOOL, UPGRADE_BUNDLES } from "./fixture.mjs";
import { loadBundleOwner, writeBundleState } from "./seed.js";

const RECORDED_COMMIT = "04fd976d";
const MODEL = "deepinfra/zai-org/GLM-5.3-Flash";

const { CHECKOUT, DATABASE_URL } = process.env;
if (!CHECKOUT || !DATABASE_URL) {
  throw new Error("capture.mts needs CHECKOUT and DATABASE_URL");
}
const git = (...args: string[]) =>
  execFileSync("git", ["-C", CHECKOUT, ...args], { encoding: "utf8" }).trim();
if (!git("rev-parse", "HEAD").startsWith(RECORDED_COMMIT) || git("status", "--porcelain")) {
  throw new Error(`${CHECKOUT} is not a clean checkout of ${RECORDED_COMMIT}`);
}

const load = (file: string) => import(`${CHECKOUT}/apps/orchestrator/src/${file}`);
const { addAgent } = await load("agents/service.ts");
const { validateAgentConfig } = await load("agents/validation.ts");
const { loadOperatorActor } = await load("artifacts/actors.ts");
const { artifactStore } = await load("artifacts/store.ts");
const { NO_HIDDEN_GUILDS } = await load("artifacts/types.ts");
const { defaultTemplatesRoot } = await load("config/index.ts");
const { encryptPayload } = await load("credentials/crypto.ts");
const { insertGuild } = await load("db/guilds.ts");
const { setOrgDefaultModel, upsertOrgModelProvider } = await load("db/orgs.ts");
const { getStudioSession } = await load("db/studio.ts");
const { newId } = await load("lib/ids.ts");
const { NotesStore } = await load("notes/store.ts");
const { SEED_ORG_ID } = await load("organisations/index.ts");
const { agentSchedules } = await load("schedules/service.ts");
const { agentScripts } = await load("scripts/catalog.ts");
const { connect } = await load("seed/connect.ts");
const { studioEditAccess } = await load("studio/access-tools.ts");
const { StudioService } = await load("studio/index.ts");

const database = await connect(DATABASE_URL);
const db = database.pool;
const now = new Date();

// A made-up key under a made-up master key: nothing here reads it.
const [ciphertext, nonce] = encryptPayload({ api_key: "fake-key-never-sent" }, Buffer.alloc(32));
const provider = {
  provider: MODEL.split("/")[0],
  ciphertext,
  nonce,
  keyHint: "sent",
  models: [MODEL],
};
await upsertOrgModelProvider(db, { providerId: newId("mp"), orgId: SEED_ORG_ID, ...provider }, now);
await setOrgDefaultModel(db, SEED_ORG_ID, MODEL, now);
const owner = await loadBundleOwner(db, SEED_ORG_ID);

const artifacts = artifactStore(db, defaultTemplatesRoot());
const notes = new NotesStore("", defaultTemplatesRoot());
const place = { orgId: SEED_ORG_ID, guildId: newId("guild"), agentId: newId("a") };
await insertGuild(db, { ...place, name: "preview", creatorUserId: owner.operator.id }, now);
await addAgent(
  { db, artifacts, notes },
  {
    agent: { ...place, name: "preview", config: validateAgentConfig({ model: MODEL }) },
    task: "",
    placement: {},
  },
  await loadOperatorActor(db, owner.operator, place),
  now,
);

const schedules = agentSchedules(db);
const notesSystemPath = notes.systemPath();
const studio = new StudioService({
  db,
  artifacts,
  schedules,
  notesSystemPath,
  scripts: agentScripts(db),
});
for (const bundle of UPGRADE_BUNDLES) {
  await writeBundleState(db, owner, bundle);
}
const proposals: Record<string, object> = {};
for (const bundle of UPGRADE_BUNDLES) {
  const args = {
    agent_id: bundle.targetName,
    native_tools: { [STORED_TOOL]: "on" },
    reason: "Lets it delete the routines it no longer needs.",
  };
  const widget = await studioEditAccess.handler(
    studio.deps,
    {
      session: await getStudioSession(db, bundle.sessionId),
      user: owner.operator,
      orgId: SEED_ORG_ID,
      sourceGuildId: bundle.guildId,
      hidden: NO_HIDDEN_GUILDS,
      generation: 1,
    },
    args,
  );
  if (widget.edit?.changes?.[0]?.id !== STORED_TOOL) {
    throw new Error(
      `${RECORDED_COMMIT} did not propose ${STORED_TOOL} for ${bundle.tester}: ${JSON.stringify(widget)}`,
    );
  }
  proposals[bundle.tester] = { args, widget };
}
writeFileSync(
  new URL("proposals.json", import.meta.url),
  `${JSON.stringify(proposals, null, 2)}\n`,
);
await database.close();
console.log(`recorded ${Object.keys(proposals).join(", ")}`);
