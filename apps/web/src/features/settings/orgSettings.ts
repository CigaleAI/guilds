import type { Org, OrgInput } from "../../api/types/org";
import { handlePattern } from "../../app/names";
import { limitBytes, limitProblem } from "../access/toolResultLimits";

/** The organisation's settings as its form holds them: each field as typed. */
export type OrgForm = { name: string; slug: string; maxFileMib: string; toolResultKb: string };

/** Why each field of the form cannot be saved; a field that can has none. */
export type OrgFormProblems = { slug?: string; maxFileMib?: string; toolResultKb?: string };

/** Whether a largest file size in MiB can be saved: a whole number from 1 to 256. */
function isMaxFileMib(mib: number): boolean {
  return Number.isInteger(mib) && mib >= 1 && mib <= 256;
}

/** Why the form's fields cannot be saved, by field. */
export function orgFormProblems(form: OrgForm): OrgFormProblems {
  const toolResult = limitProblem("org", form.toolResultKb);
  return {
    ...(handlePattern.test(form.slug.trim())
      ? {}
      : { slug: "Lowercase letters, digits and hyphens, starting with a letter." }),
    ...(isMaxFileMib(Number(form.maxFileMib)) ? {} : { maxFileMib: "A whole number from 1 to 256." }),
    ...(toolResult ? { toolResultKb: toolResult } : {}),
  };
}

/** What the form saves; null while it has no name or a field cannot be saved. */
export function orgInput(form: OrgForm): OrgInput | null {
  const toolResultBytes = limitBytes("org", form.toolResultKb);
  const problems = orgFormProblems(form);
  if (!form.name.trim() || problems.slug || problems.maxFileMib || toolResultBytes === null) {
    return null;
  }
  return {
    name: form.name.trim(),
    slug: form.slug.trim(),
    max_file_mib: Number(form.maxFileMib),
    tool_result_max_bytes: toolResultBytes,
  };
}

/** Whether saving `input` changes a setting of the organisation. */
export function changesOrg(org: Org, input: OrgInput): boolean {
  return (
    input.name !== org.name ||
    input.slug !== org.slug ||
    input.max_file_mib !== org.max_file_mib ||
    input.tool_result_max_bytes !== org.tool_result_max_bytes
  );
}
