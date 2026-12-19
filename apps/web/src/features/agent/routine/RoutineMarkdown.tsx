import { useRef, useState } from "react";
import { Button, Markdown, Segmented, TextAreaField } from "@guildsrun/ui";

type Props = {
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
export function RoutineMarkdown({ label, hint, limit, value, onChange }: Props) {
  const [view, setView] = useState<"write" | "preview">("write");
  const field = useRef<HTMLTextAreaElement>(null);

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
    requestAnimationFrame(() => area.setSelectionRange(from + prefix.length, from + prefix.length + content.length));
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
          <div className="flex flex-wrap gap-1" role="group" aria-label={label + " formatting"}>
            {formats.map(([name, prefix, suffix]) => (
              <Button key={name} type="button" size="sm" variant="ghost" onClick={() => format(prefix, suffix)}>
                {name}
              </Button>
            ))}
          </div>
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
          {value.trim() ? <Markdown>{value}</Markdown> : <p className="text-sm text-muted">Nothing written yet.</p>}
        </div>
      )}
    </div>
  );
}
