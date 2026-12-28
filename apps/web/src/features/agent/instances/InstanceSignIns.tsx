import { cn } from "@guildsrun/ui";
import { useAgentInstances } from "../../../api/queries/agents";
import type { Harness } from "../../../api/types/agents";
import { harnessLabel } from "../harness";
import { instanceLabel, instanceSignIns } from "./instances";

type InstanceSignInsProps = {
  agentId: string;
  /** The harness a subscription agent runs on; null on a key. */
  harness: Harness | null;
  className?: string;
};

/**
 * Which of a subscription agent's instances are signed in to its harness, each home needing its
 * own sign-in from the CLI tab with that instance picked. Nothing with one instance or on a key.
 */
export function InstanceSignIns({ agentId, harness, className }: InstanceSignInsProps) {
  const instances = useAgentInstances(agentId);
  const signIns = instanceSignIns(instances.data?.instances ?? [], harness);
  if (signIns.length === 0) return null;
  return (
    <div className={cn("flex flex-wrap items-center gap-x-3 gap-y-1 text-xs", className)}>
      <span>{harnessLabel(harness)} sign-in per instance:</span>
      <ul className="flex flex-wrap gap-x-3 gap-y-1">
        {signIns.map((signIn) => (
          <li key={signIn.ordinal} className={signIn.signedIn ? undefined : "font-semibold"}>
            {instanceLabel(signIn.ordinal)} {signIn.signedIn ? "signed in" : "not signed in"}
          </li>
        ))}
      </ul>
    </div>
  );
}
