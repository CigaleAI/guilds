import { useParams } from "@tanstack/react-router";
import { ChevronDown, ChevronRight, FileText, Folder, ScrollText } from "lucide-react";
import { Collapsible } from "radix-ui";
import { useId, useMemo, useState, type ReactNode } from "react";
import { useGuildAgents } from "../../api/queries/agents";
import { useAgentTask, useAgentTasks } from "../../api/queries/notes";
import {
  useGuildSchedules,
  useSaveGuildScheduleInstruction,
} from "../../api/queries/schedules";
import type { Agent } from "../../api/types/agents";
import type { TaskFile } from "../../api/types/notes";
import type { GuildSchedule } from "../../api/types/schedules";
import { agentLook } from "../../app/agents";
import { draftAfterSave } from "../../app/drafts";
import {
  Avatar,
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
  TaskEditor,
  toast,
} from "@guildsrun/ui";
import { AgentTask } from "../agent/prompt/AgentPrompt";
import { taskEdit, type TaskDraft } from "../agent/prompt/taskContext";
import { instructionMax } from "../agent/routine/RoutineForm";

/** The guild's State sub-tab: every prompt its agents run on, as one folder of files per agent. */
export function GuildPromptsTab() {
  const { guildId } = useParams({ from: "/guilds/$guildId" });
  return <GuildPrompts key={guildId} guildId={guildId} />;
}

/** The prompt file open in the editor: an agent's Task, or a routine's instruction. */
type OpenPrompt = { kind: "task"; agentId: string } | { kind: "routine"; scheduleId: string };

/** The file name of the Task in an agent's folder. */
const taskFileName = "task.md";

/** A routine's file name: its description's first line as a slug. */
function routineFileName(routine: GuildSchedule): string {
  const firstLine = routine.description.split("\n", 1)[0] ?? "";
  const slug = firstLine
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/, "");
  return `${slug || "routine"}.md`;
}

/** The first line of a prompt that says something, without its heading marks. */
function firstLine(text: string): string {
  const line = text.split("\n").find((candidate) => candidate.trim() !== "") ?? "";
  return line.trim().replace(/^#+\s*/, "");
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
  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4 md:px-10 md:py-6">
      <div className="mx-auto flex max-w-240 flex-col gap-4">
        <p className="text-sm text-fg-2">
          Every prompt in this guild, by agent: the Task sent on every run, and the instruction each
          routine wakes the agent with. Open a file to edit it.
        </p>
        {agents.isPending ? (
          <SkeletonRows rows={4} label="Loading agents" />
        ) : agents.isError ? (
          <Banner tone="error" title="Couldn't load the agents" meta={agents.error.message} />
        ) : agents.data.length === 0 ? (
          <EmptyState
            icon={ScrollText}
            title="No agents yet"
            description="This guild has no agent, so no prompt to show."
          />
        ) : (
          <PromptTree guildId={guildId} agents={agents.data} />
        )}
      </div>
    </div>
  );
}

type PromptTreeProps = { guildId: string; agents: readonly Agent[] };

/** One folder per agent in roster order, and the editor of the file opened from them. */
function PromptTree({ guildId, agents }: PromptTreeProps) {
  const tasks = useAgentTasks(agents.map((agent) => agent.id));
  const routines = useGuildSchedules(guildId);
  const [open, setOpen] = useState<OpenPrompt | null>(null);

  const routinesByAgent = useMemo(() => {
    const byAgent = new Map<string, GuildSchedule[]>();
    for (const routine of routines.data ?? []) {
      byAgent.set(routine.agent_id, [...(byAgent.get(routine.agent_id) ?? []), routine]);
    }
    for (const list of byAgent.values()) list.sort((a, b) => a.created_at.localeCompare(b.created_at));
    return byAgent;
  }, [routines.data]);

  const openAgent =
    open?.kind === "task" ? agents.find((agent) => agent.id === open.agentId) : undefined;
  const openRoutine =
    open?.kind === "routine"
      ? routines.data?.find((routine) => routine.id === open.scheduleId)
      : undefined;
  const close = () => setOpen(null);

  return (
    <>
      {routines.isError ? (
        <Banner
          tone="error"
          title="Couldn't load the routines"
          meta={routines.error.message}
          action={
            <Button variant="outline" size="sm" onClick={() => void routines.refetch()}>
              Retry
            </Button>
          }
        />
      ) : null}
      {agents.map((agent, index) => {
        const task = tasks[index];
        return (
          <AgentFolder
            key={agent.id}
            agent={agent}
            task={task?.data}
            taskError={task?.error ?? null}
            routines={routinesByAgent.get(agent.id) ?? []}
            routinesLoading={routines.isPending}
            onOpen={setOpen}
          />
        );
      })}
      {openAgent ? (
        <TaskDialog key={openAgent.id} guildId={guildId} agent={openAgent} onClose={close} />
      ) : null}
      {openRoutine ? (
        <RoutineDialog key={openRoutine.id} guildId={guildId} routine={openRoutine} onClose={close} />
      ) : null}
    </>
  );
}

