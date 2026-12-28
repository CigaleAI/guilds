/** The message a run or a coach conversation keeps, and the metadata stored beside it. */
import { Type, type Static } from "typebox";
import type { JsonObject } from "../../lib/json.js";
import type { Harness, RunTaskSource } from "./agents.js";

/** A tool call as the model makes it, in the Chat Completions shape. */
export type ToolCall = {
  id: string;
  type: string;
  function: { name: string; arguments: string };
};

export type SystemMessage = { role: "system"; content: string };

export type UserMessage = { role: "user"; content: string };

export type AssistantMessage = { role: "assistant"; content: string; tool_calls?: ToolCall[] };

export type ToolMessage = { role: "tool"; tool_call_id: string; content: string };

/** A stored message, as the model reads it. */
export type MessagePayload = SystemMessage | UserMessage | AssistantMessage | ToolMessage;

export type AttachmentKind = "image" | "file";

/** A file an operator attached to a message. */
export type AttachmentRef = {
  id: string;
  filename: string;
  mime: string;
  kind: AttachmentKind;
};

/**
 * The tokens a model call, or a harness's turn, spent: its input, its output, and the parts of the
 * input read from and written to the cache, each a subset of `input_tokens`; cache writes only
 * where the source reports them.
 */
export type TokenUsage = {
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens?: number;
};

/**
 * Where a call's cost comes from: the provider's report, the catalog's prices, no price known, or
 * the operator's subscription, which charges no price per token.
 */
export type CostSource = "provider" | "catalog" | "unavailable" | "subscription";

/**
 * The fields of a reasoning block that a stream reads: the block a piece extends, and the text, the
 * summary and the encrypted data each piece appends to.
 */
export const ReasoningDetailFields = Type.Object({
  index: Type.Optional(Type.Number()),
  text: Type.Optional(Type.String()),
  summary: Type.Optional(Type.String()),
  data: Type.Optional(Type.String()),
});

/** A provider's reasoning block as it streams it: the fields it reads, beside the provider's own. */
export type ReasoningDetail = JsonObject & Static<typeof ReasoningDetailFields>;

/** What a model call records on the assistant message it returns. */
export type CompletionMetadata = {
  usage: TokenUsage;
  latency_ms: number;
  finish_reason: string;
  model: string;
  response_id: string | null;
  provider_request_id: string | null;
  cost_usd: number;
  cost_source: CostSource;
  /** The catalog's pricing version, when the catalog priced the call. */
  pricing_version?: string;
  reasoning?: string;
  reasoning_details?: ReasoningDetail[];
};

/** What a tool call records on its result: the call, how its output was kept, and what the tool reported. */
export type ToolResultMetadata = {
  tool_name: string;
  tool_call_id: string;
  duration_ms: number;
  output_filter: string;
  truncated: boolean;
  original_bytes: number;
  stored_bytes: number;
  error: string | null;
  /** The tool calls the run has left after this one. */
  remaining_tool_calls?: number;
} & ReportedToolMetadata;

/**
 * What one `browse` call spent: the browsing service's own tokens and cost (`jev_*`), the
 * model it drove the page with (`llm_*`), and their sum.
 */
export type BrowserUsageMetadata = {
  model: string;
  jev_input_tokens: number;
  jev_output_tokens: number;
  jev_cost_usd: number;
  llm_input_tokens: number;
  llm_output_tokens: number;
  llm_cost_usd: number;
  cost_usd: number;
};

/**
 * What one image or one video spent on its model: the tokens and the cost the provider reported
 * for it, a count or a cost it left out being zero.
 */
export type MediaUsageMetadata = {
  model: string;
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
  cost_source: CostSource;
};

/** The fields a native tool reports about its call, kept on the call's result. */
export type ReportedToolMetadata = {
  /** The exit code of the command a script or browser tool ran. */
  exit_code?: number | null;
  /** How a `browse` call ended. */
  status?: string;
  /** The blocking issue a `report_issue` call filed; the generation ends after the call. */
  blocking_issue_id?: string;
  /** The page a `browse` call ended on; null when it never loaded one. */
  final_url?: string | null;
  /** The browser actions a `browse` call took. */
  steps?: number;
  /** What a `browse` call spent, counted in the usage counters apart from model calls. */
  browser_usage?: BrowserUsageMetadata;
  /** What an `image_generate` call spent, counted in the usage counters as one model call. */
  image_usage?: MediaUsageMetadata;
};

