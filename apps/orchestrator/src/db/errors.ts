export class AgentMessageLimitReached extends Error {
  limit: number;

  constructor(limit: number) {
    super(`group chat is waiting for a user message after ${limit} consecutive agent messages`);
    this.name = "AgentMessageLimitReached";
    this.limit = limit;
  }
}

export class GroupChatCleared extends Error {
  constructor(message = "group chat was cleared after this run started") {
    super(message);
    this.name = "GroupChatCleared";
  }
}

export class GroupReplyTargetMissing extends Error {
  seq: number;

  constructor(seq: number) {
    super(`message ${seq} not found in this guild`);
    this.name = "GroupReplyTargetMissing";
    this.seq = seq;
  }
}

/** A message names an objective its guild does not have. */
export class GroupObjectiveMissing extends Error {
  objectiveId: string;

  constructor(objectiveId: string) {
    super(`objective ${objectiveId} not found in this guild`);
    this.name = "GroupObjectiveMissing";
    this.objectiveId = objectiveId;
  }
}

export class LastGuildAdmin extends Error {
  constructor(message = "a guild needs at least one admin") {
    super(message);
    this.name = "LastGuildAdmin";
  }
}

// An organisation keeps an owner while it has other members or guilds.
export class LastOrgOwner extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LastOrgOwner";
  }
}

// Agents and operators share the guild's tag namespace, so a name can
// belong to only one of them within a guild.
export class GuildNameTaken extends Error {
  constructor(name: string, holder: "agent" | "operator") {
    super(`${name} is already ${holder === "agent" ? "an agent" : "an operator"} in this guild`);
    this.name = "GuildNameTaken";
  }
}

// A secret's name is its environment variable, unique in its organisation.
export class SecretNameTaken extends Error {
  secretName: string;

  constructor(name: string) {
    super(`${name} already exists in this organisation`);
    this.name = "SecretNameTaken";
    this.secretName = name;
  }
}

// A machine change or an agent placement the organisation's machines refuse: a full machine, a
// machine below an agent's minimum, a name already taken, a machine that still hosts agents.
export class MachineConflict extends Error {
  status: number;

  constructor(status: 409 | 422 | 404, message: string) {
    super(message);
    this.name = "MachineConflict";
    this.status = status;
  }
}

// A write whose RETURNING clause came back empty or violated a repository invariant.
export class RowMissing extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RowMissing";
  }
}

/** A run asked for an instance that is not ready, or not its agent's. */
export class InstanceNotReady extends Error {
  instanceId: string;

  constructor(instanceId: string) {
    super("no instance is ready");
    this.name = "InstanceNotReady";
    this.instanceId = instanceId;
  }
}

/** A routine occurrence that already has its run: another tick or process created it first. */
export class ScheduleOccurrenceTaken extends Error {
  constructor(scheduleId: string) {
    super(`schedule ${scheduleId} already has a run for this occurrence`);
    this.name = "ScheduleOccurrenceTaken";
  }
}
