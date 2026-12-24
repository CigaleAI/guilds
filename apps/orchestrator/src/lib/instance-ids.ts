import { isId } from "./ids.js";

/** The ids an agent and its instances go by: distinct types, so one is never passed for the other. */
declare const agentIdBrand: unique symbol;
declare const instanceIdBrand: unique symbol;

/** An agent's id: what authorisation, grants, authorship, and audit name. */
export type AgentId = string & { readonly [agentIdBrand]: true };

/** An instance's id: what names one home. The primary's equals its agent's id, as a different type. */
export type InstanceId = string & { readonly [instanceIdBrand]: true };

/** An agent's id names a home directory, so it is path-safe: a letter or digit, then letters, digits, `_`, `-`. */
const AGENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const EXTRA_INSTANCE_PREFIX = "inst";

export class NotAnAgentId extends Error {
  constructor(id: string) {
    super(`${JSON.stringify(id)} is not an agent id`);
    this.name = "NotAnAgentId";
  }
}

export class NotAnInstanceId extends Error {
  constructor(id: string) {
    super(`${JSON.stringify(id)} is not an instance id`);
    this.name = "NotAnInstanceId";
  }
}

/** The id of an instance other than the primary, minted as `inst_<ULID>`. */
export function isExtraInstanceId(value: string): value is InstanceId {
  return isId(value, EXTRA_INSTANCE_PREFIX);
}

export function isAgentId(value: string): value is AgentId {
  return AGENT_ID_PATTERN.test(value) && !value.startsWith(`${EXTRA_INSTANCE_PREFIX}_`);
}

/** A primary instance's id, which is its agent's id, or an extra instance's id. */
export function isInstanceId(value: string): value is InstanceId {
  return isAgentId(value) || isExtraInstanceId(value);
}

export function asAgentId(id: string): AgentId {
  if (isAgentId(id)) return id;
  throw new NotAnAgentId(id);
}

export function asInstanceId(id: string): InstanceId {
  if (isInstanceId(id)) return id;
  throw new NotAnInstanceId(id);
}

/** The primary instance of an agent: the one that carries the agent's id as its own. */
export function primaryInstanceId(agentId: string): InstanceId {
  return asInstanceId(asAgentId(agentId));
}
