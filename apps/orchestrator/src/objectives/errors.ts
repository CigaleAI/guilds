import type { JsonValue } from "../lib/json.js";

/**
 * A refused read or write of an objective, with the HTTP status it answers with. Its message is what
 * a tool answers the agent with; `detail`, when set, is what HTTP answers with in its place.
 */
export class ObjectiveError extends Error {
  status: 404 | 409 | 422 | 503;
  detail: JsonValue | undefined;

  constructor(status: ObjectiveError["status"], message: string, detail?: JsonValue) {
    super(message);
    this.name = "ObjectiveError";
    this.status = status;
    this.detail = detail;
  }
}
