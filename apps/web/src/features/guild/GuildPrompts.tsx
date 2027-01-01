import { useParams } from "@tanstack/react-router";
import { Play, Waypoints } from "lucide-react";
import { useState, type ReactNode } from "react";
import { useCollections } from "../../api/queries/tables";
import { useIdentity } from "../../app/identity";
import { useAgentLinks } from "../notes/usePromptLinks";
import { NoteEditor } from "../notes/NotesBrowser";
import { EmbedPreview } from "../notes/EmbedPreview";
import { promptMap, firstLine, type PromptTarget } from "./promptMap";
import { PromptCanvas } from "./PromptCanvas";
import { useGuildAgents } from "../../api/queries/agents";
import { useAgentPrompt, useAgentPrompts, useEmbeddableNotes, useNote } from "../../api/queries/notes";
import { useGuildSchedules, useSaveGuildScheduleInstruction } from "../../api/queries/schedules";
import type { Agent } from "../../api/types/agents";
import type { GuildSchedule } from "../../api/types/schedules";
import { draftAfterSave } from "../../app/drafts";
import {
  Banner,
  Button,
  ConfirmDialog,
  Dialog,
  DialogBody,
  DialogContent,
  DialogHeader,
  EmptyState,
  Icon,
  SkeletonRows,
  PromptEditor,
  toast,
} from "@guildsrun/ui";
import { AgentPromptEditor } from "../agent/prompt/AgentPrompt";
import { promptEdit, type PromptDraft } from "../agent/prompt/promptContext";
import { useTriggerRoutine, type RoutineTrigger } from "../agent/routine/useTriggerRoutine";
import { instructionMax } from "../agent/routine/RoutineForm";

/** The guild's State sub-tab: agents' Prompts, routines and the resources they link. */
export function GuildPromptsTab() {
  const { guildId } = useParams({ from: "/guilds/$guildId" });
  return <GuildPrompts key={guildId} guildId={guildId} />;
}

/** Why an instruction cannot be saved; null when it can. */
function instructionProblem(text: string): string | null {
  if (text.trim() === "") return "An instruction can't be empty.";
  if (text.length > instructionMax)
    return `An instruction holds at most ${instructionMax} characters; this one has ${text.length}.`;
  return null;
}

type GuildPromptsProps = { guildId: string };

function GuildPrompts({ guildId }: GuildPromptsProps) {
  const agents = useGuildAgents(guildId);
  if (agents.isPending) return <SkeletonRows className="p-5" rows={4} label="Loading agents" />;
  if (agents.isError)
    return <Banner tone="error" title="Couldn't load the agents" meta={agents.error.message} />;
  if (!agents.data.length)
    return (
      <EmptyState
        icon={Waypoints}
        title="No agents yet"
        description="Add an agent to start the prompt map."
      />
    );
  return <GuildMap guildId={guildId} agents={agents.data} />;
}

type GuildMapProps = { guildId: string; agents: readonly Agent[] };

function GuildMap({ guildId, agents }: GuildMapProps) {
  const { org } = useIdentity();
  const [filter, setFilter] = useState("all");
  const [open, setOpen] = useState<PromptTarget | null>(null);
  const selected = agents.find((agent) => agent.id === filter);
  const shown = selected ? [selected] : agents;
  const prompts = useAgentPrompts(shown.map((agent) => agent.id));
  const routines = useGuildSchedules(guildId);
  const triggerFor = useTriggerRoutine(guildId);
  const notes = useEmbeddableNotes();
  const collections = useCollections();
  const map = promptMap({
    agents: shown,
    prompts,
    routines: routines.data ?? [],
    notes: notes.data,
    collections: collections.data,
    orgId: org.id,
  });
  const close = () => setOpen(null);
  const selectedId = selected?.id ?? "all";
  const errors = [
    { name: "routines", query: routines },
    { name: "notes", query: notes },
    { name: "tables", query: collections },
  ];
  return (
    <>
      {errors.map(
        ({ name, query }) =>
          query.isError && (
            <Banner
              key={name}
              tone="error"
              title={`Couldn't load the ${name}`}
              meta={query.error.message}
              action={
                <Button variant="outline" size="sm" onClick={() => void query.refetch()}>
                  Retry
                </Button>
              }
            />
          ),
      )}
      <PromptCanvas
        key={selectedId}
        map={map}
        agents={agents}
        selected={selectedId}
        onSelect={setFilter}
        onOpen={setOpen}
        triggerFor={triggerFor}
      />
      {open && open.kind !== "preview" ? (
        <OpenEditor
          triggerFor={triggerFor}
          guildId={guildId}
          target={open}
          routines={routines.data}
          onClose={close}
        />
      ) : null}
      {open?.kind === "preview" ? (
        <EmbedPreview
          path={open.path}
          notes={notes.data}
          notesError={notes.error}
          collections={collections.data}
          collectionsError={collections.error}
          orgId={org.id}
          onClose={close}
        />
      ) : null}
    </>
  );
}

type EditorProps = {
  triggerFor: ReturnType<typeof useTriggerRoutine>;
  guildId: string;
  target: Exclude<PromptTarget, { kind: "preview" }>;
  routines: readonly GuildSchedule[] | undefined;
  onClose: () => void;
};

