import assert from "node:assert/strict";
import { test } from "node:test";
import { MissingSecretError, redact, redactJson, resolveSecrets, withJsonEscapes } from "../../src/secrets/index.js";
import { parseJsonObjectOrFail } from "../helpers/json.js";

test("resolveSecrets reads selected names", () => {
  const env = { BRAVE_API_KEY: "brave-secret", OTHER: "ignored" };
  assert.deepEqual(resolveSecrets(["BRAVE_API_KEY"], env), { BRAVE_API_KEY: "brave-secret" });
});

test("missing secret is a run-start error", () => {
  assert.throws(() => resolveSecrets(["MISSING_SECRET"], {}), (error: unknown) => {
    assert.ok(error instanceof MissingSecretError);
    assert.equal(error.message, "secret MISSING_SECRET is not set");
    return true;
  });
});

test("redact replaces longest values first", () => {
  assert.equal(
    redact("ab-abcdef and ab", { SHORT: "ab", LONG: "abcdef" }),
    "[REDACTED:SHORT]-[REDACTED:LONG] and [REDACTED:SHORT]",
  );
});

test("redactJson redacts strings and keys at every depth and keeps every other value", () => {
  assert.deepEqual(redactJson({ list: [1, true, null, { "a key": ["the key"] }], safe: "text" }, { NAME: "key" }), {
    list: [1, true, null, { "a [REDACTED:NAME]": ["the [REDACTED:NAME]"] }],
    safe: "text",
  });
});

test("redactJson numbers redacted keys that collide, in order, and never renames a key it did not redact", () => {
  const value = { one: 1, two: 2, "[REDACTED:NAME]": 3, "[REDACTED:NAME]#3": 4 };
  assert.deepEqual(redactJson(value, { NAME: "one", OTHER: "two" }), {
    "[REDACTED:NAME]#2": 1,
    "[REDACTED:OTHER]": 2,
    "[REDACTED:NAME]": 3,
    "[REDACTED:NAME]#3": 4,
  });
  assert.deepEqual(redactJson({ one: 1, two: 2, "[REDACTED:N]#2": 3 }, withJsonEscapes({ N: "one" })), {
    "[REDACTED:N]": 1,
    two: 2,
    "[REDACTED:N]#2": 3,
  });
});

test("redactJson keeps a field named __proto__ as a field", () => {
  const value = parseJsonObjectOrFail('{"__proto__":"key"}');
  assert.equal(JSON.stringify(redactJson(value, { NAME: "key" })), '{"__proto__":"[REDACTED:NAME]"}');
});

test("withJsonEscapes adds no form for a value JSON writes as it is", () => {
  assert.deepEqual(withJsonEscapes({ NAME: "plain-key_1" }), { NAME: ["plain-key_1"] });
});

test("withJsonEscapes adds each form JSON text writes a value in, under its name", () => {
  const secret = '/"\u001fé\\u00e9';
  const forms = withJsonEscapes({ NAME: secret }).NAME ?? [];
  for (const form of [
    secret,
    '/\\"\\u001fé\\\\u00e9',
    '\\/\\"\\u001fé\\\\u00e9',
    '/\\"\\u001f\\u00e9\\\\u00e9',
    '\\/\\"\\u001F\\u00E9\\\\u00e9',
  ]) {
    assert.ok(forms.includes(form), form);
    assert.equal(redact(`<${form}>`, { NAME: forms }), "<[REDACTED:NAME]>");
  }
});

test("withJsonEscapes adds the HTML-safe forms, alone and combined with the others, up to JSON text inside JSON text", () => {
  const forms = withJsonEscapes({ NAME: "/<é>&\u2028\u2029" }).NAME ?? [];
  for (const form of [
    "/\\u003cé\\u003e\\u0026\\u2028\\u2029",
    "/\\u003Cé\\u003E\\u0026\\u2028\\u2029",
    "\\/\\u003cé\\u003e\\u0026\\u2028\\u2029",
    "/\\u003c\\u00e9\\u003e\\u0026\\u2028\\u2029",
    "\\/\\u003C\\u00E9\\u003E\\u0026\\u2028\\u2029",
    "/\\\\u003cé\\\\u003e\\\\u0026\\\\u2028\\\\u2029",
  ]) {
    assert.ok(forms.includes(form), form);
  }
  assert.equal(new Set(forms).size, forms.length);
});

test("redactJson redacts a number whose decimal text holds a secret, and keeps any other as a number", () => {
  assert.deepEqual(redactJson({ pin: 12345678, list: [-12345678.5, 1234567] }, { PIN: "12345678" }), {
    pin: "[REDACTED:PIN]",
    list: ["-[REDACTED:PIN].5", 1234567],
  });
});

test("redact replaces an escaped form before a shorter value it contains", () => {
  assert.equal(redact(JSON.stringify('ab"cd'), withJsonEscapes({ SHORT: "cd", LONG: 'ab"cd' })), '"[REDACTED:LONG]"');
});
