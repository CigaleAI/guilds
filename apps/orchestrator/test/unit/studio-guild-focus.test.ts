import assert from "node:assert/strict";
import { test } from "node:test";
import type { ConversationMessageRow } from "../../src/db/conversations.js";
import { latestGuildFocus } from "../../src/studio/guild-focus.js";

function toolResult(seq: number, toolName: string, content: string): ConversationMessageRow {
  return {
    seq,
    payload: { role: "tool", tool_call_id: `call_${seq}`, content },
    metadata: { tool_name: toolName },
  } as ConversationMessageRow;
}

const focus = (seq: number, guildId: string | null) =>
  toolResult(seq, "studio_focus_guild", JSON.stringify({ focused_guild_id: guildId }));

test("a_session_without_a_focus_result_is_unfocused", () => {
  assert.deepEqual(latestGuildFocus([]), { seq: null, guildId: null });
  assert.deepEqual(latestGuildFocus([focus(2, null)]), { seq: null, guildId: null });
});

test("a_transcript_without_focus_results_or_markers_is_unfocused", () => {
  const messages = [
    { seq: 0, payload: { role: "system", content: "You coach." }, metadata: { source: "studio_system" } },
    { seq: 1, payload: { role: "user", content: "Tidy it." }, metadata: { generation: 1, source: "ui" } },
    { seq: 2, payload: { role: "assistant", content: "" }, metadata: { generation: 1 } },
    toolResult(3, "studio_edit_memory", JSON.stringify({ widget: "studio_edit_request" })),
    toolResult(4, "studio_get_run", "not json"),
    { seq: 5, payload: { role: "tool", tool_call_id: "call_5", content: "{}" }, metadata: {} },
  ] as ConversationMessageRow[];
  assert.deepEqual(latestGuildFocus(messages), { seq: null, guildId: null });
});

test("the_focus_stands_at_the_result_that_last_moved_it", () => {
  assert.deepEqual(latestGuildFocus([focus(2, "guild_b"), focus(4, "guild_b")]), { seq: 2, guildId: "guild_b" });
  assert.deepEqual(latestGuildFocus([focus(2, "guild_b"), focus(4, "guild_c")]), { seq: 4, guildId: "guild_c" });
  assert.deepEqual(latestGuildFocus([focus(2, "guild_b"), focus(4, null)]), { seq: 4, guildId: null });
});

test("a_focus_cleared_for_a_lost_guild_moves_to_the_marked_message_and_stays_cleared", () => {
  const listed = toolResult(4, "studio_list_guilds", "{}");
  const marked = { ...listed, metadata: { ...listed.metadata, guild_focus_cleared: true } };
  assert.deepEqual(latestGuildFocus([focus(2, "guild_b"), marked]), { seq: 4, guildId: null });
  assert.deepEqual(latestGuildFocus([focus(2, "guild_b"), marked, focus(6, "guild_b")]), { seq: 6, guildId: "guild_b" });
});

test("a_focus_lost_right_after_it_was_set_is_cleared_at_its_own_result", () => {
  const set = focus(4, "guild_c");
  const marked = { ...set, metadata: { ...set.metadata, guild_focus_cleared: true } };
  assert.deepEqual(latestGuildFocus([focus(2, "guild_b"), marked]), { seq: 4, guildId: null });
});

test("a_refused_focus_or_another_tools_result_moves_nothing", () => {
  const refused = toolResult(4, "studio_focus_guild", JSON.stringify({ error: "guild not found" }));
  const other = toolResult(6, "studio_get_artifact", JSON.stringify({ focused_guild_id: "guild_c" }));
  assert.deepEqual(latestGuildFocus([focus(2, "guild_b"), refused, other]), { seq: 2, guildId: "guild_b" });
});
