// The one place a Notion write leaves the box: the fixed mapping to Notion's MCP tools, whether a
// login takes the write, and the single call that sends it.

import { isVerifiedNotion } from "../connectors/servers.js";
import type { Queryable } from "../db/pg.js";
import type { JsonObject } from "../lib/json.js";
import type { UsedCredentials } from "../mcp/login-auth.js";
import { OPERATOR_CALLER, type ConnectorLogin, type McpPool } from "../mcp/pool.js";
import { connectionTools, redactionsAfterCall } from "../mcp/service.js";
import type { ToolAnswer } from "../mcp/session.js";
import { NotionWriteError } from "./errors.js";
import { settlementOfAnswer, settlementOfFailure } from "./outcome.js";
import type { NotionWrite, NotionWriteSettlement } from "./proposal.js";

/** A call of one of Notion's MCP tools, by its remote name. */
export type NotionWriteCall = { tool: string; arguments: JsonObject };

/** The Notion MCP call `write` is sent as. */
export function notionWriteCall(write: NotionWrite): NotionWriteCall {
  if (write.operation === "create_page") {
    return {
      tool: "notion-create-pages",
      arguments: {
        parent: { page_id: write.target_id },
        pages: [{ properties: { title: write.title }, content: write.content }],
      },
    };
  }
  return {
    tool: "notion-update-page",
    arguments: {
      page_id: write.target_id,
      command: "insert_content",
      content: write.content,
      position: { type: "end" },
    },
  };
}

/** Why a login of any other connector takes no Notion write, an organisation's own server named Notion included. */
export const NOT_PLATFORM_NOTION = "connection is not a login of the platform's Notion connector";

/** Why `login` cannot take `write` now, or null when it can. */
export async function notionWriteRefusal(
  db: Queryable,
  login: ConnectorLogin,
  write: NotionWrite,
): Promise<string | null> {
  if (!isVerifiedNotion(login.server)) {
    return NOT_PLATFORM_NOTION;
  }
  if (login.connection.status !== "connected") {
    return `connection is ${login.connection.status}`;
  }
  const { tool } = notionWriteCall(write);
  const listed = await connectionTools(db, login.connection, login.server);
  return listed.some((row) => row.remote_name === tool) ? null : `tool ${tool} is not listed on this connection`;
}

/**
 * Sends `write` once through `login`, on the sign-in it was allowed on, and says how it ended. It is
 * never sent again, whatever the answer.
 */
export async function sendNotionWrite(
  mcp: Pick<McpPool, "callOnce" | "database">,
  login: ConnectorLogin,
  write: NotionWrite,
): Promise<NotionWriteSettlement> {
  const used: UsedCredentials = new Set();
  let answer: ToolAnswer;
  try {
    answer = await mcp.callOnce(
      {
        ...notionWriteCall(write),
        connectionId: login.connection.id,
        loginGeneration: login.connection.login_generation,
        caller: OPERATOR_CALLER,
      },
      used,
    );
  } catch (error) {
    const failure = error instanceof Error ? error : new NotionWriteError(502, "the call failed");
    return settlementOfFailure(failure, await redactionsAfterCall(mcp.database, login.connection, used));
  }
  return settlementOfAnswer(write, answer, await redactionsAfterCall(mcp.database, login.connection, used));
}
