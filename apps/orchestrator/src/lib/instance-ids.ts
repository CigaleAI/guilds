/** The ids an agent and its instances go by: distinct types, so one is never passed for the other. */
declare const agentIdBrand: unique symbol;
declare const instanceIdBrand: unique symbol;

/** An agent's id: what authorisation, grants, authorship, and audit name. */
export type AgentId = string & { readonly [agentIdBrand]: true };

/** An instance's id: what names one home. The primary's equals its agent's id, as a different type. */
export type InstanceId = string & { readonly [instanceIdBrand]: true };

export function asAgentId(id: string): AgentId {
  return id as AgentId;
}

export function asInstanceId(id: string): InstanceId {
  return id as InstanceId;
}

/** The primary instance of an agent: the one that carries the agent's id as its own. */
export function primaryInstanceId(agentId: string): InstanceId {
  return agentId as InstanceId;
}
