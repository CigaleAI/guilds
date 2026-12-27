// What the stale connector's server, its seed and their tests agree on: where the server is, and
// each tester's bundle with the tools its logins list (docs/contributing/preview-stale-mcp.md).

export const STALE_MCP_PORT = 8083;

/** The endpoint on the fixture's own Compose network; `.invalid` resolves nowhere else. */
export const STALE_MCP_URL = `http://test-stale.invalid:${STALE_MCP_PORT}/mcp`;

/** A tool as `tools/list` answers it. */
function tool(name, description, annotations) {
  return { name, description, inputSchema: { type: "object", properties: {} }, annotations };
}

const KEPT = tool("test_kept", "Was offered before, and still is.", { readOnlyHint: true });
const REMOVED = tool("test_removed", "Was offered before, and is no more.", { readOnlyHint: true });
/** Destructive, so it starts Off. */
const NEW = tool("test_new", "Is offered since the last listing.", { destructiveHint: true });

/** The tools stored for a bundle's login before its first refresh. */
export const STORED_TOOLS = [KEPT, REMOVED];

/** The tools the server lists for a bundle's login. */
export const CURRENT_TOOLS = [KEPT, NEW];

/** The tool the seed turns on for each bundle's agent. */
export const SELECTED_TOOL = KEPT.name;

function staleBundle(tester) {
  return {
    tester,
    userId: `user_teststale${tester}`,
    userName: `test-stale-user-${tester}`,
    guildId: `guild_teststale${tester}`,
    guildName: `test-stale-${tester}`,
    agentId: `a_teststale${tester}`,
    agentName: `test-stale-agent-${tester}`,
    /** The agent that owns the private login. */
    peerId: `a_teststalepeer${tester}`,
    peerName: `test-stale-peer-${tester}`,
    connectorSlug: `test_stale_${tester}`,
    privateTools: ["notes", "files"].map((name) =>
      tool(`test_private_${tester}_${name}`, "Is offered to the private login alone.", {
        readOnlyHint: true,
      }),
    ),
  };
}

/** One bundle for each tester. */
export const STALE_BUNDLES = ["dev", "lead", "emmanuel"].map(staleBundle);

/** The token of a bundle's own login, made from the preview's secret. */
export function bundleToken(secret, bundle) {
  return `${secret}.${bundle.tester}`;
}

/** The token of a bundle's private login, made from the preview's secret. */
export function privateToken(secret, bundle) {
  return `${secret}.${bundle.tester}.private`;
}
