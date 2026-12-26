import { isJsonValue, type JsonValue } from "./json.js";

/**
 * The JSON value `value` is written as, such as a date's text; undefined when it cannot be written,
 * as a BigInt, a cycle or a function cannot. Null is the JSON value null.
 */
export function parseWrittenJson(value: unknown): JsonValue | undefined {
  try {
    const written = JSON.parse(JSON.stringify(value));
    return isJsonValue(written) ? written : undefined;
  } catch {
    return undefined;
  }
}
