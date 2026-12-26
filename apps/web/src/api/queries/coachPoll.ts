import type { StudioMessage, StudioSession } from "../types/studio";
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

/** The number of the generation an idle session last ended; null while the coach works or before the session is read. */
export function endedGeneration(
  session: Pick<StudioSession, "generation_state" | "generation_number"> | undefined,
): number | null {
  return session?.generation_state === "idle" ? session.generation_number : null;
}
