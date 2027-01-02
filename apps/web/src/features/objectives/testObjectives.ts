import type { ObjectiveDetail, ObjectiveLimits } from "../../api/types/objectives";

/** The limits a box gives an objective's parts. */
export const limits: ObjectiveLimits = {
  title_bytes: 120,
  summary_bytes: 200,
  brief_entries: 20,
  brief_entry_bytes: 2048,
  brief_bytes: 8192,
  spec_bytes: 32768,
  spec_revisions: 50,
  links: 20,
  link_label_bytes: 80,
  link_url_bytes: 300,
  reason_bytes: 200,
  waiting_text_bytes: 200,
};

/** An open objective of `guild_1`, whole, with agent `scout` in charge, and the fields a test changes. */
export function objective(id: string, fields: Partial<ObjectiveDetail> = {}): ObjectiveDetail {
  return {
    id,
    guild_id: "guild_1",
    title: "Ship the export",
    summary: "CSV export of every table",
    state: "open",
    state_before_blocked: null,
    waiting_on: null,
    agent: { id: "agent_1", name: "scout" },
    operator: null,
    links: [],
    spec_version: 1,
    spec_bytes: 0,
    created_by: { type: "user", id: "u1", name: "Ada" },
    created_at: "2026-01-01T10:00:00.000Z",
    updated_at: "2026-01-01T10:00:00.000Z",
    closed_at: null,
    spec: "",
    brief: [],
    revisions: [],
    limits,
    ...fields,
  };
}
