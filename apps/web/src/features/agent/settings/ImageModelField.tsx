import { Select, type SelectOption } from "@guildsrun/ui";
import { useImageModels } from "../../../api/queries/models";
import type { ImageModel } from "../../../api/types/models";
import { useIdentity } from "../../../app/identity";
import type { ConfigForm } from "./configForm";

/** The picker's value for an agent that makes no images: a select takes no empty value. */
export const NO_IMAGE_MODEL = "none";

/**
 * What the image model picker offers: no image model, then the models listed. A model the agent
 * is on that the listing lacks, or one picked before the listing loads, stays offered by its id.
 */
export function imageModelOptions(models: readonly ImageModel[] | undefined, current: string): SelectOption[] {
  const listed = (models ?? []).map((model) => ({ value: model.id, label: model.label }));
  const kept = current && !listed.some((option) => option.value === current) ? [{ value: current, label: current }] : [];
  return [{ value: NO_IMAGE_MODEL, label: "No image model" }, ...kept, ...listed];
}

/** What the picker says under it: what the model is for, why there is none to pick, or that the listing failed. */
export function imageModelHint(models: readonly ImageModel[] | undefined, failed: boolean): string {
  if (failed) return "The image models could not be loaded. Reload to try again.";
  if (models !== undefined && models.length === 0) {
    return "Connect OpenRouter on Model keys to pick an image model.";
  }
  return "The model the image_generate tool makes images with, on the organisation's key. Each image is billed to that key.";
}

type ImageModelFieldProps = {
  form: ConfigForm;
  onChange: (next: ConfigForm) => void;
};

/** The model an agent makes images with: picking one offers its runs the `image_generate` tool. */
export function ImageModelField({ form, onChange }: ImageModelFieldProps) {
  const { org } = useIdentity();
  const models = useImageModels(org.id);
  return (
    <Select
      tone="surface"
      label="Image model"
      hint={imageModelHint(models.data, models.isError)}
      value={form.image_model || NO_IMAGE_MODEL}
      onValueChange={(value) => onChange({ ...form, image_model: value === NO_IMAGE_MODEL ? "" : value })}
      options={imageModelOptions(models.data, form.image_model)}
    />
  );
}
