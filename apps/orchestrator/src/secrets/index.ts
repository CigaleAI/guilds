import type { SecretEnv } from "../access/types.js";
import { dumpsCompact, isObjectNode, type JsonValue } from "../lib/json.js";

export class MissingSecretError extends Error {
  name = "MissingSecretError";
  secretName: string;

  constructor(secretName: string) {
    super(`secret ${secretName} is not set`);
    this.secretName = secretName;
  }
}

/** The value of each named secret in `env`, by its name; a name with no value throws `MissingSecretError`. */
export function resolveSecrets(
  names: string[],
  env: NodeJS.ProcessEnv = process.env,
): SecretEnv {
  const values: SecretEnv = {};
  for (const name of names) {
    const value = env[name];
    if (value === undefined || value === "") {
      throw new MissingSecretError(name);
    }
    values[name] = value;
  }
  return values;
}

/** Secret values a text is redacted of, each by the name its `[REDACTED:<name>]` mark shows. */
export type Redactions = Record<string, string>;

/** Every form a text may hold each secret value in, by the name all of them are redacted as. */
export type RedactionForms = Record<string, readonly string[]>;

export function redact(text: string, secrets: Redactions | RedactionForms): string {
  const items = Object.entries(secrets)
    .flatMap(([name, forms]) => [forms].flat().map((form): [string, string] => [name, form]))
    .sort((left, right) => right[1].length - left[1].length);
  let out = text;
  for (const [name, value] of items) {
    if (value) {
      out = out.split(value).join(`[REDACTED:${name}]`);
    }
  }
  return out;
}

/** JSON text with `<`, `>`, `&`, U+2028 and U+2029 as `\uXXXX`, the HTML-safe form Go's encoding/json writes. */
function escapeHtmlInJson(json: string): string {
  return json.replace(/[<>&\u2028\u2029]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** JSON text with the digits of its `\uXXXX` escapes in upper case. */
function upperCaseJsonCodes(json: string): string {
  // Reads one escape at a time, so an escaped backslash followed by a "u" is not taken for a code.
  return json.replace(/\\(?:u([0-9a-f]{4})|.)/g, (escape: string, code?: string) =>
    code === undefined ? escape : `\\u${code.toUpperCase()}`,
  );
}

/**
 * The distinct forms JSON text writes `value` in, at most 16: as `JSON.stringify` does or with every
 * character outside ASCII as `\uXXXX`, HTML-safe or not, with its codes in lower or upper case, and
 * with its slashes as they are or as `\/`.
 */
function jsonEscapes(value: string): string[] {
  const forms = [JSON.stringify(value), dumpsCompact(value, true)]
    .map((json) => json.slice(1, -1))
    .flatMap((form) => [form, escapeHtmlInJson(form)])
    .flatMap((form) => [form, upperCaseJsonCodes(form)])
    .flatMap((form) => [form, form.replaceAll("/", "\\/")]);
  return [...new Set(forms)];
}

/**
 * Each value with the forms it takes in JSON text, and in JSON text that is itself a string of JSON
 * text, as a tool result's content is. A value JSON writes as it is has that one form.
 */
export function withJsonEscapes(redactions: Redactions): RedactionForms {
  return Object.fromEntries(
    Object.entries(redactions).map(([name, value]) => {
      const escaped = jsonEscapes(value);
      return [name, [...new Set([value, ...escaped, ...escaped.flatMap(jsonEscapes)])]];
    }),
  );
}

function isText(value: JsonValue): value is string {
  return typeof value === "string";
}

function isNumber(value: JsonValue): value is number {
  return typeof value === "number";
}

/** `key`, or the first of `key#2`, `key#3` and so on that `taken` does not hold. */
function untakenKey(key: string, taken: ReadonlySet<string>): string {
  let free = key;
  for (let count = 2; taken.has(free); count += 1) {
    free = `${key}#${count}`;
  }
  return free;
}

/**
 * The value with every string and every object key in it redacted, at every depth, and the rest as it
 * is. A number whose decimal text (`String(value)`) holds a secret becomes that text, redacted; any
 * other stays a number. No field is lost when redacted keys collide: a key that holds no secret keeps its name, and each
 * redacted key, in the object's order, takes the first free of its redacted text and that text
 * followed by `#2`, `#3` and so on.
 */
export function redactJson(value: JsonValue, secrets: Redactions | RedactionForms): JsonValue {
  if (isText(value)) {
    return redact(value, secrets);
  }
  if (isNumber(value)) {
    const text = String(value);
    const redacted = redact(text, secrets);
    return redacted === text ? value : redacted;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactJson(item, secrets));
  }
  if (!isObjectNode(value)) {
    return value;
  }
  const taken = new Set(Object.keys(value).filter((key) => redact(key, secrets) === key));
  return Object.fromEntries(
    Object.entries(value).map(([key, field]) => {
      const redacted = redact(key, secrets);
      const name = redacted === key ? key : untakenKey(redacted, taken);
      taken.add(name);
      return [name, field === undefined ? undefined : redactJson(field, secrets)];
    }),
  );
}
