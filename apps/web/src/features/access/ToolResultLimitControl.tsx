import { useState, type FormEvent, type ReactNode } from "react";
import {
  useRemoveToolResultLimit,
  useSetToolResultLimit,
  useToolResultLimits,
} from "../../api/queries/org";
import type { AccessOwner, BindingTarget, ToolResultLimits } from "../../api/types/access";
import { useIdentity } from "../../app/identity";
import {
  Banner,
  Button,
  Dialog,
  DialogBody,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogHeader,
  TextField,
  toast,
} from "@guildsrun/ui";
import {
  effectiveLimit,
  fixedLimit,
  limitBytes,
  limitCaption,
  limitFloorKb,
  limitKb,
  limitProblem,
  ownLimit,
  TOOL_RESULT_CEILING_KB,
} from "./toolResultLimits";

/** How an item takes its limit: the connector that lists it, and whether the binding catalog holds it. */
export type LimitPlace = {
  /** The connector that lists the tool, whose limit the tool takes when it has none of its own. */
  connectorId?: string;
  /** The binding catalog holds the item, so it takes a limit of its own. */
  inCatalog: boolean;
};

/** The tool result limit an item runs under, as an access view shows it; null where the view shows none. */
export type ToolResultLimitOf = (target: BindingTarget, place: LimitPlace) => ReactNode;

/**
 * The tool result limits of an access view: at the organisation's scope, the limit each item runs
 * under, which owners and admins set on an item the catalog holds. Nothing at a narrower scope,
 * which sets none.
 */
export function useToolResultLimitOf(owner: AccessOwner): ToolResultLimitOf {
  const { org } = useIdentity();
  const atOrg = owner.scope === "org";
  const limits = useToolResultLimits(owner.id, atOrg);
  const setsLimits = org.role === "owner" || org.role === "admin";
  return (target, place) =>
    atOrg && limits.data ? (
      <ToolResultLimitControl
        orgId={owner.id}
        limits={limits.data}
        target={target}
        settable={setsLimits && place.inCatalog && fixedLimit(limits.data, target) === null}
        {...(place.connectorId ? { connectorId: place.connectorId } : {})}
      />
    ) : null;
}

type ToolResultLimitControlProps = {
  orgId: string;
  limits: ToolResultLimits;
  /** The tool or connector the limit is for. */
  target: BindingTarget;
  /** The connector that lists the tool, whose limit the tool takes when it has none of its own. */
  connectorId?: string;
  /** The viewer may set the limit: an owner or admin, on an item that takes one of its own and has no fixed cap. */
  settable: boolean;
};

/**
 * The tool result limit a tool or a connector runs under and where it comes from. Set limit
 * gives it one of its own; Use default removes it.
 */
function ToolResultLimitControl({
  orgId,
  limits,
  target,
  connectorId,
  settable,
}: ToolResultLimitControlProps) {
  const [editing, setEditing] = useState(false);
  const remove = useRemoveToolResultLimit(orgId);
  const own = ownLimit(limits, target);
  const effective = effectiveLimit(limits, target, connectorId);
  return (
    <div className="flex shrink-0 items-center gap-1">
      <span className="text-xs whitespace-nowrap text-muted">{limitCaption(effective)}</span>
      {settable ? (
        <Button variant="ghost" size="sm" onClick={() => setEditing(true)}>
          Set limit
        </Button>
      ) : null}
      {settable && own !== null ? (
        <Button
          variant="ghost"
          size="sm"
          disabled={remove.isPending}
          onClick={() =>
            remove.mutate(target, {
              onError: (error: Error) =>
                toast({
                  kind: "error",
                  title: `Couldn't remove the limit of ${target.id}`,
                  description: error.message,
                }),
            })
          }
        >
          Use default
        </Button>
      ) : null}
      {editing ? (
        <LimitDialog
          orgId={orgId}
          target={target}
          startBytes={effective.maxBytes}
          onClose={() => setEditing(false)}
        />
      ) : null}
    </div>
  );
}

type LimitDialogProps = {
  orgId: string;
  target: BindingTarget;
  /** The limit the item runs under now, which the field starts at. */
  startBytes: number;
  onClose: () => void;
};

/** Asks for the limit of one tool or connector, in KB, and saves it. */
function LimitDialog({ orgId, target, startBytes, onClose }: LimitDialogProps) {
  const save = useSetToolResultLimit(orgId);
  const [typed, setTyped] = useState(limitKb(startBytes));
  const problem = limitProblem(target.kind, typed);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const maxBytes = limitBytes(target.kind, typed);
    if (maxBytes === null) return;
    save.mutate(
      { target, maxBytes },
      {
        onSuccess: () => {
          toast({ kind: "success", title: `Limit of ${target.id} saved` });
          onClose();
        },
      },
    );
  };

  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent size="sm">
        <form onSubmit={submit} className="flex min-h-0 flex-col">
          <DialogHeader
            title={`Tool result limit of ${target.id}`}
            description={
              target.kind === "mcp"
                ? "The most one result of this connector's tools holds, unless a tool has a limit of its own. A longer result is cut."
                : "The most one result of this tool holds. A longer result is cut."
            }
          />
          <DialogBody>
            <TextField
              tone="surface"
              label="Limit (KB)"
              hint="A larger limit costs tokens on every later turn, and can end a run on its agent's token budget. It applies from each run's next turn."
              type="number"
              min={limitFloorKb(target.kind)}
              max={TOOL_RESULT_CEILING_KB}
              step="any"
              required
              value={typed}
              onChange={(event) => setTyped(event.currentTarget.value)}
              {...(problem ? { error: problem } : {})}
            />
            {save.isError ? (
              <Banner tone="error" title="Couldn't save the limit">
                {save.error.message}
              </Banner>
            ) : null}
          </DialogBody>
          <DialogFooter>
            <DialogClose asChild>
              <Button variant="ghost">Cancel</Button>
            </DialogClose>
            <Button type="submit" disabled={save.isPending || problem !== undefined}>
              Save
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
