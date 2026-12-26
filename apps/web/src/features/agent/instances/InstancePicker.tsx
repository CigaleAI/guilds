import { Select } from "@guildsrun/ui";
import type { InstanceOption } from "./instances";

type InstancePickerProps = {
  instanceId: string;
  options: InstanceOption[];
  onPick: (instanceId: string) => void;
};

/** Which instance's terminal or browser the tab shows, while two or more are ready. */
export function InstancePicker({ instanceId, options, onPick }: InstancePickerProps) {
  if (!options.length) return null;
  return (
    <Select
      tone="paper"
      aria-label="Instance"
      className="w-44"
      value={instanceId}
      onValueChange={onPick}
      options={options}
    />
  );
}
