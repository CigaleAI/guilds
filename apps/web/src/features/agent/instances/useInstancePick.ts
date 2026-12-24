import { useState } from "react";
import { useAgentInstances } from "../../../api/queries/agents";
import { instanceOptions, pickedInstance, type InstanceOption } from "./instances";

/** The instance a CLI or Browser tab shows: the first by default, or the one picked while several are ready. */
export type InstancePick = {
  instanceId: string;
  /** Empty while fewer than two instances are ready: no picker. */
  options: InstanceOption[];
  pick: (instanceId: string) => void;
};

export function useInstancePick(agentId: string): InstancePick {
  const instances = useAgentInstances(agentId);
  const [picked, setPicked] = useState(agentId);
  const options = instanceOptions(instances.data?.instances ?? [], false);
  return { instanceId: pickedInstance(picked, options) ?? agentId, options, pick: setPicked };
}
