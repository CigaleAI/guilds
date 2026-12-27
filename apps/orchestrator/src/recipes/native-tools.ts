import type { RecipeRole } from "../db/schema/index.js";
import { offeredToolName } from "../seed/catalog.js";
import { RecipeError } from "./errors.js";

/**
 * A role's native tool switches under the names the tools are offered by, each tool once; two
 * names of one tool set against each other are refused, naming `path`.
 */
export function offeredNativeTools(switches: RecipeRole["native_tools"], path: string): RecipeRole["native_tools"] {
  const offered = new Map<string, boolean>();
  for (const [given, enabled] of Object.entries(switches)) {
    const name = offeredToolName(given);
    if (offered.has(name) && offered.get(name) !== enabled) {
      throw new RecipeError(`${path}.${name} is set both on and off`);
    }
    offered.set(name, enabled);
  }
  return Object.fromEntries(offered);
}
