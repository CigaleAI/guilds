import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { utcClock } from "../lib/clock.js";
import { promptHash } from "../prompts/index.js";
import { hereDir } from "../lib/paths.js";
import {
  readSharedAgentPrompt,
  readSharedContentTrust,
  readSharedPromptPlacement,
  readSharedPromptShape,
  readSharedWriting,
  type CoachTemplateOptions,
} from "../conversation/templates.js";
import {
  escapeXml,
  excerptBytes,
  excerptWords,
  wrapEvidence,
  wrapUntrustedText,
} from "../conversation/trust.js";
import type { CoachSettings } from "../builder/system.js";
import type { StudioSourceGuild } from "../db/schema/index.js";
import type { StudioDraftRow, StudioInventoryRow } from "../db/studio.js";
import { STUDIO_DESCRIPTION_EXCERPT_BYTES, STUDIO_PROMPT_EXCERPT_WORDS } from "./constants.js";
import { StudioUnprocessableError } from "./errors.js";

export { escapeXml, excerptBytes, excerptWords, wrapEvidence, wrapUntrustedText };

export const STUDIO_SYSTEM_TEMPLATE = "system.md";

export function studioSystemPath(metaUrl = import.meta.url): string {
  return path.join(hereDir(metaUrl), STUDIO_SYSTEM_TEMPLATE);
}

export function readStudioSystemTemplate(options: CoachTemplateOptions = {}, metaUrl = import.meta.url): string {
  const filePath = studioSystemPath(metaUrl);
  if (!existsSync(filePath)) {
    throw new StudioUnprocessableError("studio system template not found");
  }
  const raw = readFileSync(filePath, "utf8").replace(/\s+$/, "") + "\n";
  return raw
    .replace("{{CONTENT_TRUST}}", () => readSharedContentTrust().replace(/\s+$/, ""))
    .replace("{{PROMPT_PLACEMENT}}", () => readSharedPromptPlacement().replace(/\s+$/, ""))
    .replace("{{WRITING}}", () => readSharedWriting().replace(/\s+$/, ""))
    .replace("{{PROMPT_SHAPE}}", () => readSharedPromptShape().replace(/\s+$/, ""))
    .replace("{{AGENT_PROMPT}}", () => readSharedAgentPrompt(options).replace(/\s+$/, ""));
}

export function studioSystemHash(content: string): string {
  return promptHash(content);
}

export type StudioMemberHydration = {
  id: string;
  name: string;
  focus?: string;
  prompt_excerpt?: string;
  prompt_excerpt_truncated?: boolean;
  prompt_version?: StudioInventoryRow["prompt_version"] | null;
  prompt_hash?: StudioInventoryRow["prompt_hash"] | null;
};

export function hydrateStudioMember(row: StudioInventoryRow): StudioMemberHydration {
  const excerpt = excerptWords(row.prompt_content, STUDIO_PROMPT_EXCERPT_WORDS);
  return {
    id: row.id,
    name: row.name,
    focus: row.focus,
    prompt_excerpt: excerpt.text,
    prompt_excerpt_truncated: excerpt.truncated,
    prompt_version: row.prompt_version,
    prompt_hash: row.prompt_hash,
  };
}

/** The source guild as the system message shows it: the guild and each of its members. */
export type StudioBaseHydration = {
  sourceGuild: StudioSourceGuild;
  members: StudioMemberHydration[];
};

export function renderStudioBaseHydration(base: StudioBaseHydration): string {
  const lines = [
    `source_guild_id: ${base.sourceGuild.id}`,
    `source_guild_name: ${escapeXml(base.sourceGuild.name)}`,
  ];
  const about = base.sourceGuild.about.trim();
  if (about) {
    lines.push("");
    lines.push(wrapUntrustedText("guild.about", excerptBytes(about, STUDIO_DESCRIPTION_EXCERPT_BYTES).text));
  }
  const description = (base.sourceGuild.description ?? "").trim();
  if (description) {
    lines.push("");
    lines.push(wrapUntrustedText("guild.description", excerptBytes(description, STUDIO_DESCRIPTION_EXCERPT_BYTES).text));
  }
  lines.push("");
  lines.push(`members: ${base.members.length}`);
  for (const member of base.members) {
    const excerpt = excerptWords(member.prompt_excerpt ?? "", STUDIO_PROMPT_EXCERPT_WORDS);
    const truncated = Boolean(member.prompt_excerpt_truncated) || excerpt.truncated;
    lines.push("");
    lines.push(`### ${member.id}`);
    lines.push(`- name: ${wrapUntrustedText("agent.name", member.name)}`);
    const focus = (member.focus ?? "").trim();
    if (focus) {
      lines.push(`- focus: ${wrapUntrustedText("agent.focus", focus)}`);
    }
    lines.push(`- prompt_version: ${member.prompt_version ?? "null"}`);
    lines.push(`- prompt_hash: ${member.prompt_hash ?? "null"}`);
    lines.push(`- prompt_excerpt_words: ${STUDIO_PROMPT_EXCERPT_WORDS}`);
    lines.push(`- prompt_excerpt_truncated: ${truncated}`);
    lines.push(
      wrapEvidence({
        source: "prompt.excerpt",
        coordinates: { agent_id: member.id, version: member.prompt_version ?? "", truncated },
        body: excerpt.text || "(empty Prompt)",
      }),
    );
  }
  return lines.join("\n");
}

