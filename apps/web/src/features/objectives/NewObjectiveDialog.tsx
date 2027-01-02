import { useState, type FormEvent } from "react";
import { useOpenObjective } from "../../api/queries/objectives";
import type { Agent } from "../../api/types/agents";
import type { Guild } from "../../api/types/guilds";
import type { ObjectiveDetail } from "../../api/types/objectives";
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
  Select,
  TextField,
} from "@guildsrun/ui";
import { useGuildImages } from "../files/fileMentions";
import { BriefEditor } from "./BriefEditor";
import { defaultOperatorId } from "./objectives";

/** The operator choice that leaves an objective with nobody; no user id is spelled so. */
const nobody = "nobody";

type NewObjectiveDialogProps = {
  guild: Guild;
  agents: readonly Agent[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The objective was opened, and its brief posted to the guild's chat. */
  onOpened: (objective: ObjectiveDetail) => void;
};

/**
 * A new objective: its title, its summary, its brief, the agent in charge, and the operator the
 * work is for. Opening it posts the brief to the guild's chat, tagged to the agent in charge.
 */
export function NewObjectiveDialog({
  guild,
  agents,
  open,
  onOpenChange,
  onOpened,
}: NewObjectiveDialogProps) {
  const { user } = useIdentity();
  const openObjective = useOpenObjective(guild.id);
  const [title, setTitle] = useState("");
  const [summary, setSummary] = useState("");
  const [brief, setBrief] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const images = useGuildImages(guild.id);
  const [agentId, setAgentId] = useState("");
  // Undefined until the operator chooses: the choice then shown is the one the guild gives them.
  const [chosenOperator, setChosenOperator] = useState<string | null | undefined>(undefined);
  const operatorId =
    chosenOperator === undefined ? defaultOperatorId(guild, user.id) : chosenOperator;
  const ready = Boolean(
    title.trim() &&
    summary.trim() &&
    (brief.trim() || files.length) &&
    agentId &&
    !images.uploading,
  );

  const close = () => {
    setTitle("");
    setSummary("");
    setBrief("");
    setFiles([]);
    setAgentId("");
    setChosenOperator(undefined);
    openObjective.reset();
    onOpenChange(false);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!ready || openObjective.isPending) return;
    const content = files.length ? await images.withImages(brief, files) : brief.trim();
    if (content === null) return;
    openObjective.mutate(
      {
        title: title.trim(),
        summary: summary.trim(),
        brief: content,
        agent_id: agentId,
        operator_user_id: operatorId,
      },
      {
        onSuccess: ({ objective }) => {
          close();
          onOpened(objective);
        },
      },
    );
  };

  return (
    <Dialog open={open} onOpenChange={(next) => (next ? onOpenChange(true) : close())}>
      <DialogContent
        size="md"
        onEscapeKeyDown={(event) => {
          if (
            event.target instanceof HTMLTextAreaElement &&
            event.target.getAttribute("aria-expanded") === "true"
          ) {
            event.preventDefault();
          }
        }}
      >
        <form onSubmit={submit} className="flex min-h-0 flex-col">
          <DialogHeader
            title="New objective"
            description="One piece of work the guild tracks from the ask to the outcome. Its brief is posted to the group chat as your message, tagged to the agent in charge."
          />
          <DialogBody>
            <TextField
              tone="surface"
              label="Title"
              required
              autoFocus
              autoComplete="off"
              value={title}
              onChange={(event) => setTitle(event.currentTarget.value)}
            />
            <TextField
              tone="surface"
              label="Summary"
              required
              autoComplete="off"
              hint="One line on what the work is."
              value={summary}
              onChange={(event) => setSummary(event.currentTarget.value)}
            />
            <Select
              tone="surface"
              label="Agent in charge"
              placeholder="Choose an agent"
              mono
              value={agentId}
              onValueChange={setAgentId}
              options={agents.map((agent) => ({ value: agent.id, label: agent.name }))}
              {...(agents.length ? {} : { hint: "The guild has no agent yet." })}
            />
            <BriefEditor
              guildId={guild.id}
              agentId={agentId}
              disabled={images.uploading || openObjective.isPending}
              value={brief}
              onChange={setBrief}
              onFilesChange={setFiles}
              hint="What is asked for. It becomes the first brief entry."
            />
            <Select
              tone="surface"
              label="Operator"
              hint="The operator of the guild the work is for."
              value={operatorId ?? nobody}
              onValueChange={(next) => setChosenOperator(next === nobody ? null : next)}
              options={[
                { value: nobody, label: "Nobody" },
                ...guild.operators.map((member) => ({
                  value: member.user_id,
                  label: member.user_id === user.id ? `${member.name} (you)` : member.name,
                })),
              ]}
            />
            {openObjective.isError ? (
              <Banner tone="error" title="Couldn't open the objective">
                {openObjective.error.message}
              </Banner>
            ) : null}
          </DialogBody>
          <DialogFooter>
            <DialogClose asChild>
              <Button variant="ghost">Cancel</Button>
            </DialogClose>
            <Button type="submit" disabled={openObjective.isPending || !ready}>
              {openObjective.isPending ? "Opening…" : "Open objective"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
