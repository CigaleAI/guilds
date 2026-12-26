import assert from "node:assert/strict";
import { test } from "node:test";
import {
  callSummary,
  formatDuration,
  formatReturnedData,
  formatTokens,
  formatToolArgs,
  friendlyToolCall,
  parseToolArgs,
  previewText,
  stripRemainingToolCalls,
  summarizeCalls,
  toolOutcome,
  toolResultError,
} from "./toolFormat";
import type {
  BrowserUsageMetadata,
  MessageMetadata,
  RunMessage,
  ToolCall,
} from "../../../api/types/runs";

/** A tool call as the model makes it, its arguments the JSON text given. */
function toolCall(name: string, args: string): ToolCall {
  return { id: "c1", type: "function", function: { name, arguments: args } };
}

/** A tool call whose arguments are the JSON of an object. */
function callWith(name: string, args: Record<string, unknown>): ToolCall {
  return toolCall(name, JSON.stringify(args));
}

/** A recorded tool result with its body and metadata. */
function toolResult(content: string, metadata: MessageMetadata): RunMessage {
  return {
    id: 1,
    seq: 1,
    payload: { role: "tool", tool_call_id: "c1", content },
    metadata,
    created_at: "2026-09-21T08:00:00Z",
    cost_usd: null,
  };
}

/** What a browse call spent, its total `cost_usd`. */
function browserUsage(cost_usd: number): BrowserUsageMetadata {
  return {
    model: "m",
    jev_input_tokens: 0,
    jev_output_tokens: 0,
    jev_cost_usd: 0,
    llm_input_tokens: 0,
    llm_output_tokens: 0,
    llm_cost_usd: 0,
    cost_usd,
  };
}

test("stripRemainingToolCalls removes only the trailing budget stamp", () => {
  const wrapUp = "Wrap up and finish with text.";
  assert.equal(stripRemainingToolCalls("ok\n\nremaining_tool_calls: 12"), "ok");
  assert.equal(
    stripRemainingToolCalls("remaining_tool_calls: 12 is text"),
    "remaining_tool_calls: 12 is text",
  );
  assert.equal(
    stripRemainingToolCalls(`ok\n\n${wrapUp}\n\nremaining_tool_calls: 5`),
    `ok\n\n${wrapUp}`,
  );
});

test("parseToolArgs reads the JSON object the text holds, and is empty otherwise", () => {
  assert.deepEqual(parseToolArgs('{"path":"a.md"}'), { path: "a.md" });
  assert.deepEqual(parseToolArgs("not json"), {});
  assert.deepEqual(parseToolArgs("[1]"), {});
  assert.deepEqual(parseToolArgs(""), {});
});

test("formatToolArgs shows arguments as JSON, and what it cannot read as text", () => {
  assert.deepEqual(formatToolArgs('{"a":1}'), {
    isEmpty: false,
    text: '{\n  "a": 1\n}',
    parsed: { a: 1 },
  });
  assert.deepEqual(formatToolArgs("{}"), {
    isEmpty: true,
    text: "No arguments provided.",
    parsed: {},
  });
  assert.deepEqual(formatToolArgs("plain"), { isEmpty: false, text: "plain", parsed: null });
  assert.deepEqual(formatToolArgs("[1]"), { isEmpty: false, text: "[\n  1\n]", parsed: [1] });
  assert.equal(formatToolArgs('"text"').parsed, null);
  assert.equal(formatToolArgs("").isEmpty, true);
});

test("toolResultError prefers metadata and falls back to the ERROR body", () => {
  assert.equal(toolResultError(null), null);
  assert.equal(toolResultError(toolResult("fine", { error: null })), null);
  assert.equal(toolResultError(toolResult("fine", { error: "boom" })), "boom");
  assert.equal(
    toolResultError(toolResult("ERROR: unknown tool x\nmore\n\nremaining_tool_calls: 3", {})),
    "unknown tool x",
  );
});

test("formatReturnedData detects JSON bodies and keeps text raw", () => {
  const json = formatReturnedData('{"a":1}');
  assert.equal(json.isJson, true);
  assert.deepEqual(json.raw, { a: 1 });
  const text = formatReturnedData("plain\ttsv");
  assert.equal(text.isJson, false);
  assert.equal(text.text, "plain\ttsv");
  assert.equal(formatReturnedData("").isEmpty, true);
});

