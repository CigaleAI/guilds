import assert from "node:assert/strict";
import { test } from "node:test";
import type { Org } from "../../api/types/org";
import { changesOrg, orgFormProblems, orgInput, type OrgForm } from "./orgSettings";

const org: Org = {
  id: "org_1",
  name: "Acme",
  slug: "acme",
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
  max_file_mib: 30,
  tool_result_max_bytes: 65536,
  role: "owner",
};

const form: OrgForm = { name: " Acme ", slug: "acme", maxFileMib: "30", toolResultKb: "64" };

test("the form saves its fields trimmed, with the tool result limit in bytes", () => {
  assert.deepEqual(orgInput(form), { name: "Acme", slug: "acme", max_file_mib: 30, tool_result_max_bytes: 65536 });
  assert.deepEqual(orgInput({ ...form, toolResultKb: "128" })?.tool_result_max_bytes, 131072);
  assert.deepEqual(orgFormProblems(form), {});
});

test("a field that cannot be saved says why, and the form saves nothing", () => {
  assert.equal(orgInput({ ...form, name: "  " }), null);
  assert.deepEqual(orgFormProblems({ ...form, slug: "Acme" }), {
    slug: "Lowercase letters, digits and hyphens, starting with a letter.",
  });
  assert.equal(orgInput({ ...form, slug: "Acme" }), null);
  assert.deepEqual(orgFormProblems({ ...form, maxFileMib: "300" }), { maxFileMib: "A whole number from 1 to 256." });
  assert.equal(orgInput({ ...form, maxFileMib: "1.5" }), null);
  assert.deepEqual(orgFormProblems({ ...form, toolResultKb: "32" }), { toolResultKb: "From 64 to 256 KB." });
  assert.equal(orgInput({ ...form, toolResultKb: "300" }), null);
});

test("a save changes the organisation when a setting differs", () => {
  const same = orgInput(form);
  assert.ok(same);
  assert.equal(changesOrg(org, same), false);
  assert.equal(changesOrg(org, { ...same, name: "Other" }), true);
  assert.equal(changesOrg(org, { ...same, slug: "other" }), true);
  assert.equal(changesOrg(org, { ...same, max_file_mib: 31 }), true);
  assert.equal(changesOrg(org, { ...same, tool_result_max_bytes: 131072 }), true);
});
