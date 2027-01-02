import { useState, type FormEvent } from "react";
import type { Agent } from "../../api/types/agents";
import type { ObjectiveDetail, ObjectiveWaitingOnInput } from "../../api/types/objectives";
import type { OperatorRequest } from "../../api/types/requests";
import {
  Button,
  Dialog,
  DialogBody,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogHeader,
  RadioGroup,
  Select,
  TextField,
} from "@guildsrun/ui";
import { questionPreview } from "../requests/requests";
import { byteLength, sizeAgainstLimit } from "./objectives";

type WaitingKind = "request" | "agent" | "other";

/** The open requests whose question is linked to the objective: the ones it can wait on. */
export function requestsAskedFor(
  requests: Iterable<OperatorRequest>,
  objectiveId: string,
): OperatorRequest[] {
  return [...requests].filter(
    (request) => request.state === "open" && request.objective_id === objectiveId,
  );
}

type WaitingOnDialogProps = {
  objective: ObjectiveDetail;
  agents: readonly Agent[];
  /** The open requests asked for the objective. */
  requests: readonly OperatorRequest[];
  open: boolean;
  saving: boolean;
  onOpenChange: (open: boolean) => void;
  onSubmit: (waitingOn: ObjectiveWaitingOnInput) => void;
};

/** What a blocked objective waits on: a request asked for it, an agent of the guild, or something else in one line. */
export function WaitingOnDialog({
  objective,
  agents,
  requests,
  open,
  saving,
  onOpenChange,
  onSubmit,
}: WaitingOnDialogProps) {
  const [kind, setKind] = useState<WaitingKind>(requests.length ? "request" : "other");
  const [requestId, setRequestId] = useState("");
  const [agentId, setAgentId] = useState("");
  const [text, setText] = useState("");
  const limit = objective.limits.waiting_text_bytes;

  const waitingOn = (): ObjectiveWaitingOnInput | null => {
    if (kind === "request") return requestId ? { request_id: requestId } : null;
    if (kind === "agent") return agentId ? { agent_id: agentId } : null;
    return text.trim() ? { text: text.trim() } : null;
  };
  const chosen = waitingOn();

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (chosen) onSubmit(chosen);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="md">
        <form onSubmit={submit} className="flex min-h-0 flex-col">
          <DialogHeader
            title="What does it wait on?"
            description="A blocked objective names what it waits on. It returns to its earlier state when a request it waits on is answered or withdrawn; any other wait ends when the state is changed."
          />
          <DialogBody>
            <RadioGroup
              aria-label="It waits on"
              value={kind}
              onValueChange={(next) =>
                setKind(next === "request" || next === "agent" ? next : "other")
              }
              options={[
                {
                  value: "request",
                  label: requests.length
                    ? "A request asked for it"
                    : "A request asked for it (none is open)",
                  disabled: requests.length === 0,
                },
                { value: "agent", label: "An agent of the guild" },
                { value: "other", label: "Something else" },
              ]}
            />
            {kind === "request" ? (
              <Select
                tone="surface"
                label="Request"
                placeholder="Choose a request"
                value={requestId}
                onValueChange={setRequestId}
                options={requests.map((request) => ({
                  value: request.id,
                  label: `${request.agent_name} asks ${request.recipient_name}`,
                  description: questionPreview(request.question),
                }))}
              />
            ) : null}
            {kind === "agent" ? (
              <Select
                tone="surface"
                label="Agent"
                placeholder="Choose an agent"
                mono
                value={agentId}
                onValueChange={setAgentId}
                options={agents.map((agent) => ({ value: agent.id, label: agent.name }))}
              />
            ) : null}
            {kind === "other" ? (
              <TextField
                tone="surface"
                label="It waits on"
                autoComplete="off"
                placeholder="The vendor's reply"
                hint={sizeAgainstLimit(byteLength(text.trim()), limit)}
                value={text}
                onChange={(event) => setText(event.currentTarget.value)}
              />
            ) : null}
          </DialogBody>
          <DialogFooter>
            <DialogClose asChild>
              <Button variant="ghost">Cancel</Button>
            </DialogClose>
            <Button type="submit" disabled={saving || chosen === null}>
              {objective.state === "blocked" ? "Save" : "Block the objective"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
