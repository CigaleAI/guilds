import assert from "node:assert/strict";
import { isJsonObject, type JsonObject } from "../../src/lib/json.js";

/** The JSON object `text` holds; the test fails when it holds anything else. */
export function parseJsonObjectOrFail(text: string): JsonObject {
  const parsed: unknown = JSON.parse(text);
  assert.ok(isJsonObject(parsed), "the text holds a JSON object");
  return parsed;
}
