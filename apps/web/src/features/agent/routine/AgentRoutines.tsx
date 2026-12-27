import { useAgentLinks } from "../../notes/usePromptLinks";
import { Link, useParams } from "@tanstack/react-router";
import { Pencil, Plus, Repeat, Trash2 } from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";
import { useAgent, useAgentInstances } from "../../../api/queries/agents";
import { useAgentRuns } from "../../../api/queries/runs";
import {
  useAgentSchedules,
  useDeleteSchedule,
  useSetSchedulePaused,
} from "../../../api/queries/schedules";
import { useGuild } from "../../../api/queries/guilds";
import type { RunSummary } from "../../../api/types/runs";
import type { Schedule } from "../../../api/types/schedules";
import { messageTime, upcomingTime } from "../../../app/format";
import {
  Button,
  Markdown,
  RoutineRow,
  Banner,
  EmptyState,
  SkeletonRows,
  ConfirmDialog,
  Select,
  toast,
  Icon,
} from "@guildsrun/ui";
import type { RoutineState } from "@guildsrun/ui";
import { ANY_INSTANCE } from "../instances/instances";
import { RoutineForm, routineInstanceOptions } from "./RoutineForm";
import { useTriggerRoutine } from "./useTriggerRoutine";

/** The mono form of a routine's timing: its cron, or its window's span, count and timezone. */
function timingText(routine: Schedule): string {
  if (routine.cron) return routine.cron;
  const win = routine.window;
  return win ? `${win.start}–${win.end} · ${win.max_wakes}× · ${win.timezone}` : "";
}

function routineState(routine: Schedule, guildOn: boolean): RoutineState {
  if (routine.paused) return { kind: "paused" };
  if (!guildOn) return { kind: "held" };
  return { kind: "active", next: routine.next_run_at ? upcomingTime(routine.next_run_at) : "—" };
}

/** The routine the operator selected, else the first; undefined when there is none. */
function selectedRoutine(
  list: readonly Schedule[],
  selectedId: string | null,
): Schedule | undefined {
  return list.find((routine) => routine.id === selectedId) ?? list[0];
}

/** Whether the guild's routines wake its agents; on until the guild loads. */
function useGuildRoutinesOn(guildId: string): boolean {
  const guild = useGuild(guildId);
  return guild.data?.routines_enabled ?? true;
}

type DeleteRoutineDialogProps = {
  agentId: string;
  agentName: string;
  /** The routine to delete; null keeps the dialog closed. */
  routine: Schedule | null;
  onClose: () => void;
  onDeleted: () => void;
};

/** Deleting a routine; its past wake-ups stay in History, and a refusal keeps the dialog open. */
function DeleteRoutineDialog({
  agentId,
  agentName,
  routine,
  onClose,
  onDeleted,
}: DeleteRoutineDialogProps) {
  const remove = useDeleteSchedule(agentId);
  return (
    <ConfirmDialog
      kind="destructive"
      open={routine !== null}
      onOpenChange={(open) => !open && onClose()}
      title="Delete this routine?"
      description={`${agentName} stops waking for “${routine?.description ?? ""}”. Its past wake-ups stay in History.`}
      confirmLabel="Delete routine"
      onConfirm={() =>
        routine
          ? remove.mutateAsync(routine.id).then(
              () => {
                onDeleted();
                toast({ kind: "success", title: "Routine deleted" });
              },
              (error: Error) => {
                toast({
                  kind: "error",
                  title: "Couldn't delete the routine",
                  description: error.message,
                });
                throw error;
              },
            )
          : undefined
      }
    />
  );
}

/**
 * The agent's routines: when each wakes it and with what instruction. Routines are added, edited,
 * paused and deleted here; an agent can also set its own from chat.
 */
