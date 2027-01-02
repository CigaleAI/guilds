import type { ComponentProps } from "react";
import { cn } from "../../cn";
import { Tag } from "../../primitives/Tag";

/**
 * The sections a system prompt is assembled from. The operator's Prompt is `agent_prompt`; a stored
 * system message may hold it as `task`. `objectives` is held by a run about objectives.
 */
export type PromptSection =
  | "guidelines"
  | "agent_prompt"
  | "task"
  | "state"
  | "objectives"
  | "memory";

/** The sections in the order a run's system message composes them; a message holds `agent_prompt` or `task`, never both. */
export const promptSections: readonly PromptSection[] = [
  "guidelines",
  "agent_prompt",
  "task",
  "state",
  "objectives",
  "memory",
];

const sectionTone = {
  guidelines: "signal",
  agent_prompt: "plum",
  task: "plum",
  state: "tide",
  objectives: "tinted",
  memory: "ochre",
} as const satisfies Record<PromptSection, string>;

export type PromptTagProps = Omit<ComponentProps<"span">, "children"> & {
  section: PromptSection;
};

/** A system-prompt section, written as its XML tag in the section's colour. */
export function PromptTag({ section, className, ...props }: PromptTagProps) {
  return (
    <Tag tone={sectionTone[section]} className={cn("align-baseline text-xs", className)} {...props}>
      {`<${section}>`}
    </Tag>
  );
}
