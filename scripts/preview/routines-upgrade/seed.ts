// Seeds a running preview for the upgrade walk of the routines rename
// (docs/contributing/preview-routines-upgrade.md): for each tester a guild, two agents and a Studio
// session holding one open access request as the build before the rename recorded it
// (proposals.json). It uses the orchestrator's modules and environment, so it runs beside its
// source: in the preview, copied to the same place under /app.
//
//   node --import tsx seed.ts <org id>
//
// Everything is written in one transaction, which commits only when Studio's own review finds each
// request bound to the live access. A refused seed leaves the database as it was.

import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { writeBinding } from "../../../apps/orchestrator/src/access/bindings.js";
import { addAgent } from "../../../apps/orchestrator/src/agents/service.js";
import { validateAgentConfig } from "../../../apps/orchestrator/src/agents/validation.js";
import { loadOperatorActor } from "../../../apps/orchestrator/src/artifacts/actors.js";
import { artifactStore } from "../../../apps/orchestrator/src/artifacts/store.js";
import { defaultTemplatesRoot } from "../../../apps/orchestrator/src/config/index.js";
import { getAgent } from "../../../apps/orchestrator/src/db/agents.js";
import { createPool } from "../../../apps/orchestrator/src/db/client.js";
import { insertConversationMessage } from "../../../apps/orchestrator/src/db/conversations.js";
import { getGuild, insertGuild } from "../../../apps/orchestrator/src/db/guilds.js";
import { getOrgDefaultModel } from "../../../apps/orchestrator/src/db/orgs.js";
import { type Queryable, withTransaction } from "../../../apps/orchestrator/src/db/pg.js";
import type { MessagePayload } from "../../../apps/orchestrator/src/db/schema/index.js";
import {
  getStudioSession,
  insertStudioSession,
  studioInventory,
} from "../../../apps/orchestrator/src/db/studio.js";
import { getUser, type UserRow } from "../../../apps/orchestrator/src/db/users.js";
import { assertMatches } from "../../../apps/orchestrator/src/lib/decode.js";
import { newId } from "../../../apps/orchestrator/src/lib/ids.js";
import { isJsonObject } from "../../../apps/orchestrator/src/lib/json.js";
import { NotesStore } from "../../../apps/orchestrator/src/notes/store.js";
import { SEED_ORG_HOME_USER_ID } from "../../../apps/orchestrator/src/organisations/index.js";
import { OPEN_POLICY } from "../../../apps/orchestrator/src/policy/index.js";
import { agentSchedules } from "../../../apps/orchestrator/src/schedules/service.js";
import {
  STUDIO_DEFAULT_TEMPERATURE,
  STUDIO_MAX_STEPS,
} from "../../../apps/orchestrator/src/studio/constants.js";
import { EditAccessArguments } from "../../../apps/orchestrator/src/studio/edit-arguments.js";
import { viewEditRequest } from "../../../apps/orchestrator/src/studio/edit-answers.js";
import {
  parseEditWidget,
  type StudioEditWidget,
} from "../../../apps/orchestrator/src/studio/edit-request.js";
import { sourceGuildSnapshot } from "../../../apps/orchestrator/src/studio/session.js";
import {
  composeStudioSystemMessage,
  hydrateStudioMember,
  readStudioSystemTemplate,
} from "../../../apps/orchestrator/src/studio/system.js";
import { studioToolSchemas } from "../../../apps/orchestrator/src/studio/tools.js";
import { STORED_TOOL, UPGRADE_BUNDLES, type UpgradeBundle } from "./fixture.mjs";

/** The organisation the bundles go in, the operator who owns them, and the model their agents run on. */
export type BundleOwner = { orgId: string; operator: UserRow; model: string };

/** One `studio_edit_access` call and the widget it returned, by tester. */
type RecordedProposals = Record<string, { args: EditAccessArguments; widget: StudioEditWidget }>;

/**
 * The model of each bundle's coach, whose provider does not exist, so no turn of the session calls
 * one, whichever providers the organisation connects. Studio answers an applied request with a
 * turn: `ConversationRunner.complete` (conversation/runner.ts) resolves the model's credentials
 * before it refreshes the model catalog or opens the completion, and `requireProvider`
 * (llm/credentials.ts) throws on this id before any key is read. The turn's error is stored on the
 * session, which returns to idle.
 */
const OFFLINE_COACH_MODEL = "preview-offline/none";

/** The tool message of a recorded request: after the session's system message and the coach's call. */
const REQUEST_SEQ = 2;

