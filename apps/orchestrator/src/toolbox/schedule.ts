import { Type, type Static, type TSchema } from "typebox";
import { type ChangeActor, runActor } from "../lib/change-actor.js";
import { assertMatches } from "../lib/decode.js";
import { ScheduleError } from "../schedules/cron.js";
import { RoutineChangeInput, RoutineTimingInput, WakeWindowInput } from "../schedules/input.js";
import { formatScheduleStamp, timingText } from "../schedules/item.js";
import { scheduleChanges } from "../schedules/service.js";
import { rowTiming } from "../schedules/timing.js";
import type { JsonObject } from "../lib/json.js";
import { jsonArgument } from "./schema.js";
import type { ToolServices } from "./services.js";
import { nativeTool, type ToolInvocation, type ToolRun } from "./types.js";

export const SCHEDULE_TOOLS = [
  "schedule_create_cron",
  "schedule_create_window",
  "schedule_list",
  "schedule_update",
  "schedule_pause",
  "schedule_resume",
  "schedule_delete",
] as const;

function schedules(services: ToolServices, run: ToolRun) {
  if (run.run_kind !== "direct" && run.run_kind !== "group") {
    throw new ScheduleError("schedule tools are only available in chat");
  }
  if (services.schedules === null) {
    throw new ScheduleError("schedules are not available");
  }
  return services.schedules;
}

/** The run making the call, as the routine's change log names it. */
function routineActor(run: ToolRun, call: ToolInvocation): ChangeActor {
  return runActor({ runId: run.run_id, agentName: run.agent_name }, { id: call.id, name: call.name });
}

/** The arguments `values` name as `schema` describes them; a mismatch is a ScheduleError naming it. */
function routineArguments<T extends TSchema>(schema: T, values: JsonObject): Static<T> {
  assertMatches(schema, values, (problem) => new ScheduleError(problem));
  return values;
}

async function publish(services: ToolServices, run: ToolRun, action: string, scheduleId: string): Promise<void> {
  if (services.group_chat !== null && run.guild_id && services.group_chat.publish) {
    await services.group_chat.publish(run.guild_id, "agent.routines.changed", {
      agent_id: run.agent_id,
      action,
      schedule_id: scheduleId,
    });
  }
}

/** What a new routine says of itself: the label it is listed under, and what its wake-ups ask. */
const RoutineCopy = Type.Object({
  description: Type.String({ description: "Markdown description (up to 1200 characters) for the Routine tab and schedule_list" }),
  instruction: Type.String({ description: "Markdown (up to 6000 characters) for the Schedule wake-up user message" }),
});

async function createAndPublish(
  services: ToolServices,
  run: ToolRun,
  call: ToolInvocation<Static<typeof RoutineCopy>>,
  when: RoutineTimingInput,
): Promise<string> {
  const { description, instruction } = call.arguments;
  const row = await schedules(services, run).create(routineActor(run, call), run.agent_id, { when, description, instruction });
  await publish(services, run, "create", String(row.id));
  return `created ${row.id}  ${timingText(rowTiming(row))}\n${row.description}`;
}

const CRON_DESCRIPTION =
  "Create a repeating wake-up on a fixed UTC clock. Do not pass a window or random times; " +
  "use schedule_create_window for those. cron is a 5-field UTC expression " +
  "(minute hour day month weekday), for example '0 9 * * 1' or '*/30 * * * *'; consecutive " +
  "wake-ups must be at least 5 minutes apart. description is Markdown for the " +
  "Routine tab and schedule_list. instruction is Markdown (up to 6000 characters) stored on the schedule row " +
  "and passed on the Schedule wake-up user message.";

const WINDOW_DESCRIPTION =
  "Create a repeating wake-up at random times inside a daily local-time window. Do not pass " +
  "a cron; use schedule_create_cron for a fixed UTC clock. timezone is an IANA name such as " +
  "Europe/Paris; ask when you do not know it. start and end are 24-hour HH:MM local times; " +
  "end before start spans midnight. max_wakes is the most wake-ups per window; actual times " +
  "and gaps vary, and gaps are at least 5 minutes. description is Markdown for the " +
  "Routine tab and schedule_list. instruction is Markdown (up to 6000 characters) stored on the schedule row " +
  "and passed on the Schedule wake-up user message.";

/** The arguments of a call that names one routine: its id, as `schedule_list` shows it. */
const ScheduleId = Type.Object({ schedule_id: Type.String() });

/** A daily local-time window of random wake-ups, as the model is offered it; the schedules' input reads it. */
const WINDOW_FIELDS = {
  timezone: jsonArgument({ type: "string", description: "IANA name, e.g. Europe/Paris" }),
  start: jsonArgument({ type: "string", description: "HH:MM local time" }),
  end: jsonArgument({ type: "string", description: "HH:MM local time; earlier than start spans midnight" }),
  max_wakes: jsonArgument({ type: "integer", description: "most wake-ups per window; gaps are at least 5 minutes" }),
};

