import type { StudioMessage } from "../types/studio";
import { isJsonObject, isNotionWriteProposal, parseJson } from "../wire";
import { generatingPollMs } from "./runs";

/** Whether a message holds a Notion write that was sent and whose answer is still to come. */
function awaitsNotion({ payload }: Pick<StudioMessage, "payload">): boolean {
  if (payload.role !== "tool") return false;
  const body = parseJson(payload.content);
  return isJsonObject(body) && isNotionWriteProposal(body) && body.state === "approved_sending";
}

/** How often a coach's conversation is re-read: while the coach writes, or while Notion's answer is awaited. */
export function coachPollMs(
  messages: readonly Pick<StudioMessage, "payload">[] | undefined,
  generating: boolean,
): number | false {
  return generating || messages?.some(awaitsNotion) ? generatingPollMs : false;
}
