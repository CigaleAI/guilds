import { Link } from "@tanstack/react-router";
import { ExternalLink, MessageSquare, Pencil, Plus, X } from "lucide-react";
import { useState, type FormEvent } from "react";
import { useChangeObjective } from "../../api/queries/objectives";
import type { Agent } from "../../api/types/agents";
import type { Guild } from "../../api/types/guilds";
import type {
  ObjectiveChange,
  ObjectiveDetail,
  ObjectiveLink,
  ObjectiveState as State,
} from "../../api/types/objectives";
import type { OperatorRequest } from "../../api/types/requests";
import { relativeTime } from "../../app/format";
import {
  Button,
  Dialog,
  DialogBody,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogHeader,
  Icon,
  IconButton,
  Select,
  TextField,
  toast,
} from "@guildsrun/ui";
import { ObjectiveState } from "./ObjectiveState";
import {
  agentInCharge,
  byteLength,
  linkHost,
  objectiveStates,
  operatorName,
  sizeAgainstLimit,
  stateLabel,
  writerKind,
} from "./objectives";
import { requestsAskedFor, WaitingOnDialog } from "./WaitingOnDialog";

/** The operator choice that leaves an objective with nobody; no user id is spelled so. */
const nobody = "nobody";

type HeadingDialogProps = {
  objective: ObjectiveDetail;
  saving: boolean;
  onClose: () => void;
  onSave: (change: ObjectiveChange) => void;
};

/** The title and the summary, each with its size against its limit. */
function HeadingDialog({ objective, saving, onClose, onSave }: HeadingDialogProps) {
  const [title, setTitle] = useState(objective.title);
  const [summary, setSummary] = useState(objective.summary);
  const { limits } = objective;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    onSave({
      ...(title.trim() === objective.title ? {} : { title: title.trim() }),
      ...(summary.trim() === objective.summary ? {} : { summary: summary.trim() }),
    });
  };
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent size="md">
        <form onSubmit={submit} className="flex min-h-0 flex-col">
          <DialogHeader title="Title and summary" />
          <DialogBody>
            <TextField
              tone="surface"
              label="Title"
              required
              autoComplete="off"
              hint={sizeAgainstLimit(byteLength(title.trim()), limits.title_bytes)}
              value={title}
              onChange={(event) => setTitle(event.currentTarget.value)}
            />
            <TextField
              tone="surface"
              label="Summary"
              required
              autoComplete="off"
              hint={sizeAgainstLimit(byteLength(summary.trim()), limits.summary_bytes)}
              value={summary}
              onChange={(event) => setSummary(event.currentTarget.value)}
            />
          </DialogBody>
          <DialogFooter>
            <DialogClose asChild>
              <Button variant="ghost">Cancel</Button>
            </DialogClose>
            <Button type="submit" disabled={saving || !title.trim() || !summary.trim()}>
              Save
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

type LinkDialogProps = {
  objective: ObjectiveDetail;
  saving: boolean;
  onClose: () => void;
  onAdd: (link: ObjectiveLink) => void;
};

/** A new link: its label and its URL, each with its size against its limit. */
function LinkDialog({ objective, saving, onClose, onAdd }: LinkDialogProps) {
  const [label, setLabel] = useState("");
  const [url, setUrl] = useState("");
  const { limits } = objective;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    onAdd({ label: label.trim(), url: url.trim() });
  };
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent size="md">
        <form onSubmit={submit} className="flex min-h-0 flex-col">
          <DialogHeader
            title="Add a link"
            description="A place the work lives, such as a pull request. A link with the URL of one the objective holds replaces its label."
          />
          <DialogBody>
            <TextField
              tone="surface"
              label="Label"
              required
              autoComplete="off"
              hint={sizeAgainstLimit(byteLength(label.trim()), limits.link_label_bytes)}
              value={label}
              onChange={(event) => setLabel(event.currentTarget.value)}
            />
            <TextField
              tone="surface"
              label="URL"
              required
              mono
              autoComplete="off"
              placeholder="https://"
              hint={`An http or https URL. ${sizeAgainstLimit(byteLength(url.trim()), limits.link_url_bytes)}`}
              value={url}
              onChange={(event) => setUrl(event.currentTarget.value)}
            />
          </DialogBody>
          <DialogFooter>
            <DialogClose asChild>
              <Button variant="ghost">Cancel</Button>
            </DialogClose>
            <Button type="submit" disabled={saving || !label.trim() || !url.trim()}>
              Add link
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

type ObjectiveLinksProps = {
  objective: ObjectiveDetail;
  saving: boolean;
  onAdd: () => void;
  onRemove: (link: ObjectiveLink) => void;
};

