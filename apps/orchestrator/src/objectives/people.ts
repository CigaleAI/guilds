import type { GuildOperatorRow } from "../db/guilds.js";
import type { ObjectiveAgent, ObjectiveOperator } from "./changes.js";
import { ObjectiveError } from "./errors.js";

/** The agents and the operators of a guild, as an objective names its people from them. */
export type GuildPeople = {
  agents: readonly ObjectiveAgent[];
  operators: ReadonlyArray<Pick<GuildOperatorRow, "user_id" | "name">>;
};

function asked(name: string): string {
  return name.trim().replace(/^@/, "");
}

function listed(kind: string, names: readonly string[]): string {
  return names.length ? `${kind} of this guild: ${names.join(", ")}.` : `This guild has no ${kind.toLowerCase().replace(/s$/, "")}.`;
}

/** The agent of the guild named `name`, with or without a leading `@`; any other name is refused with the guild's agents. */
export function agentNamed(people: GuildPeople, parameter: string, name: string): ObjectiveAgent {
  const agent = people.agents.find((candidate) => candidate.name === asked(name));
  if (agent === undefined) {
    const names = people.agents.map((candidate) => candidate.name);
    throw new ObjectiveError(422, `${parameter}: ${asked(name) || "(empty)"} is not an agent of this guild. ${listed("Agents", names)}`);
  }
  return agent;
}

/** The operator of the guild named `name`, with or without a leading `@`; any other name is refused with the guild's operators. */
export function operatorNamed(people: GuildPeople, parameter: string, name: string): ObjectiveOperator {
  const operator = people.operators.find((candidate) => candidate.name === asked(name));
  if (operator === undefined) {
    const names = people.operators.map((candidate) => candidate.name);
    throw new ObjectiveError(422, `${parameter}: ${asked(name) || "(empty)"} is not an operator of this guild. ${listed("Operators", names)}`);
  }
  return { userId: operator.user_id, name: operator.name };
}

/** The agent of the guild with `id`; any other id is refused. */
export function agentWithId(people: GuildPeople, parameter: string, id: string): ObjectiveAgent {
  const agent = people.agents.find((candidate) => candidate.id === id);
  if (agent === undefined) {
    throw new ObjectiveError(422, `${parameter} must be an agent of this guild`);
  }
  return agent;
}

/** The operator of the guild whose user is `userId`; any other user is refused. */
export function operatorWithId(people: GuildPeople, parameter: string, userId: string): ObjectiveOperator {
  const operator = people.operators.find((candidate) => candidate.user_id === userId);
  if (operator === undefined) {
    throw new ObjectiveError(422, `${parameter} must be an operator of this guild`);
  }
  return { userId: operator.user_id, name: operator.name };
}
