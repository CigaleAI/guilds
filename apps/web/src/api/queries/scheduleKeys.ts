/** Query keys of routines. Identity is fixed for the page's life, so keys carry no user or org. */
export const scheduleKeys = {
  agentSchedules: (agentId: string) => ["agent", agentId, "schedules"] as const,
};
