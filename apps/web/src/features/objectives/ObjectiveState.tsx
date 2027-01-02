import type { Objective } from "../../api/types/objectives";
import type { OperatorRequest } from "../../api/types/requests";
import { Tag } from "@guildsrun/ui";
import { stateLabel, stateTone, waitingLabel } from "./objectives";

type ObjectiveStateProps = {
  objective: Pick<Objective, "state" | "waiting_on">;
  /** The guild's loaded requests, which name the operator a request waits on. */
  requests: ReadonlyMap<string, OperatorRequest>;
  className?: string;
};

/** Where an objective stands, and what a blocked one waits on. */
export function ObjectiveState({ objective, requests, className }: ObjectiveStateProps) {
  const { state, waiting_on: waiting } = objective;
  return (
    <span className={className}>
      <Tag tone={stateTone[state]} font="sans">
        {stateLabel[state]}
      </Tag>
      {waiting ? (
        <span className="ml-1.5 text-xs text-fg-2">waits on {waitingLabel(waiting, requests)}</span>
      ) : null}
    </span>
  );
}