export function AgentRoutines() {
  const { guildId, agentId } = useParams({ from: "/guilds/$guildId/agents/$agentId" });
  const agent = useAgent(agentId);
  const guildOn = useGuildRoutinesOn(guildId);
  const routines = useAgentSchedules(agentId);
  const runs = useAgentRuns(agentId);
  const setPaused = useSetSchedulePaused(agentId);
  const triggerFor = useTriggerRoutine(guildId);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<Schedule | null>(null);
  const [deleting, setDeleting] = useState<Schedule | null>(null);

  const list = routines.data ?? [];
  const selected = selectedRoutine(list, selectedId);

  /** Each routine's wake-ups, newest first. */
  const wakes = useMemo(() => {
    const byRoutine = new Map<string, RunSummary[]>();
    for (const run of runs.data ?? []) {
      if (run.kind !== "schedule" || !run.schedule_id) continue;
      byRoutine.set(run.schedule_id, [...(byRoutine.get(run.schedule_id) ?? []), run]);
    }
    for (const list of byRoutine.values())
      list.sort((a, b) => b.created_at.localeCompare(a.created_at));
    return byRoutine;
  }, [runs.data]);
  /** A routine's wake-ups, newest first; none before it first woke the agent. */
  const wakesOf = (routine: Schedule) => wakes.get(routine.id) ?? [];
  const agentName = agent.data?.name ?? "the agent";
  const newRoutine = (
    <Button size="sm" onClick={() => setAdding(true)}>
      <Icon icon={Plus} size={14} />
      New routine
    </Button>
  );

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-7 py-6">
      <div className="mx-auto flex max-w-240 flex-col gap-4">
        <div className="flex flex-wrap items-center gap-3">
          <p className="min-w-60 flex-1 text-sm text-fg-2">
            Cron wake-ups run in UTC; random windows run in their own timezone.
          </p>
          {list.length ? newRoutine : null}
        </div>

        {!guildOn ? (
          <Banner
            tone="warning"
            title="This guild's routines are off"
            action={
              <Button asChild variant="outline" size="sm">
                <Link to="/guilds/$guildId/routines" params={{ guildId }}>
                  Guild routines
                </Link>
              </Button>
            }
          >
            Automatic wake-ups are on hold. You can still trigger a routine manually.
          </Banner>
        ) : null}

        {routines.isPending ? (
          <SkeletonRows rows={3} label="Loading routines" />
        ) : routines.isError ? (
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
        ) : list.length === 0 ? (
          <EmptyState
            icon={Repeat}
            title="No routines yet"
            description={`Add one to wake ${agentName} on a schedule, or ask it in chat to set one up.`}
            action={newRoutine}
          />
        ) : (
          <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
            <div className="flex flex-col gap-2">
              {list.map((routine) => (
                <RoutineRow
                  key={routine.id}
                  description={routine.description}
                  mode={routine.cron ? "cron" : "window"}
                  schedule={timingText(routine)}
                  scheduleLabel={routine.label}
                  state={routineState(routine, guildOn)}
                  selected={routine.id === selected?.id}
                  onSelect={() => setSelectedId(routine.id)}
                  onPausedChange={(paused) =>
                    !paused && routine.paused_reason === "instance_removed"
                      ? setSelectedId(routine.id)
                      : setPaused.mutate(
                          { scheduleId: routine.id, paused },
                          {
                            onError: (error) =>
                              toast({
                                kind: "error",
                                title: paused
                                  ? "Couldn't pause the routine"
                                  : "Couldn't resume the routine",
                                description: error.message,
                              }),
                          },
                        )
                  }
                  disabled={setPaused.isPending && setPaused.variables.scheduleId === routine.id}
                  {...triggerFor(routine, agentName)}
                />
              ))}
            </div>
            {selected ? (
              <RoutineDetail
                routine={selected}
                wakes={wakesOf(selected)}
                guildId={guildId}
                agentId={agentId}
                onEdit={() => setEditing(selected)}
                onDelete={() => setDeleting(selected)}
              />
            ) : null}
          </div>
        )}
      </div>

      <RoutineForm agentId={agentId} agentName={agentName} open={adding} onOpenChange={setAdding} />
      {editing ? (
        <RoutineForm
          key={editing.id}
          agentId={agentId}
          agentName={agentName}
          routine={editing}
          open
          onOpenChange={(open) => !open && setEditing(null)}
        />
      ) : null}
      <DeleteRoutineDialog
        agentId={agentId}
        agentName={agentName}
        routine={deleting}
        onClose={() => setDeleting(null)}
        onDeleted={() => {
          setDeleting(null);
          setSelectedId(null);
        }}
      />
    </div>
  );
}