/** The coach a Studio session runs: its mode and its configuration. */
export type StudioCoach = {
  mode: string;
  config: CoachSettings;
};

/** A Studio session's system message, and the hash its session records it by. */
export type StudioSystemMessage = { content: string; hash: string };

/** The system message from its template, the coach, and the source guild when the session has one. */
export function composeStudioSystemMessage(
  template: string,
  coach: StudioCoach,
  base: StudioBaseHydration | null,
  now?: Date,
): StudioSystemMessage {
  const clock = utcClock(now);
  const lines = [template.replace(/\s+$/, ""), "", "## Coach configuration", JSON.stringify(coach.config, null, 2)];
  if (base) {
    lines.push("");
    lines.push("## Source guild");
    lines.push(renderStudioBaseHydration(base));
  }
  lines.push("");
  lines.push("## Session");
  lines.push(`- mode: ${coach.mode}`);
  lines.push(`- utc_now: ${clock.utc_now}`);
  lines.push(`- utc_date: ${clock.utc_date}`);
  if (!base) {
    lines.push("- source_guild_id: null");
  }
  const content = `${lines.join("\n")}\n`;
  return { content, hash: createHash("sha256").update(content, "utf8").digest("hex") };
}

/** An agent as its roster header shows it: what the Studio inventory lists of it. */
export type RosterAgent = {
  id: string;
  name: string;
  focus: string;
  prompt_version: number;
  prompt_hash: string;
  has_embeds: boolean;
  routine_count: number;
  latest_run: { kind: string | null } | null;
  draft_id: string | null;
  warnings: string[];
};

function rosterHeader(agent: RosterAgent): string {
  const name = wrapUntrustedText("agent.name", agent.name);
  const focus = agent.focus.trim();
  const focusBlock = focus ? ` focus=${wrapUntrustedText("agent.focus", focus)}` : "";
  const warnings = agent.warnings.length ? agent.warnings.join(",") : "none";
  return `- ${agent.id} ${name}${focusBlock} prompt_version=${agent.prompt_version} source_hash=${agent.prompt_hash} has_embeds=${agent.has_embeds} routines=${agent.routine_count} latest_run=${agent.latest_run?.kind ?? "none"} draft=${agent.draft_id ?? "none"} warnings=${warnings}`;
}

/** A draft as the generation map heads it. */
export type StudioDraftHeader = Pick<StudioDraftRow, "id" | "status" | "base_version" | "draft_number" | "rationale">;

/** The per-generation map: roster headers and the open draft. Prompt excerpts live in the system message only. */
export function composeGenerationContext(
  guildId: string,
  roster: RosterAgent[],
  draft: StudioDraftHeader | null,
): string {
  const parts = [
    wrapEvidence({
      source: "studio.generation_map",
      coordinates: { guild_id: guildId },
      body: ["roster_headers:", ...roster.map((agent) => rosterHeader(agent))].join("\n"),
    }),
  ];
  if (draft) {
    parts.push(
      wrapEvidence({
        source: "studio.draft_header",
        coordinates: { draft_id: draft.id },
        body: JSON.stringify(
          {
            id: draft.id,
            status: draft.status,
            base_version: draft.base_version,
            draft_number: draft.draft_number,
            rationale: draft.rationale ? wrapUntrustedText("draft.rationale", draft.rationale) : "",
          },
          null,
          2,
        ),
      }),
    );
  }
  return `${parts.join("\n\n")}\n`;
}