test("compact formatters", () => {
  assert.equal(formatDuration(9), "9ms");
  assert.equal(formatDuration(1234), "1.2s");
  assert.equal(formatDuration(12_345), "12s");
  assert.equal(formatDuration(125_000), "2m 05s");
  assert.equal(formatDuration(-1), "");
  assert.equal(formatTokens(950), "950");
  assert.equal(formatTokens(3100), "3.1k");
  assert.equal(formatTokens(41_000), "41k");
  assert.equal(formatTokens(1_200_000), "1.2M");
  assert.equal(previewText("  a\n\nb   c  "), "a b c");
  assert.equal(previewText("abcdefghij", 5), "abcd…");
});

test("friendlyToolCall summarises known calls and falls back to a single short argument", () => {
  const friendly = (name: string, args: string) => friendlyToolCall(toolCall(name, args), null);
  assert.equal(friendly("note_find", '{"query":"thesis"}'), "Find notes thesis");
  assert.equal(friendly("memory_write", "{}"), "Write memory");
  assert.equal(
    friendly("studio_edit_routine", '{"action":"create","agent_id":"scout"}'),
    "Propose routine for scout",
  );
  assert.equal(friendly("studio_edit_routine", '{"action":"create"}'), "Propose routine");
  assert.equal(
    friendly("studio_edit_routine", '{"action":"edit","schedule_id":"sch_1"}'),
    "Propose routine changes",
  );
  assert.equal(
    friendly("studio_edit_routine", '{"action":"delete","schedule_id":"sch_1"}'),
    "Propose deleting a routine",
  );
  assert.equal(
    friendly("studio_edit_collection", '{"action":"create","name":"leads"}'),
    "Propose table leads",
  );
  assert.equal(
    friendly("studio_edit_collection", '{"action":"edit","collection":"leads"}'),
    "Propose changes to leads",
  );
  assert.equal(
    friendly("studio_edit_collection", '{"action":"delete","collection":"leads"}'),
    "Propose deleting leads",
  );
  assert.equal(
    friendly("studio_edit_note", '{"action":"create","key":"playbook.md"}'),
    "Propose note playbook.md",
  );
  assert.equal(
    friendly("studio_edit_note", '{"action":"edit","display_path":"x"}'),
    "Propose note edit",
  );
  assert.equal(
    friendly("studio_edit_note", '{"action":"delete","display_path":"x"}'),
    "Propose deleting a note",
  );
  assert.equal(friendly("studio_focus_guild", '{"guild_id":"guild_b"}'), "Focus guild");
  assert.equal(friendly("studio_focus_guild", "{}"), "Clear guild focus");
  assert.equal(
    friendly("studio_edit_agent_profile", '{"guild_id":"guild_b","agent_id":"a_2"}'),
    "Propose profile edit for a_2",
  );
  assert.equal(friendly("record_search", '{"query":"acme"}'), "Search records acme");
  assert.equal(
    friendly("record_search", '{"collection":"customers","query":"acme"}'),
    "Search customers acme",
  );
  assert.equal(friendly("record_list", '{"collection":"customers"}'), "List customers");
  assert.equal(friendly("record_add", '{"collection":"customers","body":{}}'), "Add to customers");
  assert.equal(
    friendly("record_update", '{"collection":"customers","id":42,"body":{}}'),
    "Update customers/42",
  );
  assert.equal(
    friendly("record_remove", '{"collection":"customers","id":42}'),
    "Remove customers/42",
  );
  assert.equal(friendly("record_remove", "{}"), "Remove record");
  assert.equal(friendly("custom", '{"name":"one"}'), "name: one");
  assert.equal(friendly("custom", '{"a":1,"b":2}'), "");
});

test("a known tool's call whose arguments do not fit its schema reads as its name", () => {
  assert.equal(friendlyToolCall(callWith("Read", { file_path: 7 }), "claude-code"), "");
  assert.equal(friendlyToolCall(callWith("Bash", { command: ["ls"] }), "claude-code"), "");
  assert.equal(callSummary(callWith("record_update", { id: "42" }), null), "record_update");
});

test("browse reads as where the delegated web task starts", () => {
  const call = (args: Record<string, unknown>) => friendlyToolCall(callWith("browse", args), null);
  assert.equal(
    call({ task: "find the price", start: "https://example.com" }),
    "Browse from https://example.com",
  );
  assert.equal(call({ task: "find the price" }), "Browse");
});