type RoutineDetailProps = {
  routine: Schedule;
  wakes: RunSummary[];
  guildId: string;
  agentId: string;
  onEdit: () => void;
  onDelete: () => void;
};

/** One line of a description list: what it states and its value. */
type Fact = { term: string; value: ReactNode };

type FactsProps = { items: Fact[] };

function Facts({ items }: FactsProps) {
  return (
    <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1.5 text-sm">
      {items.map(({ term, value }) => (
        <div key={term} className="contents">
          <dt className="text-muted">{term}</dt>
          <dd className="min-w-0">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

type RemovedInstanceResumeProps = { agentId: string; routine: Schedule };

/** A routine its instance's removal paused: it resumes once the operator picks an instance or Any. */
function RemovedInstanceResume({ agentId, routine }: RemovedInstanceResumeProps) {
  const instances = useAgentInstances(agentId).data?.instances ?? [];
  const setPaused = useSetSchedulePaused(agentId);
  const [pick, setPick] = useState("");
  const resume = () =>
    setPaused.mutate(
      { scheduleId: routine.id, paused: false, instanceId: pick === ANY_INSTANCE ? null : pick },
      {
        onError: (error) =>
          toast({
            kind: "error",
            title: "Couldn't resume the routine",
            description: error.message,
          }),
      },
    );
  return (
    <Banner
      tone="warning"
      title="Paused: its instance was removed — pick an instance or Any to resume"
    >
      <div className="flex flex-wrap items-center gap-2">
        <Select
          tone="paper"
          aria-label="Instance"
          className="w-44"
          placeholder="Pick an instance"
          value={pick}
          onValueChange={setPick}
          options={routineInstanceOptions(instances, null)}
        />
        <Button size="sm" disabled={!pick || setPaused.isPending} onClick={resume}>
          Resume
        </Button>
      </div>
    </Banner>
  );
}

/** One routine in full: its timing in words, its instruction, and its wake-ups so far. */
function RoutineDetail({ routine, wakes, guildId, agentId, onEdit, onDelete }: RoutineDetailProps) {
  const last = wakes[0];
  const links = useAgentLinks(agentId);
  return (
    <section
      aria-label={routine.description}
      className="flex flex-col gap-4 rounded-lg bg-surface p-4"
    >
      {routine.paused_reason === "instance_removed" ? (
        <RemovedInstanceResume key={routine.id} agentId={agentId} routine={routine} />
      ) : null}
      <div className="flex flex-col gap-1">
        <Markdown>{routine.description}</Markdown>
        <p className="text-sm text-fg-2">{routine.label}</p>
      </div>
      <Facts
        items={[
          {
            term: "Next wake",
            value: routine.paused
              ? "Paused"
              : routine.next_run_at
                ? messageTime(routine.next_run_at)
                : "—",
          },
          {
            term: "Last wake",
            value: last ? (
              <Link
                to="/guilds/$guildId/agents/$agentId"
                params={{ guildId, agentId }}
                search={{ run: last.id }}
                className="text-signal-t underline-offset-2 hover:underline"
              >
                {messageTime(last.created_at)}
              </Link>
            ) : routine.last_run_at ? (
              messageTime(routine.last_run_at)
            ) : (
              "Not yet"
            ),
          },
          { term: "Wake-ups", value: String(wakes.length) },
          { term: "Added", value: messageTime(routine.created_at) },
        ]}
      />
      <div className="flex flex-col gap-1.5">
        <span className="type-label text-muted">Instruction</span>
        <div className="rounded-md bg-paper px-3 py-2.5">
          <Markdown density="compact" {...links.preview}>
            {routine.instruction}
          </Markdown>
          {links.dialogs}
        </div>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" size="sm" onClick={onEdit}>
          <Icon icon={Pencil} size={14} />
          Edit routine
        </Button>
        <Button variant="danger" size="sm" onClick={onDelete}>
          <Icon icon={Trash2} size={14} />
          Delete routine
        </Button>
      </div>
    </section>
  );
}
