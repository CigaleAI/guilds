import { NAME_RE } from "../lib/names.js";
import type { ConfigChange } from "../db/config-changes.js";
import type { OrgMemberRow, OrgRow } from "../db/orgs.js";
import { DEFAULT_TOOL_RESULT_MAX_BYTES, TOOL_RESULT_MAX_BYTES_CEILING } from "../db/schema/index.js";
import { formatKilobytes } from "../lib/bytes.js";
import { iso } from "../db/views.js";

export const ORG_HEADER = "X-Guilds-Org";
export const ORG_COOKIE = "guilds_org";
export const ORG_ROLES = ["owner", "admin", "member"] as const;
export type OrgRole = (typeof ORG_ROLES)[number];
export const ORG_NAME_MAX = 80;
/** The largest shared file an organisation stores until it sets another size, in MiB. */
export const ORG_MAX_FILE_MIB_DEFAULT = 30;
/** The least and the most an organisation may set as its largest shared file, in MiB. */
export const ORG_MAX_FILE_MIB_FLOOR = 1;
export const ORG_MAX_FILE_MIB_CEILING = 256;
/** The organisation a fresh box starts with (`seed/operator.ts`); its owners administer the instance. */
export const SEED_ORG_ID = "org_home";
export const SEED_ORG_NAME = "Home";
export const SEED_ORG_SLUG = "home";
export const SEED_ORG_HOME_USER_ID = "user_operator";
export const SEED_ORG_FOUNDERS = [SEED_ORG_HOME_USER_ID] as const;

export class OrgValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OrgValidationError";
  }
}

export class OrgIdentityError extends Error {
  status: number;
  detail: string;
  constructor(status: number, detail: string) {
    super(detail);
    this.name = "OrgIdentityError";
    this.status = status;
    this.detail = detail;
  }
}

export function validateSlug(slug: string): string {
  if (!NAME_RE.test(slug)) {
    throw new OrgValidationError("slug must match ^[a-z][a-z0-9-]{0,62}$");
  }
  return slug;
}

export function validateOrgName(name: string): string {
  const text = (name ?? "").trim();
  if (!text) {
    throw new OrgValidationError("name is required");
  }
  if (text.length > ORG_NAME_MAX) {
    throw new OrgValidationError(`name must be at most ${ORG_NAME_MAX} characters`);
  }
  if ([...text].some((char) => char.charCodeAt(0) < 32)) {
    throw new OrgValidationError("name must not contain control characters");
  }
  return text;
}

export function validateMaxFileMib(mib: number): number {
  if (!Number.isInteger(mib) || mib < ORG_MAX_FILE_MIB_FLOOR || mib > ORG_MAX_FILE_MIB_CEILING) {
    throw new OrgValidationError(
      `max_file_mib must be a whole number from ${ORG_MAX_FILE_MIB_FLOOR} to ${ORG_MAX_FILE_MIB_CEILING}`,
    );
  }
  return mib;
}

/** An organisation's tool result limit in bytes, checked: a whole number from 64 KB to 256 KB. */
export function validateToolResultMaxBytes(bytes: number): number {
  if (!Number.isInteger(bytes) || bytes < DEFAULT_TOOL_RESULT_MAX_BYTES || bytes > TOOL_RESULT_MAX_BYTES_CEILING) {
    throw new OrgValidationError(
      `tool_result_max_bytes must be a whole number from ${DEFAULT_TOOL_RESULT_MAX_BYTES} to ${TOOL_RESULT_MAX_BYTES_CEILING}`,
    );
  }
  return bytes;
}

/**
 * The change-log entry for an organisation's tool result limit set from `before` to `after`
 * bytes; null when `after` is absent or changes nothing.
 */
export function orgToolResultLimitChange(orgId: string, before: number, after: number | null): ConfigChange | null {
  if (after === null || after === before) {
    return null;
  }
  return {
    orgId,
    targetKind: "tool_result_limit",
    targetId: orgId,
    operation: "update",
    summary: `Set the tool result limit to ${formatKilobytes(after)}`,
  };
}

export function validateRole(role: string): OrgRole {
  if (!(ORG_ROLES as readonly string[]).includes(role)) {
    throw new OrgValidationError("role must be owner, admin, or member");
  }
  return role as OrgRole;
}

export function resolveOrg<T extends { id: string }>(
  memberships: T[],
  token: string | null | undefined,
): T {
  if (token) {
    const match = memberships.find((row) => row.id === token);
    if (!match) {
      throw new OrgIdentityError(404, "organisation not found");
    }
    return match;
  }
  if (memberships.length === 1) {
    return memberships[0]!;
  }
  throw new OrgIdentityError(400, `${ORG_HEADER} is required`);
}

export function canManageMembers(role: string): boolean {
  return role === "owner" || role === "admin";
}

export function canManageOwners(role: string): boolean {
  return role === "owner";
}

export function canManageSettings(role: string): boolean {
  return role === "owner" || role === "admin";
}

/** An organisation as the API shows it: with the reader's role when the row carries one. */
export type OrgItem = {
  id: string;
  name: string;
  slug: string;
  created_at: string;
  updated_at: string;
  /** The largest shared file the organisation stores, in MiB. */
  max_file_mib: number;
  /** The byte cap a tool result of the organisation's runs is cut at, unless its tool or connector has one of its own. */
  tool_result_max_bytes: number;
  role?: string;
};

export function orgItem(row: OrgRow & { role?: string }): OrgItem {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    created_at: iso(row.created_at),
    updated_at: iso(row.updated_at),
    max_file_mib: row.max_file_mib,
    tool_result_max_bytes: row.tool_result_max_bytes,
    ...(row.role ? { role: row.role } : {}),
  };
}

/** A member of an organisation as the API shows it: the user, their role, and when they joined. */
export type OrgMemberItem = Pick<OrgMemberRow, "user_id" | "name" | "image" | "color" | "role"> & {
  created_at: string;
};

export function memberItem(row: OrgMemberRow): OrgMemberItem {
  return {
    user_id: row.user_id,
    name: row.name,
    image: row.image,
    color: row.color,
    role: row.role,
    created_at: iso(row.created_at),
  };
}
