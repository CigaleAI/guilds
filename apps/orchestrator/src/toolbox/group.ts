import { Type } from "typebox";
import { nativeTool } from "./types.js";
import { ToolUnavailableError } from "./errors.js";

/** The rule for asking an operator, as the tool's description and the agent's guidelines both state it. */
export const REQUEST_RULE =
  "When work needs an operator's answer, use `group_post` with `request_answer_from`. Put the " +
  "question, the facts needed to answer and what depends on it in one message. Wait for the " +
  "answer before continuing the dependent work. Continue any independent work you can do. A " +
  "chat reply can clarify the question. Only a message marked as its answer settles it.";

const DESCRIPTION =
  "Post a public message to this agent's guild chat. The chat is only for " +
  "coordination: handing a task to another agent, asking another agent for help " +
  "or a question, and talking with an operator. Work products stay in their " +
  "canonical artifact; do not post them or unsolicited status. Format cleanly " +
  "using Markdown with line breaks, paragraphs, and bullet points where " +
  "appropriate. Tag @agent-name to ask that agent to reply. Untagged posts do not ask " +
  `anyone to reply. ${REQUEST_RULE} ` +
  "request_answer_from is the name of one operator of this guild, from State " +
  "`group.operators`. The post then becomes an open request to that operator: the message is " +
  "the question, names in its text notify and wake nobody, and it is public to everyone who " +
  "can read the guild chat, whatever kind of run asks. The result gives the request id. " +
  "objective_id is the id of an objective of this guild the post is about: the post is linked " +
  "to it, and each agent the post wakes starts with that objective in its prompt. A question " +
  "asked with it keeps the objective, and so does its answer. " +
  "content must contain non-whitespace text.";

export const groupPost = nativeTool({
  name: "group_post",
  description: DESCRIPTION,
  parameters: Type.Object({
    content: Type.String(),
    request_answer_from: Type.Optional(
      Type.String({ description: "the name of the one operator whose answer the work needs; omit for an ordinary post" }),
    ),
    objective_id: Type.Optional(
      Type.String({ description: "the id of the objective of this guild the post is about; omit when it is about none" }),
    ),
  }),
  async handler(services, run, _hooks, { id, arguments: args }) {
    const chat = services.group_chat;
    if (chat === null) {
      throw new ToolUnavailableError("group chat is not available");
    }
    const post = {
      runId: run.run_id,
      agentId: run.agent_id,
      guildId: run.guild_id,
      agentName: run.agent_name,
      content: args.content,
      ...(args.objective_id === undefined ? {} : { objectiveId: args.objective_id }),
    };
    if (args.request_answer_from !== undefined) {
      if (services.requests === null) {
        throw new ToolUnavailableError("operator requests are not available");
      }
      return services.requests.askFromRun({ ...post, recipient: args.request_answer_from, toolCallId: id });
    }
    if (chat.postFromRun) {
      return chat.postFromRun(post);
    }
    throw new ToolUnavailableError("group chat is not available");
  },
});