type AgentFolderProps = {
  agent: Agent;
  task: TaskFile | undefined;
  taskError: Error | null;
  routines: readonly GuildSchedule[];
  routinesLoading: boolean;
  onOpen: (prompt: OpenPrompt) => void;
};

/** An agent's folder: its Task, then a `routines` folder with one file per routine. */
function AgentFolder({
  agent,
  task,
  taskError,
  routines,
  routinesLoading,
  onOpen,
}: AgentFolderProps) {
  const [expanded, setExpanded] = useState(true);
  const bodyId = useId();
  const files = 1 + routines.length;
  return (
    <Collapsible.Root asChild open={expanded} onOpenChange={setExpanded}>
      <section aria-label={agent.name} className="flex flex-col overflow-hidden rounded-xl bg-surface">
        <Collapsible.Trigger
          className="flex w-full cursor-pointer items-center gap-2.5 px-3 py-2.5 text-left hover:bg-paper"
          aria-controls={expanded ? bodyId : undefined}
        >
          <Icon icon={expanded ? ChevronDown : ChevronRight} size={14} className="text-muted" />
          <Avatar name={agent.name} size={24} {...agentLook(agent)} />
          <span className="min-w-0 truncate font-mono text-sm font-medium">{agent.name}</span>
          <span className="ml-auto text-xs whitespace-nowrap text-muted tabular-nums">
            {files} file{files === 1 ? "" : "s"}
          </span>
        </Collapsible.Trigger>
        <Collapsible.Content id={bodyId}>
          <ul className="ml-5 flex flex-col border-l border-line py-1 pr-2 pl-2">
            <li>
              <TaskRow agent={agent} task={task} error={taskError} onOpen={onOpen} />
            </li>
            {routinesLoading ? (
              <li className="px-2 py-1.5 text-xs text-muted">Loading routines…</li>
            ) : routines.length ? (
              <li>
                <RoutinesFolder agent={agent} routines={routines} onOpen={onOpen} />
              </li>
            ) : null}
          </ul>
        </Collapsible.Content>
      </section>
    </Collapsible.Root>
  );
}

type TaskRowProps = {
  agent: Agent;
  task: TaskFile | undefined;
  error: Error | null;
  onOpen: (prompt: OpenPrompt) => void;
};

/** The Task's file row: its first line and version, or where its read stands. */
function TaskRow({ agent, task, error, onOpen }: TaskRowProps) {
  const summary = error
    ? "Couldn't load this Task"
    : task === undefined
      ? "Loading…"
      : firstLine(task.content) || "Empty";
  return (
    <PromptFile
      name={taskFileName}
      summary={summary}
      tone={error ? "error" : "plain"}
      meta={task?.version !== undefined ? `v${task.version}` : null}
      label={`${agent.name}'s Task`}
      onOpen={() => onOpen({ kind: "task", agentId: agent.id })}
    />
  );
}

type RoutinesFolderProps = {
  agent: Agent;
  routines: readonly GuildSchedule[];
  onOpen: (prompt: OpenPrompt) => void;
};

