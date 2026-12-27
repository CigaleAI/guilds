import { Button } from "@guildsrun/ui";
import type { InstanceOption } from "./instances";

type ViewDisconnectedProps = { what: string; reason: string | null; onReconnect: () => void };

/** A view whose socket closed, with a reconnect to the same instance. */
export function ViewDisconnected({ what, reason, onReconnect }: ViewDisconnectedProps) {
  return (
    <div className="grid flex-1 place-items-center">
      <div role="status" className="flex max-w-160 flex-col items-center gap-3 text-center">
        <h3 className="text-lg font-semibold">{`The ${what} disconnected`}</h3>
        {reason && <p className="text-sm text-muted">{reason}</p>}
        <Button size="sm" onClick={onReconnect}>
          Reconnect
        </Button>
      </div>
    </div>
  );
}

type InstanceRemovedProps = {
  what: string;
  ready: InstanceOption[];
  onPick: (instanceId: string) => void;
};

/** A view whose instance was removed: it connects again only to an instance the operator picks. */
export function InstanceRemoved({ what, ready, onPick }: InstanceRemovedProps) {
  return (
    <div className="grid flex-1 place-items-center">
      <div role="status" className="flex max-w-160 flex-col items-center gap-3 text-center">
        <h3 className="text-lg font-semibold">Instance removed</h3>
        <p className="text-sm text-muted">
          {`The instance this ${what} was on was removed. Pick an instance to open its ${what}.`}
        </p>
        <div className="flex flex-wrap justify-center gap-2">
          {ready.map((option) => (
            <Button key={option.value} size="sm" onClick={() => onPick(option.value)}>
              {`Open ${option.label}`}
            </Button>
          ))}
        </div>
      </div>
    </div>
  );
}
