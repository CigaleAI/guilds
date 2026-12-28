// The guild, the agents and the Studio session each tester of the routines rename gets in a preview
// (docs/contributing/preview-routines-upgrade.md). The recorded proposals in proposals.json name
// these ids and names, so a change here needs them captured again (capture.mts).

/**
 * One tester's own guild, the agent the open request is about, a peer that keeps the tool listed,
 * and the Studio session that holds the request.
 *
 * @typedef {{ tester: string, guildId: string, guildName: string, targetId: string, targetName: string,
 *   peerId: string, peerName: string, sessionId: string }} UpgradeBundle
 */

/** The catalog id a binding of the routine deletion tool is stored under, and the name builds before the rename offer it by. */
export const STORED_TOOL = "schedule_delete";

/** @type {readonly UpgradeBundle[]} */
export const UPGRADE_BUNDLES = [
  {
    tester: "dev",
    guildId: "guild_0000000000000TESTVPGRADE01",
    guildName: "test-upgrade-dev",
    targetId: "a_0000000000000TESTVPGRADE01",
    targetName: "test-upgrade-dev",
    peerId: "a_000000000TESTVPGRADE01PEER",
    peerName: "test-upgrade-dev-peer",
    sessionId: "stu_0000000000000TESTVPGRADE01",
  },
  {
    tester: "lead",
    guildId: "guild_0000000000000TESTVPGRADE02",
    guildName: "test-upgrade-lead",
    targetId: "a_0000000000000TESTVPGRADE02",
    targetName: "test-upgrade-lead",
    peerId: "a_000000000TESTVPGRADE02PEER",
    peerName: "test-upgrade-lead-peer",
    sessionId: "stu_0000000000000TESTVPGRADE02",
  },
  {
    tester: "emmanuel",
    guildId: "guild_0000000000000TESTVPGRADE03",
    guildName: "test-upgrade-emmanuel",
    targetId: "a_0000000000000TESTVPGRADE03",
    targetName: "test-upgrade-emmanuel",
    peerId: "a_000000000TESTVPGRADE03PEER",
    peerName: "test-upgrade-emmanuel-peer",
    sessionId: "stu_0000000000000TESTVPGRADE03",
  },
];