/** The `routines` folder of an agent: one file per routine, oldest first. */
function RoutinesFolder({ agent, routines, onOpen }: RoutinesFolderProps) {
  return (
    <>
      <div className="flex items-center gap-2 px-2 py-1.5">
        <Icon icon={Folder} size={14} className="shrink-0 text-muted" />
        <span className="font-mono text-sm">routines</span>
      </div>
      <ul className="ml-3.5 flex flex-col border-l border-line pl-2">
        {routines.map((routine) => (
          <li key={routine.id}>
            <PromptFile
              name={routineFileName(routine)}
              summary={firstLine(routine.instruction)}
              tone="plain"
              meta={routine.paused ? "Paused" : routine.label}
              label={`${agent.name}'s routine: ${firstLine(routine.description)}`}
              onOpen={() => onOpen({ kind: "routine", scheduleId: routine.id })}
            />
          </li>
        ))}
      </ul>
    </>
  );
}

type PromptFileProps = {
  name: string;
  /** What the file says in one line, or where its read stands. */
  summary: string;
  tone: "plain" | "error";
  /** A short fact at the row's end: the Task's version, the routine's timing. */
  meta: string | null;
  /** The row's accessible name. */
  label: string;
  onOpen: () => void;
};

/** One prompt as a file row; opening it edits the prompt. */
function PromptFile({ name, summary, tone, meta, label, onOpen }: PromptFileProps) {
  return (
    <button
      type="button"
      aria-label={`Edit ${label}`}
      onClick={onOpen}
      className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-paper focus-visible:bg-paper"
    >
      <Icon icon={FileText} size={14} className="shrink-0 text-muted" />
      <span className="shrink-0 font-mono text-sm">{name}</span>
      <span
        className={`min-w-0 flex-1 truncate text-xs ${tone === "error" ? "text-error" : "text-muted"}`}
      >
        {summary}
      </span>
      {meta ? <span className="shrink-0 text-xs whitespace-nowrap text-muted">{meta}</span> : null}
    </button>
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
            <span className="font-mono text-lg">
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
        description="Your changes to this prompt are lost."
        confirmLabel="Discard changes"
        cancelLabel="Keep editing"
        onConfirm={onClose}
      />
    </Dialog>
  );
}

type TaskDialogProps = { guildId: string; agent: Agent; onClose: () => void };

/** An agent's Task in the editor, with its versions. */
function TaskDialog({ guildId, agent, onClose }: TaskDialogProps) {
  const task = useAgentTask(agent.id);
  const [draft, setDraft] = useState<TaskDraft | null>(null);
  return (
    <PromptDialog
      folder={agent.name}
      file={taskFileName}
      description={`${agent.name}'s Task.`}
      dirty={taskEdit(draft, task.data).dirty}
      onClose={onClose}
    >
      <AgentTask
        guildId={guildId}
        agentId={agent.id}
        draft={draft}
        onDraftChange={setDraft}
        defaultMode="edit"
      />
    </PromptDialog>
  );
}

type RoutineDialogProps = { guildId: string; routine: GuildSchedule; onClose: () => void };

/** A routine's instruction in the editor; its timing and description are edited from the agent's Routine tab. */
function RoutineDialog({ guildId, routine, onClose }: RoutineDialogProps) {
  const save = useSaveGuildScheduleInstruction(guildId);
  const [draft, setDraft] = useState<string | null>(null);
  const saved = routine.instruction;
  const value = draft ?? saved;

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
      folder={`${routine.agent.name} / routines`}
      file={routineFileName(routine)}
      description={`${firstLine(routine.description)} · ${routine.label}${routine.paused ? " · paused" : ""}`}
      dirty={value !== saved}
      onClose={onClose}
    >
      <p className="text-sm text-fg-2">
        The instruction sent to {routine.agent.name} as the wake-up message, each time this routine
        fires.
      </p>
      <TaskEditor
        className="min-h-80 flex-1"
        label="Instruction"
        placeholder="Say what to do on each wake-up…"
        emptyText="The instruction is empty."
        value={value}
        savedValue={saved}
        onChange={setDraft}
        onSave={onSave}
        onDiscard={() => setDraft(null)}
        saving={save.isPending}
      />
    </PromptDialog>
  );
}