/** The places the work lives: each link's label with the host it leads to beside it. */
function ObjectiveLinks({ objective, saving, onAdd, onRemove }: ObjectiveLinksProps) {
  const { links, limits } = objective;
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center gap-2">
        <span className="type-label text-muted">Links</span>
        <span className="font-mono text-xs text-muted">
          {links.length} of {limits.links}
        </span>
        <Button variant="ghost" size="xs" disabled={links.length >= limits.links} onClick={onAdd}>
          <Icon icon={Plus} size={14} />
          Add link
        </Button>
      </div>
      {links.length ? (
        <ul className="flex flex-col gap-1">
          {links.map((link) => (
            <li key={link.url} className="flex min-w-0 items-center gap-2 text-sm">
              <a
                href={link.url}
                target="_blank"
                rel="noreferrer noopener"
                title={link.url}
                className="flex min-w-0 items-center gap-1.5 font-semibold text-signal-t underline"
              >
                <Icon icon={ExternalLink} size={14} className="shrink-0" />
                <span className="truncate">{link.label}</span>
              </a>
              <span className="shrink-0 font-mono text-xs text-muted">{linkHost(link.url)}</span>
              <IconButton
                icon={X}
                label={`Remove the link ${link.label}`}
                variant="ghost"
                size={24}
                disabled={saving}
                onClick={() => onRemove(link)}
              />
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

type ObjectiveHeaderProps = {
  objective: ObjectiveDetail;
  guild: Guild;
  agents: readonly Agent[];
  requests: ReadonlyMap<string, OperatorRequest>;
};

type HeaderDialog = "heading" | "waiting" | "link" | null;

/**
 * An objective's header: its title and summary, its state and what it waits on, the agent in
 * charge and the operator, and its links. Each is changed here; setting `blocked` asks what the
 * objective waits on.
 */
export function ObjectiveHeader({ objective, guild, agents, requests }: ObjectiveHeaderProps) {
  const change = useChangeObjective(objective);
  const [dialog, setDialog] = useState<HeaderDialog>(null);
  const operator = operatorName(objective);

  const save = (patch: ObjectiveChange) =>
    change.mutate(patch, {
      onSuccess: () => setDialog(null),
      onError: (error) =>
        toast({
          kind: "error",
          title: "Couldn't change the objective",
          description: error.message,
        }),
    });

  const setState = (state: State) => {
    if (state === "blocked") setDialog("waiting");
    else save({ state });
  };

  return (
    <header className="flex flex-col gap-4 rounded-xl bg-surface p-5">
      <div className="flex flex-wrap items-start gap-3">
        <div className="flex min-w-60 flex-1 flex-col gap-1">
          <h1 className="type-h1 break-words">{objective.title}</h1>
          <p className="text-md break-words text-fg-2">{objective.summary}</p>
        </div>
        <Button variant="ghost" size="sm" onClick={() => setDialog("heading")}>
          <Icon icon={Pencil} size={14} />
          Edit
        </Button>
        <Button asChild variant="outline" size="sm">
          <Link
            to="/guilds/$guildId"
            params={{ guildId: objective.guild_id }}
            search={{ objective: objective.id }}
          >
            <Icon icon={MessageSquare} size={14} />
            Message about this
          </Link>
        </Button>
      </div>

      <div className="flex flex-wrap items-end gap-3">
        <Select
          className="w-40"
          label="State"
          disabled={change.isPending}
          value={objective.state}
          onValueChange={(next) => {
            const state = objectiveStates.find((known) => known === next);
            if (state && state !== objective.state) setState(state);
          }}
          options={objectiveStates.map((state) => ({ value: state, label: stateLabel[state] }))}
        />
        <Select
          className="w-52"
          label="Agent in charge"
          mono
          disabled={change.isPending}
          placeholder={agentInCharge(objective)}
          value={objective.agent.id ?? ""}
          onValueChange={(agentId) => save({ agent_id: agentId })}
          options={agents.map((agent) => ({ value: agent.id, label: agent.name }))}
        />
        <Select
          className="w-52"
          label="Operator"
          disabled={change.isPending}
          placeholder={operator ?? "Nobody"}
          value={
            objective.operator === null
              ? nobody
              : objective.operator.on_roster
                ? (objective.operator.user_id ?? "")
                : ""
          }
          onValueChange={(userId) => save({ operator_user_id: userId === nobody ? null : userId })}
          options={[
            { value: nobody, label: "Nobody" },
            ...guild.operators.map((member) => ({ value: member.user_id, label: member.name })),
          ]}
        />
      </div>

      {objective.waiting_on ? (
        <div className="flex flex-wrap items-center gap-2">
          <ObjectiveState objective={objective} requests={requests} />
          <Button variant="ghost" size="xs" onClick={() => setDialog("waiting")}>
            Change what it waits on
          </Button>
        </div>
      ) : null}

      <ObjectiveLinks
        objective={objective}
        saving={change.isPending}
        onAdd={() => setDialog("link")}
        onRemove={(link) => save({ remove_links: [link.url] })}
      />

      <p className="text-xs text-muted">
        Opened by {writerKind(objective.created_by).toLowerCase()}{" "}
        <span className="font-semibold">{objective.created_by.name}</span>{" "}
        {relativeTime(objective.created_at)} · changed {relativeTime(objective.updated_at)}
      </p>

      {dialog === "heading" ? (
        <HeadingDialog
          objective={objective}
          saving={change.isPending}
          onClose={() => setDialog(null)}
          onSave={save}
        />
      ) : null}
      {dialog === "waiting" ? (
        <WaitingOnDialog
          objective={objective}
          agents={agents}
          requests={requestsAskedFor(requests.values(), objective.id)}
          open
          saving={change.isPending}
          onOpenChange={(open) => !open && setDialog(null)}
          onSubmit={(waitingOn) =>
            save({
              ...(objective.state === "blocked" ? {} : { state: "blocked" as const }),
              waiting_on: waitingOn,
            })
          }
        />
      ) : null}
      {dialog === "link" ? (
        <LinkDialog
          objective={objective}
          saving={change.isPending}
          onClose={() => setDialog(null)}
          onAdd={(link) => save({ add_links: [link] })}
        />
      ) : null}
    </header>
  );
}
