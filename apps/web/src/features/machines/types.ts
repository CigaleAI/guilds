import type { AgentNeeds } from "./machines";

/** The agent being placed on a machine: its id when it already exists, how many instances it seats, and what each needs. */
export type AgentToPlace = { id?: string | undefined; instances: number } & AgentNeeds;
