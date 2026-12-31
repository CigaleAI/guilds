import { Undo2, UserRound } from "lucide-react";
import { useAssignRequest, useWithdrawRequest } from "../../api/queries/requests";
import type { GuildOperator } from "../../api/types/guilds";
import type { OperatorRequest } from "../../api/types/requests";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuLabel,
  MenuSeparator,
  MenuTrigger,
  toast,
} from "@guildsrun/ui";
import { assignableOperators } from "./requests";

type RequestManageMenuProps = {
  request: OperatorRequest;
  /** The guild's operators, whom the request can be assigned to. */
  operators: readonly GuildOperator[];
};

/** What a guild admin does with an open request: assign it to another operator, or withdraw it. */
export function RequestManageMenu({ request, operators }: RequestManageMenuProps) {
  const assign = useAssignRequest();
  const withdraw = useWithdrawRequest();
  const pending = assign.isPending || withdraw.isPending;
  const candidates = assignableOperators(request, operators);
  return (
    <Menu>
      <MenuTrigger label="Manage request" variant="ghost" size={24} disabled={pending} />
      <MenuContent>
        {candidates.length ? <MenuLabel>Assign to</MenuLabel> : null}
        {candidates.map((operator) => (
          <MenuItem
            key={operator.user_id}
            icon={UserRound}
            onSelect={() =>
              assign.mutate(
                { request, userId: operator.user_id },
                {
                  onSuccess: () =>
                    toast({ kind: "success", title: `Request assigned to ${operator.name}` }),
                  onError: (error) =>
                    toast({
                      kind: "error",
                      title: "Couldn't assign the request",
                      description: error.message,
                    }),
                },
              )
            }
          >
            {operator.name}
          </MenuItem>
        ))}
        {candidates.length ? <MenuSeparator /> : null}
        <MenuItem
          icon={Undo2}
          destructive
          onSelect={() =>
            withdraw.mutate(request, {
              onSuccess: () => toast({ kind: "success", title: "Request withdrawn" }),
              onError: (error) =>
                toast({
                  kind: "error",
                  title: "Couldn't withdraw the request",
                  description: error.message,
                }),
            })
          }
        >
          Withdraw request
        </MenuItem>
      </MenuContent>
    </Menu>
  );
}