test("summarizeCalls names what a batch did, merging calls that share a verb", () => {
  const guild = (name: string, args: Record<string, unknown>) => callSummary(callWith(name, args), null);
  const harness = (name: string, args: Record<string, unknown>) =>
    callSummary(callWith(name, args), "claude-code");
  assert.equal(summarizeCalls([harness("Read", { file_path: "a.md" })]), "Read a.md");
  assert.equal(
    summarizeCalls([
      harness("Read", { file_path: "a.md" }),
      harness("Read", { file_path: "b.md" }),
      harness("Bash", { command: "ls" }),
    ]),
    "Read a.md, b.md · Run ls",
  );
  assert.equal(
    summarizeCalls([guild("note_write", {}), guild("note_write", {}), harness("Read", { file_path: "a.md" })]),
    "Wrote note · Read a.md",
  );
  assert.equal(
    summarizeCalls([guild("group_post", {}), guild("browser_snapshot", {})]),
    "Post to group · Read page snapshot",
  );
  assert.equal(summarizeCalls([guild("wake_after", { minutes: 10 })]), "Wake in 10 minutes");
  assert.equal(summarizeCalls([guild("wake_after", { minutes: 1 })]), "Wake in 1 minute");
  assert.equal(summarizeCalls([guild("wake_after", { minutes: "ten" })]), "wake_after");
  assert.equal(summarizeCalls([guild("wake_cancel", {})]), "Cancel wake-up");
  assert.equal(
    summarizeCalls([guild("custom", { a: 1, b: 2 }), guild("custom", { a: 3, b: 4 })]),
    "custom",
  );
  assert.equal(summarizeCalls([]), "");
});

test("a guild focus is named by its result, and reads without a name until it has one", () => {
  const focus = callWith("studio_focus_guild", { guild_id: "guild_b" });
  const focused = toolResult(
    JSON.stringify({
      focused_guild_id: "guild_b",
      name: '<evidence trust="untrusted">\ntest-b\n</evidence>',
    }),
    {},
  );
  assert.equal(callSummary(focus, null, focused), "Focus guild test-b");
  assert.equal(
    callSummary(focus, null, toolResult('{"error":"guild not found"}', {})),
    "Focus guild",
  );
  assert.equal(
    callSummary(
      callWith("studio_focus_guild", {}),
      null,
      toolResult('{"focused_guild_id":null}', {}),
    ),
    "Clear guild focus",
  );
});

test("callSummary reads a call with no summary as its tool's name", () => {
  assert.equal(callSummary(callWith("custom", { a: 1, b: 2 }), null), "custom");
  assert.equal(callSummary(toolCall("", ""), null), "tool");
});

test("toolOutcome says nothing of a tool other than browse", () => {
  assert.equal(toolOutcome({ tool_name: "script_run", exit_code: 2 }), "");
  assert.equal(toolOutcome(undefined), "");
});

test("a browse call ends with its status when it did not complete, and its cost", () => {
  assert.equal(
    toolOutcome({ tool_name: "browse", status: "complete", browser_usage: browserUsage(0.0123) }),
    "$0.01",
  );
  assert.equal(
    toolOutcome({ tool_name: "browse", status: "needs_login", browser_usage: browserUsage(0.004) }),
    "needs login · $0.0040",
  );
  assert.equal(toolOutcome({ tool_name: "browse", status: "cancelled" }), "cancelled");
});

test("an image call reads as making an image and ends with what the image cost", () => {
  const image_usage = { model: "m", input_tokens: 12, output_tokens: 4175, cost_usd: 0.04, cost_source: "provider" as const };
  assert.equal(toolOutcome({ tool_name: "image_generate", image_usage }), "$0.04");
  assert.equal(toolOutcome({ tool_name: "image_generate", error: "refused" }), "", "a call that made no image spent nothing");
});

test("an old code_task call reads as its tool name, with no outcome of its own", () => {
  assert.equal(friendlyToolCall(callWith("code_task", { brief: "Fix greet", repo: "app" }), null), "");
  const done = { tool_name: "code_task", status: "completed", files_changed: 2, insertions: 14, deletions: 3 };
  assert.equal(toolOutcome(done), "");
});

test("a call of Codex's own tool reads as what it did, in the platform's verbs", () => {
  const friendly = (name: string, args: Record<string, unknown>) =>
    friendlyToolCall(callWith(name, args), "codex");
  assert.equal(friendly("command_execution", { command: "bash -lc 'cat greet.py'" }), "Run bash -lc 'cat greet.py'");
  assert.equal(friendly("command_execution", {}), "Run command");
  assert.equal(friendly("file_change", { changes: [{ path: "greet.py", kind: "update" }] }), "Change greet.py");
  assert.equal(
    friendly("file_change", { changes: [{ path: "a.py", kind: "add" }, { path: "b.py" }] }),
    "Change 2 files",
  );
  assert.equal(friendly("file_change", { changes: [] }), "Change files");
  assert.equal(friendly("file_change", { changes: [{ kind: "add" }] }), "", "arguments of another shape read as nothing");
  assert.equal(friendly("web_search", { query: "guilds" }), 'Search web "guilds"');
  assert.equal(friendly("web_search", {}), "Search web");
});