/** Where a run's system or user message came from. */
export type RunMessageSource = "system" | "ui" | "schedule" | "group_chat" | "wake" | "video";

/** What a run's system or user message records about where it came from. */
export type RunInputMetadata = {
  source: RunMessageSource;
  /** The run's task source, copied from the run's metadata. */
  task_source?: RunTaskSource;
  attachments?: AttachmentRef[];
  schedule_id?: string;
  instruction_hash?: string;
  /** The wake-up a `wake` message fires. */
  wake_id?: string;
  /** Whether the wake-up or the video reopened the run, which then completes again when its generation ends. */
  reopened_run?: boolean;
  /** The video job a `video` message delivers. */
  video_id?: string;
  /** What the video of a `video` message spent, counted in the usage counters as one model call. */
  video_usage?: MediaUsageMetadata;
  group_message_id?: number;
  group_seq?: number;
  reply_to_seq?: number;
  author_type?: string;
  author_name?: string;
  tagged?: string[];
  you_were_tagged?: boolean;
  recipients?: string[];
};

/**
 * How much of a harness turn's tokens its reply records: `complete`, those the CLI reported for the
 * whole turn at its end; `partial`, those of the model calls it reported before the turn ended
 * without that report; `none`, when it reported neither.
 */
export type HarnessUsageExtent = "complete" | "partial" | "none";

/**
 * What a message a harness's CLI wrote records: the harness, and on the turn's reply how much of
 * the turn's tokens it records. A subscription agent's run keeps its harness's messages, and the
 * calls of the harness's own tools with their results, under it.
 */
export type HarnessMessageMetadata = { from_harness: Harness; usage_extent?: HarnessUsageExtent };

/**
 * The metadata of a run's message. Which fields it carries depends on the message: an
 * assistant message has the completion's, a tool result the call's, a system or user message
 * its source, and a message of a harness's the harness. `generation` numbers every message but
 * the system prompt.
 */
export type MessageMetadata = { generation?: number } & Partial<RunInputMetadata> &
  Partial<CompletionMetadata> &
  Partial<ToolResultMetadata> &
  Partial<HarnessMessageMetadata>;

export type StudioFocusKind = "run" | "memory_version" | "routine" | "file" | "issue" | "tool";

/** The piece of evidence a Studio focus pin names, and its agent; null for a pin on no agent. */
export type StudioFocus = {
  kind: StudioFocusKind;
  agent_id: string | null;
  agent_name: string | null;
  label: string;
  run_id: string | null;
  seq: number | null;
  call_id: string | null;
  tool_name: string | null;
  revision_id: string | null;
  version_index: number | null;
  schedule_id: string | null;
  display_path: string | null;
  change_id: string | null;
  issue_id: string | null;
};

/** Where a coach conversation's system or user message came from. */
export type ConversationMessageSource = "studio_system" | "builder_system" | "studio_focus" | "continuation" | "ui";

/** What a coach conversation's generation records on the assistant message it commits. */
export type ConversationStepMetadata = CompletionMetadata & {
  generation: number;
  projection_policy_version: number;
  projected_input_hash: string;
  stubbed_message_seqs: number[];
};

/**
 * Where a Notion read access card stands once it no longer waits: the operator's answer, a grant they
 * took back, or `expired`, which a reader is shown and no message stores.
 */
export type NotionAccessMetadata = {
  version: 2;
  status: "granted" | "declined" | "withdrawn" | "expired";
  decided_by_user_id: string | null;
  decided_at: string | null;
};

/** How the operator answered a Studio edit request or login request, kept on the tool result that made it. */
export type ConversationResolutionMetadata = {
  edit_status: "applied" | "declined";
  edit_resolved_at: string;
  edit_version: number | null;
  access_status: "granted" | "declined";
  access_resolved_at: string;
  resolved_by_user_id: string | null;
  notion_access: NotionAccessMetadata;
};

/**
 * The metadata of a Studio or Builder message. A system message records its prompt's hash, a
 * user message its source, an assistant message the completion, a tool result the tool and how
 * the call ended, and a Studio edit or login request how the operator answered it.
 */
export type ConversationMessageMetadata = { generation?: number } & Partial<ConversationStepMetadata> & {
    source?: ConversationMessageSource;
    system_prompt_hash?: string;
    /** Set when the session's system prompt was recomposed in place. */
    refreshed?: boolean;
    focus?: StudioFocus;
    tool_name?: string;
    tool_error?: boolean;
    interrupted?: boolean;
    detail?: string;
  } & Partial<ConversationResolutionMetadata>;
