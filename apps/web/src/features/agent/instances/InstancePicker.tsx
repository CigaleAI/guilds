import { Select } from "@guildsrun/ui";
import type { InstancePick } from "./useInstancePick";

type InstancePickerProps = { instance: InstancePick; onPick: (instanceId: string) => void };

/** Which instance's terminal or browser the tab shows, while two or more are ready. */
export function InstancePicker({ instance, onPick }: InstancePickerProps) {
  if (!instance.options.length) return null;
  return (
    <Select
      tone="paper"
      aria-label="Instance"
      className="w-44"
      value={instance.instanceId}
      onValueChange={onPick}
      options={instance.options}
    />
  );
}