export const scheduleCreateCron = nativeTool({
  name: "schedule_create_cron",
  description: CRON_DESCRIPTION,
  parameters: Type.Object({
    cron: jsonArgument({
      type: "string",
      description: "5-field UTC expression: minute hour day month weekday, e.g. '0 9 * * 1'",
    }),
    ...RoutineCopy.properties,
  }),
  async handler(services, run, _hooks, call) {
    const when = routineArguments(RoutineTimingInput, { cron: call.arguments.cron });
    return createAndPublish(services, run, call, when);
  },
});

export const scheduleCreateWindow = nativeTool({
  name: "schedule_create_window",
  description: WINDOW_DESCRIPTION,
  parameters: Type.Object({ ...WINDOW_FIELDS, ...RoutineCopy.properties }),
  async handler(services, run, _hooks, call) {
    const { timezone, start, end, max_wakes } = call.arguments;
    const window = routineArguments(WakeWindowInput, { timezone, start, end, max_wakes });
    return createAndPublish(services, run, call, { window });
  },
});

export const scheduleList = nativeTool({
  name: "schedule_list",
  description: "List this agent's schedules, Markdown descriptions, " + "and when each fires next (UTC).",
  parameters: Type.Object({}),
  async handler(services, run) {
    return schedules(services, run).listForAgent(run.agent_id);
  },
});

const UPDATE_DESCRIPTION =
  "Change one of this agent's schedules by id from schedule_list: a new timing, description, " +
  "or instruction. Pass only what changes; the rest stays. Pass cron or window, not both; a " +
  "new timing on a running schedule plans the next wake-up from now. Pausing and resuming " +
  "use schedule_pause and schedule_resume.";

export const scheduleUpdate = nativeTool({
  name: "schedule_update",
  description: UPDATE_DESCRIPTION,
  parameters: Type.Object({
    schedule_id: Type.String(),
    cron: Type.Optional(
      jsonArgument({
        type: "string",
        description: "new 5-field UTC expression: minute hour day month weekday, e.g. '0 9 * * 1'",
      }),
    ),
    window: Type.Optional(
      jsonArgument({
        type: "object",
        description: "new random wake-ups inside a daily local-time window",
        properties: {
          timezone: { type: "string", description: "IANA name, e.g. Europe/Paris" },
          start: { type: "string", description: "HH:MM local time" },
          end: { type: "string", description: "HH:MM local time; earlier than start spans midnight" },
          max_wakes: {
            type: "integer",
            description: "most wake-ups per window; gaps are at least 5 minutes",
          },
        },
        required: ["timezone", "start", "end", "max_wakes"],
        additionalProperties: false,
      }),
    ),
    description: Type.Optional(
      jsonArgument({ type: "string", description: "new Markdown description (up to 1200 characters) for the Routine tab and schedule_list" }),
    ),
    instruction: Type.Optional(
      jsonArgument({ type: "string", description: "new Markdown (up to 6000 characters) for the Schedule wake-up user message" }),
    ),
  }),
  async handler(services, run, _hooks, call) {
    const { schedule_id: scheduleId, cron, window, description, instruction } = call.arguments;
    const row = await schedules(services, run).update(
      routineActor(run, call),
      run.agent_id,
      scheduleId,
      scheduleChanges(routineArguments(RoutineChangeInput, { cron, window, description, instruction })),
    );
    await publish(services, run, "edit", String(row.id));
    const next = row.paused ? "paused" : `next ${formatScheduleStamp(row.next_run_at)}`;
    return `updated ${row.id}  ${timingText(rowTiming(row))}  ${next}\n${row.description}`;
  },
});

export const schedulePause = nativeTool({
  name: "schedule_pause",
  description: "Pause a schedule so it stops firing. Resume later with schedule_resume.",
  parameters: ScheduleId,
  async handler(services, run, _hooks, call) {
    const row = await schedules(services, run).setPaused(routineActor(run, call), run.agent_id, call.arguments.schedule_id, true);
    await publish(services, run, "pause", String(row.id));
    return `paused ${row.id}`;
  },
});

export const scheduleResume = nativeTool({
  name: "schedule_resume",
  description: "Resume a paused schedule. The next fire is recomputed from now.",
  parameters: ScheduleId,
  async handler(services, run, _hooks, call) {
    const row = await schedules(services, run).setPaused(routineActor(run, call), run.agent_id, call.arguments.schedule_id, false);
    await publish(services, run, "resume", String(row.id));
    return `resumed ${row.id}  next ${formatScheduleStamp(row.next_run_at)}`;
  },
});

export const scheduleDelete = nativeTool({
  name: "schedule_delete",
  description: "Delete one of this agent's schedules by id from schedule_list.",
  parameters: ScheduleId,
  async handler(services, run, _hooks, call) {
    const row = await schedules(services, run).delete(routineActor(run, call), run.agent_id, call.arguments.schedule_id);
    await publish(services, run, "delete", String(row.id));
    return `deleted ${row.id}`;
  },
});