/** The requests the text of proposals.json records; throws on one Studio would not read. */
function parseRecordedProposals(text: string): RecordedProposals {
  const recorded: unknown = JSON.parse(text);
  if (!isJsonObject(recorded)) {
    throw new Error("proposals.json does not hold an object");
  }
  const proposals: RecordedProposals = {};
  for (const [tester, proposal] of Object.entries(recorded)) {
    const { args, widget: stored } = isJsonObject(proposal) ? proposal : {};
    assertMatches(
      EditAccessArguments,
      args,
      (problem) => new Error(`proposals.json: the arguments of ${tester}: ${problem}`),
    );
    const widget = parseEditWidget(JSON.stringify(stored ?? null));
    if (!widget) {
      throw new Error(`proposals.json: the widget of ${tester} is not an edit request`);
    }
    proposals[tester] = { args, widget };
  }
  return proposals;
}

/** The preview's operator and the organisation's default model, both of which its own seed writes. */
export async function loadBundleOwner(db: Queryable, orgId: string): Promise<BundleOwner> {
  const operator = await getUser(db, SEED_ORG_HOME_USER_ID);
  const model = await getOrgDefaultModel(db, orgId);
  if (!operator || !model) {
    throw new Error(
      `the organisation ${orgId} needs the operator ${SEED_ORG_HOME_USER_ID} and a default model`,
    );
  }
  return { orgId, operator, model };
}

async function assertBundleAbsent(db: Queryable, bundle: UpgradeBundle): Promise<void> {
  const found = [
    await getGuild(db, bundle.guildId),
    await getAgent(db, bundle.targetId),
    await getAgent(db, bundle.peerId),
    await getStudioSession(db, bundle.sessionId),
  ].flatMap((row) => (row ? [row.id] : []));
  if (found.length) {
    throw new Error(`${bundle.guildName} is already seeded: ${found.join(", ")}`);
  }
}

/** Writes the bundle's guild and agents: the tool off for the guild, and on for the peer alone. */
async function writeBundleAgents(
  db: Queryable,
  owner: BundleOwner,
  bundle: UpgradeBundle,
): Promise<void> {
  const { orgId, operator, model } = owner;
  const now = new Date();
  const templates = defaultTemplatesRoot();
  // With an artifact store, an agent gets its Memory there and no notes folder is written.
  const services = {
    db,
    artifacts: artifactStore(db, templates),
    notes: new NotesStore("", templates),
  };
  const guild = {
    guildId: bundle.guildId,
    name: bundle.guildName,
    orgId,
    creatorUserId: operator.id,
  };
  await insertGuild(db, guild, now);
  for (const [agentId, name] of [
    [bundle.targetId, bundle.targetName],
    [bundle.peerId, bundle.peerName],
  ] as const) {
    const agent = {
      agentId,
      guildId: bundle.guildId,
      name,
      config: validateAgentConfig({ model }),
    };
    const actor = await loadOperatorActor(db, operator, {
      orgId,
      guildId: bundle.guildId,
      agentId,
    });
    await addAgent(services, { agent, task: "", placement: {} }, actor, now);
  }
  const actor = await loadOperatorActor(db, operator, {
    orgId,
    guildId: bundle.guildId,
  });
  for (const [scope, scopeId, enabled] of [
    ["guild", bundle.guildId, false],
    ["agent", bundle.peerId, true],
  ] as const) {
    const key = {
      catalogKind: "native_tool",
      catalogId: STORED_TOOL,
      scope,
      scopeId,
    } as const;
    await writeBinding(
      db,
      { bindingId: newId("bind"), ...key, enabled, connectionId: null },
      now,
      actor,
    );
  }
}

/** Writes the bundle's Studio session as Studio opens one, under the bundle's fixed id and with a coach that calls no provider. */
async function writeBundleSession(
  db: Queryable,
  owner: BundleOwner,
  bundle: UpgradeBundle,
): Promise<void> {
  const { orgId, operator } = owner;
  const guild = await getGuild(db, bundle.guildId);
  if (!guild) {
    throw new Error(`the guild ${bundle.guildId} was not stored`);
  }
  const { limits } = await OPEN_POLICY.standing(orgId);
  const config = {
    model: OFFLINE_COACH_MODEL,
    temperature: STUDIO_DEFAULT_TEMPERATURE,
    max_steps: STUDIO_MAX_STEPS,
    ...limits.coach.studio,
  };
  const sourceGuild = sourceGuildSnapshot(guild);
  const members = (await studioInventory(db, guild.id, null)).map(hydrateStudioMember);
  const template = readStudioSystemTemplate({
    guidelinesPath: new NotesStore("", defaultTemplatesRoot()).systemPath(),
  });
  const system = composeStudioSystemMessage(
    template,
    { mode: "optimize", config },
    { sourceGuild, members },
  );
  const now = new Date();
  await insertStudioSession(
    db,
    {
      id: bundle.sessionId,
      org_id: orgId,
      created_by_user_id: operator.id,
      created_by_name: operator.name,
      mode: "optimize",
      source_guild_id: guild.id,
      source_guild_snapshot: sourceGuild,
      config_snapshot: {
        ...config,
        system_prompt_hash: system.hash,
        tool_schemas: studioToolSchemas(),
      },
      status: "active",
    },
    now,
  );
  await insertConversationMessage(
    db,
    "studio",
    {
      session_id: bundle.sessionId,
      seq: 0,
      generation: 0,
      payload: { role: "system", content: system.content },
      metadata: { source: "studio_system", system_prompt_hash: system.hash },
    },
    now,
  );
}

