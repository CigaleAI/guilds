import { Select, type SelectOption } from "@guildsrun/ui";
import { useMediaModels } from "../../../api/queries/models";
import type { MediaKind, MediaModel } from "../../../api/types/models";
import { useIdentity } from "../../../app/identity";
import type { ConfigForm } from "./configForm";

/** The picker's value for an agent that makes no media of the kind: a select takes no empty value. */
export const NO_MEDIA_MODEL = "none";

/** What each kind of media's picker reads and says: its form field, its label, and what its tool does with the model. */
const MEDIA = {
  image: {
    field: "image_model",
    label: "Image model",
    purpose:
      "The model the image_generate tool makes images with, on the organisation's key. Each image is billed to that key.",
  },
  video: {
    field: "video_model",
    label: "Video model",
    purpose:
      "The model the video_generate tool makes videos with, on the organisation's key. A video takes minutes and is billed to that key by the second.",
  },
} as const;

/**
 * What a media model picker offers: no model, then the models listed. A model the agent is on
 * that the listing lacks, or one picked before the listing loads, stays offered by its id.
 */
export function mediaModelOptions(
  kind: MediaKind,
  models: readonly MediaModel[] | undefined,
  current: string,
): SelectOption[] {
  const listed = (models ?? []).map((model) => ({ value: model.id, label: model.label }));
  const kept =
    current && !listed.some((option) => option.value === current)
      ? [{ value: current, label: current }]
      : [];
  return [{ value: NO_MEDIA_MODEL, label: `No ${kind} model` }, ...kept, ...listed];
}

/** What the picker says under it: what the model is for, why there is none to pick, or that the listing failed. */
export function mediaModelHint(
  kind: MediaKind,
  models: readonly MediaModel[] | undefined,
  failed: boolean,
): string {
  if (failed) return `The ${kind} models could not be loaded. Reload to try again.`;
  if (models !== undefined && models.length === 0) {
    return `Connect OpenRouter on Model keys to pick ${kind === "image" ? "an" : "a"} ${kind} model.`;
  }
  return MEDIA[kind].purpose;
}

type MediaModelFieldProps = {
  kind: MediaKind;
  form: ConfigForm;
  onChange: (next: ConfigForm) => void;
};

/** The model an agent makes media of `kind` with: picking one offers its runs the tool that makes it. */
export function MediaModelField({ kind, form, onChange }: MediaModelFieldProps) {
  const { org } = useIdentity();
  const models = useMediaModels(org.id, kind);
  const { field, label } = MEDIA[kind];
  return (
    <Select
      tone="surface"
      label={label}
      hint={mediaModelHint(kind, models.data, models.isError)}
      value={form[field] || NO_MEDIA_MODEL}
      onValueChange={(value) => onChange({ ...form, [field]: value === NO_MEDIA_MODEL ? "" : value })}
      options={mediaModelOptions(kind, models.data, form[field])}
    />
  );
}
