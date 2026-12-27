import { Banner, Button, Checkbox, ConfirmDialog, SkeletonRows, toast } from "@guildsrun/ui";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { useAddInstance, useAgentInstances, useRemoveInstance } from "../../../api/queries/agents";
import { useAgentRuns } from "../../../api/queries/runs";
import type { AgentInstance, Harness } from "../../../api/types/agents";
import { Group } from "../settings/Group";
import {
  instanceLabel,
  instanceRunningRunId,
  instanceStatus,
  loginMissing,
  nextOrdinal,
} from "./instances";

type InstancesGroupProps = {
  guildId: string;
  agentId: string;
  /** The harness a subscription agent runs on, whose login each instance needs; null on a key. */
  harness: Harness | null;
};

/**
 * The agent's instances under Settings › Machine: each one's state, login and disk, a generating
 * one opening its run, Remove on each but the first, and Add while the plan allows another, copying
 * the first's browser logins by default.
 */
export function InstancesGroup({ guildId, agentId, harness }: InstancesGroupProps) {
  const instances = useAgentInstances(agentId);
  const runs = useAgentRuns(agentId);
  const add = useAddInstance(agentId);
  const [copyLogins, setCopyLogins] = useState(true);
  const [removing, setRemoving] = useState<AgentInstance | null>(null);

  if (instances.isPending) return <SkeletonRows rows={1} label="Loading instances" />;
  if (instances.isError) {
    return <Banner tone="error" title="Couldn't load instances" meta={instances.error.message} />;
  }
  const { instances: rows, max_instances: max } = instances.data;
  const ordinal = nextOrdinal(rows, max);
  // One instance on a plan that allows one: nothing to show.
  if (rows.length < 2 && ordinal === null) return null;

  return (
    <Group title="Instances">
      <p className="text-sm text-fg-2">
        Each instance has its own home and works on one session at a time. Routines, Memory and
        access are shared.
      </p>
      <ul className="flex flex-col divide-y divide-line">
        {rows.map((instance) => (
          <InstanceRow
            key={instance.id}
            guildId={guildId}
            agentId={agentId}
            instance={instance}
            runId={
              instance.generating ? instanceRunningRunId(runs.data ?? [], instance.id) : undefined
            }
            loginMissing={loginMissing(instance, harness)}
            onRemove={() => setRemoving(instance)}
          />
        ))}
      </ul>
      {ordinal !== null ? (
        <div className="flex flex-wrap items-center gap-4">
          <Button
            variant="outline"
            size="sm"
            disabled={add.isPending}
            onClick={() =>
              add.mutate(
                { ordinal, copy_logins: copyLogins },
                {
                  onSuccess: () =>
                    toast({ kind: "success", title: `Instance ${instanceLabel(ordinal)} added` }),
                  onError: (error) =>
                    toast({
                      kind: "error",
                      title: "Couldn't add an instance",
                      description: error.message,
                    }),
                },
              )
            }
          >
            Add instance
          </Button>
          <Checkbox
            label="Copy logins from instance #1"
            checked={copyLogins}
            onCheckedChange={(checked) => setCopyLogins(checked === true)}
          />
        </div>
      ) : null}
      <RemoveInstanceDialog
        guildId={guildId}
        agentId={agentId}
        instance={removing}
        onClose={() => setRemoving(null)}
      />
    </Group>
  );
}

type InstanceRowProps = {
  guildId: string;
  agentId: string;
  instance: AgentInstance;
  /** The run the instance is generating, which its row opens; undefined while it generates none. */
  runId: string | undefined;
  loginMissing: boolean;
  onRemove: () => void;
};

function InstanceRow({
  guildId,
  agentId,
  instance,
  runId,
  loginMissing: missing,
  onRemove,
}: InstanceRowProps) {
  const summary = (
    <>
      <span className="w-10 font-medium">{instanceLabel(instance.ordinal)}</span>
      <span className="text-fg-2">{instanceStatus(instance)}</span>
      {missing ? <span className="text-plum-t">Not signed in</span> : null}
      <span className="ml-auto text-muted">
        {instance.workspace_mib === null ? "" : `${instance.workspace_mib} MiB`}
      </span>
    </>
  );
  return (
    <li className="flex items-center gap-4 py-2 text-sm">
      {runId ? (
        <Link
          to="/guilds/$guildId/agents/$agentId"
          params={{ guildId, agentId }}
          search={{ run: runId }}
          title="Open its running session"
          className="-mx-1 flex flex-1 items-center gap-4 rounded px-1 hover:bg-paper focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
        >
          {summary}
        </Link>
      ) : (
        <div className="flex flex-1 items-center gap-4">{summary}</div>
      )}
      {instance.ordinal > 1 ? (
        <Button
          variant="ghost"
          size="sm"
          disabled={instance.generating || instance.state !== "ready"}
          onClick={onRemove}
        >
          Remove
        </Button>
      ) : null}
    </li>
  );
}

type RemoveInstanceDialogProps = {
  guildId: string;
  agentId: string;
  instance: AgentInstance | null;
  onClose: () => void;
};

/** Confirms removing an instance: its sessions stay readable, its home and slot go. */
function RemoveInstanceDialog({ guildId, agentId, instance, onClose }: RemoveInstanceDialogProps) {
  const remove = useRemoveInstance(agentId, guildId);
  const label = instance ? instanceLabel(instance.ordinal) : "";
  return (
    <ConfirmDialog
      kind="destructive"
      open={instance !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={`Remove instance ${label}?`}
      description="Its home, with the files and logins in it, is deleted and its machine slot freed. Its past sessions stay readable; wake-ups set on them are cancelled and routines pinned to it are paused."
      confirmLabel="Remove instance"
      onConfirm={() =>
        instance === null
          ? Promise.resolve()
          : remove.mutateAsync(instance.id).then(
              () => toast({ kind: "success", title: `Instance ${label} removed` }),
              (error: Error) => {
                toast({
                  kind: "error",
                  title: "Couldn't remove the instance",
                  description: error.message,
                });
                throw error;
              },
            )
      }
    />
  );
}