/**
 * Writes everything of a bundle but its request: the state the request is recorded on. Capturing
 * the proposals (capture.mts) and seeding a preview both start from it.
 */
export async function writeBundleState(
  db: Queryable,
  owner: BundleOwner,
  bundle: UpgradeBundle,
): Promise<void> {
  await writeBundleAgents(db, owner, bundle);
  await writeBundleSession(db, owner, bundle);
}

/** Stores a recorded request in the bundle's session as the conversation runner stores a call and its result. */
async function storeBundleRequest(
  db: Queryable,
  bundle: UpgradeBundle,
  { args, widget }: RecordedProposals[string],
): Promise<void> {
  const id = `call_${bundle.tester}`;
  const call = { name: "studio_edit_access", arguments: JSON.stringify(args) };
  const messages: Array<{
    payload: MessagePayload;
    metadata: { generation: number; tool_name?: string };
  }> = [
    {
      payload: {
        role: "assistant",
        content: "",
        tool_calls: [{ id, type: "function", function: call }],
      },
      metadata: { generation: 1 },
    },
    {
      payload: {
        role: "tool",
        tool_call_id: id,
        content: JSON.stringify({ tool_message_seq: REQUEST_SEQ, ...widget }),
      },
      metadata: { generation: 1, tool_name: call.name },
    },
  ];
  for (const [index, message] of messages.entries()) {
    const row = {
      session_id: bundle.sessionId,
      seq: REQUEST_SEQ - 1 + index,
      generation: 1,
      ...message,
    };
    await insertConversationMessage(db, "studio", row, new Date());
  }
}

/** Refuses a bundle whose request Studio would show as stale, naming the live access it found. */
async function assertRequestBound(
  db: Queryable,
  owner: BundleOwner,
  bundle: UpgradeBundle,
): Promise<void> {
  const session = await getStudioSession(db, bundle.sessionId);
  if (!session) {
    throw new Error(`the session ${bundle.sessionId} was not stored`);
  }
  const deps = {
    db,
    artifacts: artifactStore(db, defaultTemplatesRoot()),
    schedules: agentSchedules(db),
  };
  const view = await viewEditRequest(deps, session, owner.operator, REQUEST_SEQ);
  if (view.stale || view.error) {
    throw new Error(
      `the recorded request of ${bundle.guildName} is stale (${view.error ?? "the live access is not the one it binds"}). ` +
        "The organisation's tool settings and connector logins must be those of a new preview; " +
        `after a change to the bundles or the native tools, capture proposals.json again. Live access:\n${String(view.live)}`,
    );
  }
}

/** Seeds every tester's bundle in the organisation `orgId`, or none of them. */
async function seedUpgradeBundles(
  db: Queryable,
  orgId: string,
  proposals: RecordedProposals,
): Promise<void> {
  await withTransaction(db, async (client) => {
    for (const bundle of UPGRADE_BUNDLES) {
      await assertBundleAbsent(client, bundle);
    }
    const owner = await loadBundleOwner(client, orgId);
    for (const bundle of UPGRADE_BUNDLES) {
      const proposal = proposals[bundle.tester];
      if (!proposal) {
        throw new Error(`proposals.json holds no request for ${bundle.tester}`);
      }
      await writeBundleState(client, owner, bundle);
      await storeBundleRequest(client, bundle, proposal);
    }
    for (const bundle of UPGRADE_BUNDLES) {
      await assertRequestBound(client, owner, bundle);
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const orgId = process.argv[2];
  const { DATABASE_URL } = process.env;
  if (!orgId || !DATABASE_URL) {
    throw new Error("seed.ts needs an org id and DATABASE_URL");
  }
  const proposals = parseRecordedProposals(
    readFileSync(new URL("proposals.json", import.meta.url), "utf8"),
  );
  const db = await createPool(DATABASE_URL, (error) => console.error(error.message));
  try {
    await seedUpgradeBundles(db, orgId, proposals);
  } finally {
    await db.end();
  }
  console.log(`seeded ${UPGRADE_BUNDLES.map((bundle) => bundle.guildName).join(", ")}`);
}