function OpenEditor({ guildId, target, routines, triggerFor, onClose }: EditorProps) {
  switch (target.kind) {
    case "prompt":
      return <AgentPromptDialog guildId={guildId} agent={target.agent} onClose={onClose} />;
    case "routine": {
      const routine = routines?.find((r) => r.id === target.routine.id) ?? target.routine;
      return (
        <RoutineDialog
          guildId={guildId}
          routine={routine}
          trigger={triggerFor(routine, routine.agent.name)}
          onClose={onClose}
        />
      );
    }
    case "note":
      return <NoteDialog path={target.key} displayPath={target.path} onClose={onClose} />;
  }
}

type NoteDialogProps = { path: string; displayPath: string; onClose: () => void };

function NoteDialog({ path, displayPath, onClose }: NoteDialogProps) {
  const file = useNote(path);
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <PromptDialog
      folder="Notes"
      file={path}
      description={displayPath}
      dirty={draft !== null}
      onClose={onClose}
    >
      <NoteEditor
        item={{ path, display_path: displayPath }}
        file={file}
        draft={draft ?? undefined}
        onDraft={setDraft}
        onSaved={(value) => setDraft((current) => draftAfterSave(current, value))}
        defaultMode="preview"
      />
    </PromptDialog>
  );
}

type PromptDialogProps = {
  /** The folder the file sits in, such as the agent's name. */
  folder: string;
  file: string;
  description: string;
  /** Whether closing would lose edits; closing then asks first. */
  dirty: boolean;
  onClose: () => void;
  children: ReactNode;
};

/** The editor's modal, titled with the file's path. Closing over unsaved edits asks before dropping them. */
function PromptDialog({ folder, file, description, dirty, onClose, children }: PromptDialogProps) {
  const [confirming, setConfirming] = useState(false);
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (next) return;
        if (dirty) setConfirming(true);
        else onClose();
      }}
    >
      <DialogContent className="h-full max-w-240">
        <DialogHeader
          title={
            <span className="line-clamp-2 font-mono text-lg wrap-anywhere">
              <span className="text-muted">{folder} / </span>
              {file}
            </span>
          }
          description={description}
        />
        <DialogBody>{children}</DialogBody>
      </DialogContent>
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        kind="destructive"
        title="Close without saving?"
        description="Your unsaved changes will be lost."
        confirmLabel="Discard changes"
        cancelLabel="Keep editing"
        onConfirm={onClose}
      />
    </Dialog>
  );
}

type AgentPromptDialogProps = { guildId: string; agent: Agent; onClose: () => void };

/** An agent's Prompt in the editor, with its versions. */
function AgentPromptDialog({ guildId, agent, onClose }: AgentPromptDialogProps) {
  const prompt = useAgentPrompt(agent.id);
  const [draft, setDraft] = useState<PromptDraft | null>(null);
  return (
    <PromptDialog
      folder={agent.name}
      file="Prompt"
      description={`${agent.name}'s Prompt.`}
      dirty={promptEdit(draft, prompt.data).dirty}
      onClose={onClose}
    >
      <AgentPromptEditor
        guildId={guildId}
        agentId={agent.id}
        draft={draft}
        onDraftChange={setDraft}
        defaultMode="preview"
      />
    </PromptDialog>
  );
}

type RoutineDialogProps = {
  guildId: string;
  routine: GuildSchedule;
  trigger: RoutineTrigger;
  onClose: () => void;
};

/** A routine's instruction in the editor; its timing and description are edited from the agent's Routine tab. */
function RoutineDialog({ guildId, routine, trigger, onClose }: RoutineDialogProps) {
  const links = useAgentLinks(routine.agent_id);
  const save = useSaveGuildScheduleInstruction(guildId);
  const [draft, setDraft] = useState<string | null>(null);
  const saved = routine.instruction;
  const value = draft ?? saved;
  const blocked =
    trigger.triggerBlocked ??
    (value !== saved || save.isPending
      ? "Save or discard your edits before triggering this routine."
      : undefined);

  const onSave = () => {
    const problem = instructionProblem(value);
    if (problem) {
      toast({ kind: "error", title: "Couldn't save the instruction", description: problem });
      return;
    }
    save.mutate(
      { agentId: routine.agent_id, scheduleId: routine.id, instruction: value },
      {
        onSuccess: () => {
          setDraft((current) => draftAfterSave(current, value));
          toast({ kind: "success", title: "Instruction saved" });
        },
        onError: (error) =>
          toast({
            kind: "error",
            title: "Couldn't save the instruction",
            description: error.message,
          }),
      },
    );
  };

  return (
    <PromptDialog
      folder={routine.agent.name}
      file={firstLine(routine.description) || "Routine"}
      description={`${routine.label}${routine.paused ? " · paused" : ""}`}
      dirty={value !== saved}
      onClose={onClose}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="min-w-40 flex-1 text-sm text-fg-2">
          {blocked ??
            (routine.guild_routines_enabled === false
              ? "Automatic wake-ups are on hold. Trigger now starts one run and keeps the hold in place."
              : `Run this instruction once on ${routine.agent.name} without changing the schedule.`)}
        </p>
        <Button size="sm" onClick={trigger.onTrigger} disabled={!!blocked}>
          <Icon icon={Play} size={14} />
          Trigger now
        </Button>
      </div>
      <PromptEditor
        className="min-h-80 flex-1"
        defaultMode="preview"
        label="Instruction"
        placeholder="Say what to do on each wake-up…"
        emptyText="The instruction is empty."
        value={value}
        savedValue={saved}
        onChange={setDraft}
        onSave={onSave}
        onDiscard={() => setDraft(null)}
        saving={save.isPending}
        {...links.editor}
      />
      {links.dialogs}
    </PromptDialog>
  );
}
