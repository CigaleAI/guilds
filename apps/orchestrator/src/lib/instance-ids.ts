/** The ids an agent and its instances go by: distinct types, so one is never passed for the other. */
declare const agentIdBrand: unique symbol;
declare const instanceIdBrand: unique symbol;

/** An agent's id: what authorisation, grants, authorship, and audit name. */
export type AgentId = string & { readonly [agentIdBrand]: true };

/** An instance's id: what names one home. The primary's equals its agent's id, as a different type. */
export type InstanceId = string & { readonly [instanceIdBrand]: true };

// Every string can name an agent or an instance; the brand only says which one a value stands for.
function namesAgent(_id: string): _id is AgentId {
  return true;
}

function namesInstance(_id: string): _id is InstanceId {
  return true;
}

class UnbrandedId extends Error {
  constructor(id: string) {
    super(`id ${id} could not be branded`);
    this.name = "UnbrandedId";
  }
}

export function asAgentId(id: string): AgentId {
  if (namesAgent(id)) return id;
  throw new UnbrandedId(id);
}

export function asInstanceId(id: string): InstanceId {
  if (namesInstance(id)) return id;
  throw new UnbrandedId(id);
}

/** The primary instance of an agent: the one that carries the agent's id as its own. */
export function primaryInstanceId(agentId: string): InstanceId {
  return asInstanceId(agentId);
}
