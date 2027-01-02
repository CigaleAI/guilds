import { useId } from "react";
import { Composer, FormField } from "@guildsrun/ui";
import { useFilePicker } from "../files/fileMentions";

type BriefEditorProps = {
  guildId: string;
  agentId: string | null;
  value: string;
  onChange: (value: string) => void;
  onFilesChange: (files: File[]) => void;
  disabled: boolean;
  hint: string;
  entry?: boolean;
};

/** A brief is posted to the guild. Once assigned, offer the files its agent can read. */
export function BriefEditor({
  guildId,
  agentId,
  value,
  onChange,
  onFilesChange,
  disabled,
  hint,
  entry,
}: BriefEditorProps) {
  const id = useId();
  const picker = useFilePicker(
    agentId ? { type: "agent", id: agentId } : { type: "guild", id: guildId },
  );
  return (
    <FormField controlId={id} label={entry ? undefined : "Brief"} aside="markdown" hint={hint}>
      <Composer
        inputId={id}
        variant="field"
        label={entry ? "Brief entry" : "Brief"}
        placeholder="Describe the work…"
        autoFocus={Boolean(entry)}
        disabled={disabled}
        acceptAttachments
        value={value}
        onValueChange={onChange}
        filePicker={picker}
        onFilesChange={onFilesChange}
      />
    </FormField>
  );
}
