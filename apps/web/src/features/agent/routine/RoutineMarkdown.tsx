import { useRef, useState } from "react";
import {
  Button,
  InsertButtons,
  toast,
  type InsertKind,
  Markdown,
  Segmented,
  TextAreaField,
} from "@guildsrun/ui";

import { useAgentLinks } from "../../notes/usePromptLinks";

type Props = {
  links?: ReturnType<typeof useAgentLinks>;
  label: string;
  hint: string;
  limit: number;
  value: string;
  onChange: (value: string) => void;
};

const formats = [
  ["Bold", "**", "**"],
  ["Italic", "*", "*"],
  ["Heading", "## ", ""],
  ["List", "- ", ""],
  ["Code", "`", "`"],
] as const;

/** Keep the Markdown source intact when switching between editing and preview. */
export function RoutineMarkdown({ links, label, hint, limit, value, onChange }: Props) {
  const [view, setView] = useState<"write" | "preview">("write");
  const field = useRef<HTMLTextAreaElement>(null);

  async function insert(kind: InsertKind) {
    const area = field.current;
    if (!area || !links) return;
    const { selectionStart: start, selectionEnd: end } = area;
    const markup = await links.editor.onPickInsert(kind);
    if (!markup) return;
    const next = value.slice(0, start) + markup + value.slice(end);
    if (next.length > limit) {
      toast({ kind: "error", title: `This link would exceed the ${limit} character limit` });
      return;
    }
    onChange(next);
    requestAnimationFrame(() => {
      area.focus();
      area.setSelectionRange(start + markup.length, start + markup.length);
    });
  }

  function format(prefix: string, suffix: string) {
    const area = field.current;
    if (!area) return;
    const { selectionStart: start, selectionEnd: end } = area;
    const from = suffix ? start : value.lastIndexOf("\n", start - 1) + 1;
    const selected = value.slice(from, end);
    const content = suffix ? selected : selected.split("\n").join("\n" + prefix);
    const next = value.slice(0, from) + prefix + content + suffix + value.slice(end);
    if (next.length > limit) return;
    onChange(next);
    area.focus();
    requestAnimationFrame(() =>
      area.setSelectionRange(from + prefix.length, from + prefix.length + content.length),
    );
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <span className="text-sm font-semibold">{label}</span>
        <Segmented
          size="sm"
          label={label + " view"}
          value={view}
          onValueChange={setView}
          options={[
            { value: "write", label: "Write" },
            { value: "preview", label: "Preview" },
          ]}
        />
      </div>
      {view === "write" ? (
        <>
          <div
            className="flex flex-wrap items-center gap-1"
            role="group"
            aria-label={label + " formatting"}
          >
            {formats.map(([name, prefix, suffix]) => (
              <Button
                key={name}
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => format(prefix, suffix)}
              >
                {name}
              </Button>
            ))}
          </div>
          {links ? (
            <div className="flex flex-wrap items-center gap-1.5">
              <InsertButtons onInsert={(kind) => void insert(kind)} />
            </div>
          ) : null}
          <TextAreaField
            ref={field}
            aria-label={label}
            tone="surface"
            required
            rows={4 + Math.min(5, Math.floor(value.length / 300))}
            maxLength={limit}
            showCount
            hint={hint}
            value={value}
            onChange={(event) => onChange(event.currentTarget.value)}
          />
        </>
      ) : (
        <div className="min-h-24 overflow-auto rounded-lg bg-surface px-4 py-3">
          {value.trim() ? (
            <Markdown {...links?.preview}>{value}</Markdown>
          ) : (
            <p className="text-sm text-muted">Nothing written yet.</p>
          )}
        </div>
      )}
      {links?.dialogs}
    </div>
  );
}

type InstructionProps = Omit<Props, "links"> & { agentId: string };

export function RoutineInstruction({ agentId, ...props }: InstructionProps) {
  const links = useAgentLinks(agentId);
  return <RoutineMarkdown {...props} links={links} />;
}