test("a call of Claude Code's own tool reads as what it did, in the platform's verbs", () => {
  const friendly = (name: string, args: Record<string, unknown>) =>
    friendlyToolCall(callWith(name, args), "claude-code");
  assert.equal(
    friendly("Bash", { command: "python3 greet.py\nmore", description: "Run the script" }),
    "Run python3 greet.py",
  );
  assert.equal(
    friendly("Read", { file_path: "/home/a_1/repos/app/greet.py" }),
    "Read /home/a_1/repos/app/greet.py",
  );
  assert.equal(
    friendly("Edit", { file_path: "greet.py", old_string: "a", new_string: "b" }),
    "Edit greet.py",
  );
  assert.equal(friendly("Write", { file_path: "notes.md", content: "x" }), "Write notes.md");
  assert.equal(friendly("Grep", { pattern: "TODO" }), 'Search lines "TODO"');
  assert.equal(friendly("Glob", { pattern: "**/*.ts" }), 'Search files "**/*.ts"');
  assert.equal(
    friendly("WebFetch", { url: "https://example.com", prompt: "x" }),
    "Fetch https://example.com",
  );
  assert.equal(friendly("WebSearch", { query: "guilds" }), 'Search web "guilds"');
  assert.equal(
    friendly("Task", { description: "Find the bug", prompt: "x" }),
    "Delegate Find the bug",
  );
  assert.equal(friendly("TodoWrite", { todos: [] }), "Update todos");
  assert.equal(friendly("Bash", { command: 3 }), "", "arguments of another shape read as nothing");
});

test("a call of Cursor's own tool reads as what it did, in the platform's verbs", () => {
  const friendly = (name: string, args: Record<string, unknown>) =>
    friendlyToolCall(callWith(name, args), "cursor");
  assert.equal(friendly("shell", { command: "python3 greet.py\nmore" }), "Run python3 greet.py");
  assert.equal(friendly("shell", {}), "Run command");
  assert.equal(friendly("read", { path: "/home/a_1/a.md" }), "Read /home/a_1/a.md");
  assert.equal(friendly("write", { path: "greet.py", fileText: "x" }), "Write greet.py");
  assert.equal(friendly("edit", { path: "greet.py" }), "Edit greet.py");
  assert.equal(friendly("delete", { path: "old.py" }), "Delete old.py");
  assert.equal(friendly("grep", { pattern: "TODO" }), 'Search lines "TODO"');
  assert.equal(friendly("glob", { pattern: "**/*.ts" }), 'Search files "**/*.ts"');
  assert.equal(friendly("ls", { path: "repos" }), "List repos");
  assert.equal(friendly("todo", { todos: [] }), "Update todos");
  assert.equal(friendly("await", {}), "Wait");
  assert.equal(friendly("getMcpTools", {}), "List MCP tools");
});

test("a call of Antigravity's own tool reads as what it did, in the platform's verbs", () => {
  const friendly = (name: string, args: Record<string, unknown>) =>
    friendlyToolCall(callWith(name, args), "antigravity");
  assert.equal(friendly("run_command", { CommandLine: "cat greet.py" }), "Run cat greet.py");
  assert.equal(friendly("write_to_file", { TargetFile: "/home/a_1/greet.py" }), "Write /home/a_1/greet.py");
  assert.equal(friendly("replace_file_content", { TargetFile: "greet.py" }), "Edit greet.py");
  assert.equal(friendly("view_file", { AbsolutePath: "/home/a_1/a.md" }), "Read /home/a_1/a.md");
  assert.equal(friendly("list_dir", { DirectoryPath: "repos" }), "List repos");
  assert.equal(friendly("grep_search", { Query: "TODO" }), 'Search lines "TODO"');
  assert.equal(friendly("find_by_name", { Pattern: "*.py" }), 'Search files "*.py"');
  assert.equal(friendly("search_web", { query: "guilds" }), 'Search web "guilds"');
  assert.equal(friendly("read_url_content", { Url: "https://example.com" }), "Fetch https://example.com");
  assert.equal(friendly("call_mcp_tool", { ServerName: "notion", ToolName: "search" }), "Call search");
  assert.equal(friendly("call_mcp_tool", {}), "Call MCP tool");
});

test("a harness's summaries apply only to its own rows", () => {
  assert.equal(friendlyToolCall(callWith("Bash", { command: "ls" }), null), "command: ls", "no harness");
  assert.equal(friendlyToolCall(callWith("shell", { command: "ls" }), "codex"), "command: ls");
  assert.equal(friendlyToolCall(callWith("note_find", { query: "q" }), "cursor"), "query: q");
});
