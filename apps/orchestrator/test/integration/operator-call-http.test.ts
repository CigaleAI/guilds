import assert from "node:assert/strict";
import { test } from "node:test";
import { OPERATOR_TOOL_RESULT_MAX_BYTES } from "../../src/mcp/operator-call.js";
import { parseJsonObjectOrFail } from "../helpers/json.js";
import { callWithRenewedLogin, tokenFragmentsIn, type RenewedOperatorCall } from "../helpers/operator-call-http.js";

/** The characters of a failed reply's redacted body that its error keeps. */
const FAILURE_KEPT_CHARS = 200;

/** Neither the body nor the headers hold any part of a token, and the login was renewed for one repeat of the call. */
function assertRenewedOnceWithoutTokens(call: RenewedOperatorCall, answeredStatus: number): void {
  const { tokens, headers, body, log } = call;
  assert.deepEqual(tokenFragmentsIn(`${JSON.stringify(headers)}\n${body}`, tokens), []);
  assert.deepEqual(log, [
    { request: "tools/call", presented: tokens.accessA, status: 401 },
    { request: "token", presented: tokens.refreshA, status: 200 },
    { request: "tools/call", presented: tokens.accessB, status: answeredStatus },
  ]);
}

test("an operator's failed call answers 502 with a readable error and no part of a token", { timeout: 60_000 }, async () => {
  const call = await callWithRenewedLogin("failure");
  const { tokens, answered, body } = call;
  const across = answered.indexOf(tokens.refreshB);
  assert.ok(across < FAILURE_KEPT_CHARS && across + tokens.refreshB.length > FAILURE_KEPT_CHARS, "a token lies across character 200");

  assert.equal(call.status, 502);
  assertRenewedOnceWithoutTokens(call, 500);
  const { detail } = parseJsonObjectOrFail(body);
  assert.ok(typeof detail === "string");
  assert.match(
    detail,
    /^test_rotating call failed: mcp 500: The test server refused this call\. Old \[REDACTED:\w+\], renewed \[REDACTED:\w+\], refresh$/,
    "every mark is whole",
  );
});

test("an operator's long result answers 200, truncated, with no part of a token", { timeout: 60_000 }, async () => {
  const call = await callWithRenewedLogin("result");
  const { tokens, answered, body } = call;
  const across = answered.lastIndexOf(tokens.accessB);
  assert.ok(
    across < OPERATOR_TOOL_RESULT_MAX_BYTES && across + tokens.accessB.length > OPERATOR_TOOL_RESULT_MAX_BYTES,
    "a token lies across the cut",
  );

  assert.equal(call.status, 200);
  assertRenewedOnceWithoutTokens(call, 200);
  const { content, truncated } = parseJsonObjectOrFail(body);
  assert.equal(truncated, true);
  assert.ok(typeof content === "string");
  assert.match(content, /^The test server answered this call\. Old \[REDACTED:/);
  assert.ok(content.endsWith("\n[truncated]"));
});
