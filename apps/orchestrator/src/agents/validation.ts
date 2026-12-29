import { normalizeAvatarColor, normalizeAvatarShape } from "../avatars/index.js";
import { harnessEffortsFor, isEffort } from "../coding/harness-models.js";
import {
  HARNESS_MODEL_RE,
  harnessOffMessage,
  isHarness,
  isHarnessOff,
} from "../coding/harnesses.js";
import { REPOSITORY_NAME_RE } from "../coding/repositories.js";
import { SECRET_NAME } from "../credentials/validate.js";
import {
  EFFORTS,
  HARNESSES,
  modelSourceOf,
  type AgentConfig,
  type Effort,
  type Harness,
  type ThinkingLevel,
} from "../db/schema/index.js";
import { isJsonObject, type JsonObject } from "../lib/json.js";
import { NAME_RE } from "../lib/names.js";
import { positiveInteger, positiveIntegerUpTo } from "../lib/numbers.js";
import { SETTING_LIMITS } from "../lib/setting-limits.js";
import { PROVIDERS, generatesMedia, mediaProviderOf, parseModelId, type MediaKind } from "../llm/providers.js";
import {
  AGENT_CONFIG_DEFAULTS,
  BROWSER_LANGUAGES,
  CONFIG_KEYS,
  MODEL_LOOP_SETTINGS,
  SECRET_ALIASES_MAX,
} from "./config.js";

export const FOCUS_MAX = 150;
export const WAKE_TRIGGERS_MAX = 500;

export class AgentValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentValidationError";
  }
}

export function validateAgentName(name: string): string {
  if (!NAME_RE.test(name)) {
    throw new AgentValidationError("name must match ^[a-z][a-z0-9-]{0,62}$");
  }
  if (name === "user") {
    throw new AgentValidationError("name 'user' is reserved");
  }
  return name;
}

export function validateFocus(focus: string | null | undefined): string {
  const text = (focus ?? "").trim();
  if (text.length > FOCUS_MAX) {
    throw new AgentValidationError(`focus must be at most ${FOCUS_MAX} characters`);
  }
  return text;
}

export function validateWakeTriggers(value: string | null | undefined): string {
  const text = (value ?? "").trim();
  if (text.length > WAKE_TRIGGERS_MAX) {
    throw new AgentValidationError(`wake_triggers must be at most ${WAKE_TRIGGERS_MAX} characters`);
  }
  return text;
}

export function validateAvatarShape(value: string | null | undefined): string {
  const shape = normalizeAvatarShape(value);
  if (shape === null) {
    throw new AgentValidationError(
      "avatar_shape must be 1-63 lowercase letters, digits, colons, or hyphens",
    );
  }
  return shape;
}

export function validateAvatarColor(value: string | null | undefined): string {
  const color = normalizeAvatarColor(value);
  if (color === null) {
    throw new AgentValidationError("avatar_color must be a 6-digit hex color");
  }
  return color;
}

const BROWSER_LANGUAGE_SET = new Set<string>(BROWSER_LANGUAGES);

export function validateBrowserLanguage(value: unknown): string {
  const text = (typeof value === "string" ? value : "").trim();
  if (BROWSER_LANGUAGE_SET.has(text)) {
    return text;
  }
  throw new AgentValidationError("browser_language must be a supported Chrome language");
}

const NONE_THINKING_ALIASES = new Set(["", "none", "off", "disabled"]);
const ACTIVE_THINKING_LEVELS: readonly ThinkingLevel[] = ["low", "medium", "high"];

export function validateThinkingLevel(value: unknown): ThinkingLevel {
  const text = (typeof value === "string" ? value : "").trim().toLowerCase();
  if (NONE_THINKING_ALIASES.has(text)) {
    return "none";
  }
  const level = ACTIVE_THINKING_LEVELS.find((item) => item === text);
  if (level !== undefined) {
    return level;
  }
  throw new AgentValidationError("thinking_level must be one of: none, low, medium, high");
}

function rejectUnknownOrMissingConfigKeys(filled: JsonObject): void {
  const extra = [...Object.keys(filled)].filter((key) => !CONFIG_KEYS.has(key)).sort();
  const missing = [...CONFIG_KEYS].filter((key) => !(key in filled)).sort();
  if (extra.length === 0 && missing.length === 0) {
    return;
  }
  const parts: string[] = [];
  if (missing.length > 0) {
    parts.push(`missing keys: ${missing.join(", ")}`);
  }
  if (extra.length > 0) {
    parts.push(`unknown keys: ${extra.join(", ")}`);
  }
  throw new AgentValidationError(parts.join("; "));
}

/**
 * A stored model id: `{provider}/{model}` with a provider core speaks to, or null for a
 * subscription agent; the catalog is not consulted.
 */
function requireModelId(value: unknown): string | null {
  if (value === null) {
    return null;
  }
  if (typeof value !== "string" || !value.trim()) {
    throw new AgentValidationError("model must be a non-empty string, or null for a subscription agent");
  }
  const model = value.trim();
  if (!parseModelId(model)) {
    throw new AgentValidationError(`unknown model provider: ${model}`);
  }
  return model;
}

function requireFiniteNumber(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new AgentValidationError(`${field} must be a number`);
  }
  return value;
}

function requirePositiveInteger(value: unknown, field: string): number {
  return positiveInteger(typeof value === "number" ? value : Number.NaN, (reason) => new AgentValidationError(`${field} ${reason}`));
}

function requireBooleanField(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") {
    throw new AgentValidationError(`${field} must be a boolean`);
  }
  return value;
}

/** The agent-optimized browser is a mode of the browser: an agent without one cannot turn it on. */
function rejectBrowserOptimizedWithoutBrowser(browserOptimized: boolean, browser: boolean): void {
  if (browserOptimized && !browser) {
    throw new AgentValidationError("browser_optimized requires browser");
  }
}
/**
 * The model the agent-optimized browser plans and reads with: with `browser_optimized` on, a
 * `{provider}/{model}` id of a provider core speaks to; with it
 * off, null or blank, read as null.
 */
function requireBrowserModel(value: unknown, browserOptimized: boolean): string | null {
  const model = typeof value === "string" ? value.trim() : value;
  if (!browserOptimized) {
    if (model === null || model === "") {
      return null;
    }
    throw new AgentValidationError("browser_model is only for the agent-optimized browser");
  }
  if (typeof model !== "string" || !parseModelId(model)) {
    throw new AgentValidationError(
      "browser_model must be a {provider}/{model} when browser_optimized is on",
    );
  }
  return model;
}

/**
 * The model the agent makes media of `kind` with: a `{provider}/{model}` id of a provider that
 * generates that kind, or null or blank, read as null, for an agent that makes none.
 */
function requireMediaModel(value: unknown, kind: MediaKind): string | null {
  const model = typeof value === "string" ? value.trim() : value;
  if (model === null || model === "") {
    return null;
  }
  if (typeof model !== "string" || mediaProviderOf(model, kind) === null) {
    const providers = PROVIDERS.filter((provider) => generatesMedia(provider, kind)).map((provider) => provider.id);
    throw new AgentValidationError(
      `${kind}_model must be a {provider}/{model} of a provider that generates ${kind}s: ${providers.join(", ")}`,
    );
  }
  return model;
}

function requireHarness(value: unknown): Harness | null {
  if (value === null) {
    return null;
  }
  if (!isHarness(value)) {
    throw new AgentValidationError(`harness must be one of: ${HARNESSES.join(", ")}`);
  }
  return value;
}

/**
 * An agent has one model source: a model on a key, or, without a model, a subscription on its
 * harness. An agent with a harness is a subscription agent.
 */
function rejectUnsoundModelSource(model: string | null, harness: Harness | null): void {
  if (model !== null && harness !== null) {
    throw new AgentValidationError("harness is for a subscription agent, which has no model");
  }
  if (model === null && harness === null) {
    throw new AgentValidationError("an agent without a model is a subscription agent: it needs a harness");
  }
}

/**
 * Whether the agent has scripting. A subscription agent has none, whatever its payload sets: its
 * harness runs commands and code with its own tools.
 */
function requireScripting(value: unknown, harness: Harness | null): boolean {
  const scripting = requireBooleanField(value, "scripting");
  return harness === null && scripting;
}

/** Refuses a model-loop setting a subscription agent's config gives a value other than its default. */
function rejectModelLoopSettings(config: AgentConfig): void {
  if (modelSourceOf(config).kind === "key") {
    return;
  }
  const set = MODEL_LOOP_SETTINGS.filter((key) => config[key] !== AGENT_CONFIG_DEFAULTS[key]);
  if (set.length > 0) {
    throw new AgentValidationError(
      `a subscription agent takes no ${set.join(", ")}: they set the model loop, which its harness replaces`,
    );
  }
}

/** The harness's model: null or blank for its subscription's default, else a model name for a set harness. */
function requireHarnessModel(value: unknown, harness: Harness | null): string | null {
  const model = typeof value === "string" ? value.trim() : value;
  if (model === null || model === "") {
    return null;
  }
  if (typeof model !== "string" || !HARNESS_MODEL_RE.test(model)) {
    throw new AgentValidationError(
      "harness_model must be a model name: up to 120 letters, digits, and . _ : / = , [ ] -",
    );
  }
  if (harness === null) {
    throw new AgentValidationError("harness_model needs a harness");
  }
  return model;
}

/** Why the harness does not run the model at an effort: it takes none, or other ones. */
function unofferedEffortMessage(harness: Harness, model: string | null): string {
  const efforts = harnessEffortsFor(harness, model);
  const named = model ?? "the default model";
  return efforts.length === 0
    ? `harness_effort: ${named} takes no effort on ${harness}`
    : `harness_effort must be one of ${efforts.join(", ")} for ${named}`;
}

/** The harness's effort: null or blank for the harness's default, else one the model runs at. */
function requireHarnessEffort(value: unknown, harness: Harness | null, model: string | null): Effort | null {
  const effort = typeof value === "string" ? value.trim() : value;
  if (effort === null || effort === "") {
    return null;
  }
  if (!isEffort(effort)) {
    throw new AgentValidationError(`harness_effort must be one of: ${EFFORTS.join(", ")}`);
  }
  if (harness === null) {
    throw new AgentValidationError("harness_effort needs a harness");
  }
  if (!harnessEffortsFor(harness, model).includes(effort)) {
    throw new AgentValidationError(unofferedEffortMessage(harness, model));
  }
  return effort;
}

function requireAliasEntry(alias: string, source: unknown): string {
  if (!SECRET_NAME.test(alias) || typeof source !== "string" || !SECRET_NAME.test(source)) {
    throw new AgentValidationError("secret_aliases maps environment variable names to secret names");
  }
  if (source === alias) {
    throw new AgentValidationError(`secret_aliases: ${alias} must name another secret`);
  }
  return source;
}

/** The agent's secret aliases: a map of variable names to secret names, at most `SECRET_ALIASES_MAX`. */
function requireSecretAliases(value: unknown): AgentConfig["secret_aliases"] {
  if (!isJsonObject(value)) {
    throw new AgentValidationError("secret_aliases must be an object");
  }
  const entries = Object.entries(value);
  if (entries.length > SECRET_ALIASES_MAX) {
    throw new AgentValidationError(`secret_aliases holds at most ${SECRET_ALIASES_MAX} entries`);
  }
  return Object.fromEntries(entries.map(([alias, source]) => [alias, requireAliasEntry(alias, source)]));
}

/** Whether a value is secret aliases an agent's config takes, as `validateAgentConfig` checks them. */
export function isValidSecretAliases(value: unknown): value is AgentConfig["secret_aliases"] {
  try {
    requireSecretAliases(value);
    return true;
  } catch (error) {
    if (error instanceof AgentValidationError) {
      return false;
    }
    throw error;
  }
}

/** A config's list of repository names at `field`, each once; anything else is refused. */
function requireRepositoryNames(value: unknown, field: string): string[] {
  if (!Array.isArray(value)) {
    throw new AgentValidationError(`${field} must be a list of repository names`);
  }
  const names: string[] = [];
  for (const name of value) {
    if (typeof name !== "string" || !REPOSITORY_NAME_RE.test(name)) {
      throw new AgentValidationError(`${field}: ${String(name)} is not a repository name`);
    }
    if (names.includes(name)) {
      throw new AgentValidationError(`${field}: ${name} is listed twice`);
    }
    names.push(name);
  }
  return names;
}

/** The repositories an agent works on: a list of repository names, each once. */
function requireRepositories(value: unknown): AgentConfig["repositories"] {
  return requireRepositoryNames(value, "repositories");
}

/** The repositories an agent only reads: a list of names of its `repositories`, each once. */
function requireReadOnlyRepositories(
  value: unknown,
  repositories: AgentConfig["repositories"],
): AgentConfig["read_only_repositories"] {
  const names = requireRepositoryNames(value, "read_only_repositories");
  const unpicked = names.filter((name) => !repositories.includes(name));
  if (unpicked.length) {
    throw new AgentValidationError(
      `read_only_repositories: ${unpicked.join(", ")} must also be in repositories`,
    );
  }
  return names;
}

/** Whether a value is repositories an agent's config takes, as `validateAgentConfig` checks them. */
export function isValidRepositoryList(value: unknown): value is AgentConfig["repositories"] {
  try {
    requireRepositories(value);
    return true;
  } catch (error) {
    if (error instanceof AgentValidationError) {
      return false;
    }
    throw error;
  }
}

/** Whether a value is read-only repositories a config with `repositories` takes, as `validateAgentConfig` checks them. */
export function isValidReadOnlyRepositoryList(
  value: unknown,
  repositories: AgentConfig["repositories"],
): value is AgentConfig["read_only_repositories"] {
  try {
    requireReadOnlyRepositories(value, repositories);
    return true;
  } catch (error) {
    if (error instanceof AgentValidationError) {
      return false;
    }
    throw error;
  }
}

/**
 * Refuses a config whose repositories name one outside `usable`, the repositories the agent can
 * use, naming each. One the agent's `previous` config already lists stays when the agent can no
 * longer use it; its turns fail at start until it is unpicked.
 */
export function assertUsableRepositories(
  config: AgentConfig,
  usable: readonly string[],
  previous?: AgentConfig,
): void {
  const kept = new Set(previous?.repositories ?? []);
  const outside = config.repositories.filter((name) => !usable.includes(name) && !kept.has(name));
  if (outside.length) {
    throw new AgentValidationError(
      `repositories: the agent cannot use ${outside.join(", ")}: add it to the guild's Repositories first`,
    );
  }
}

/** A harness the box turns off cannot be picked; an agent already on it keeps it until it picks another. */
function assertHarnessPickable(harness: Harness, previous?: AgentConfig): void {
  if (isHarnessOff(harness) && previous?.harness !== harness) {
    throw new AgentValidationError(harnessOffMessage(harness));
  }
}

/**
 * A subscription agent needs a harness the box does not turn off: every create, and every switch
 * to that harness, is refused on one it does. An agent already on the harness keeps it.
 */
export function assertSubscriptionAgent(config: AgentConfig, previous?: AgentConfig): void {
  if (modelSourceOf(config).kind === "key" || config.harness === null) {
    return;
  }
  assertHarnessPickable(config.harness, previous);
}

/** A request's or a recipe's config payload as an object; an absent one is empty, anything else is refused. */
function configPayload(payload: unknown): JsonObject {
  if (payload === undefined || payload === null) {
    return {};
  }
  if (!isJsonObject(payload)) {
    throw new AgentValidationError("config must be an object");
  }
  return payload;
}

/**
 * An agent's config from a payload's settings: every key the payload leaves out takes its
 * default, then each value is checked. A payload without a model key, with a key that is
 * not a setting, with a value a setting does not take, or with a model source that does not hold
 * is refused with `AgentValidationError`.
 */
function agentConfigFrom(settings: JsonObject): AgentConfig {
  const filled: JsonObject = { ...AGENT_CONFIG_DEFAULTS, ...settings };
  rejectUnknownOrMissingConfigKeys(filled);
  const model = requireModelId(filled.model);
  const browser = requireBooleanField(filled.browser, "browser");
  const browserOptimized = requireBooleanField(filled.browser_optimized, "browser_optimized");
  rejectBrowserOptimizedWithoutBrowser(browserOptimized, browser);
  const harness = requireHarness(filled.harness);
  rejectUnsoundModelSource(model, harness);
  const harnessModel = requireHarnessModel(filled.harness_model, harness);
  const repositories = requireRepositories(filled.repositories);
  const config: AgentConfig = {
    model,
    temperature: requireFiniteNumber(filled.temperature, "temperature"),
    max_tokens: requirePositiveInteger(filled.max_tokens, "max_tokens"),
    max_steps: requirePositiveInteger(filled.max_steps, "max_steps"),
    max_tool_calls: requirePositiveInteger(filled.max_tool_calls, "max_tool_calls"),
    max_input_tokens: requirePositiveInteger(filled.max_input_tokens, "max_input_tokens"),
    max_wake_ups: requirePositiveInteger(filled.max_wake_ups, "max_wake_ups"),
    max_turn_minutes: requirePositiveInteger(filled.max_turn_minutes, "max_turn_minutes"),
    keep_tool_result_generations:
      filled.keep_tool_result_generations === null
        ? null
        : requirePositiveInteger(filled.keep_tool_result_generations, "keep_tool_result_generations"),
    max_scripts: requirePositiveInteger(filled.max_scripts, "max_scripts"),
    max_workspace_mib: requirePositiveInteger(filled.max_workspace_mib, "max_workspace_mib"),
    browser,
    browser_language: validateBrowserLanguage(filled.browser_language),
    browser_optimized: browserOptimized,
    browser_model: requireBrowserModel(filled.browser_model, browserOptimized),
    image_model: requireMediaModel(filled.image_model, "image"),
    video_model: requireMediaModel(filled.video_model, "video"),
    max_video_seconds: requirePositiveInteger(filled.max_video_seconds, "max_video_seconds"),
    harness,
    harness_model: harnessModel,
    harness_effort: requireHarnessEffort(filled.harness_effort, harness, harnessModel),
    repositories,
    read_only_repositories: requireReadOnlyRepositories(filled.read_only_repositories, repositories),
    secret_aliases: requireSecretAliases(filled.secret_aliases),
    scripting: requireScripting(filled.scripting, harness),
    memory: requireBooleanField(filled.memory, "memory"),
    thinking_level: validateThinkingLevel(filled.thinking_level),
  };
  rejectModelLoopSettings(config);
  return config;
}

/**
 * An agent's config from a payload (a request's, a recipe role's, or the one an agent stores),
 * whatever the size of its numbers, so an agent runs on the config it has:
 * every setting it leaves out takes its default, then each value is checked. An absent payload is
 * empty; a payload that is not an object, has no model, has a key that is not a setting, or has a
 * value a setting does not take is refused with `AgentValidationError`.
 */
export function validateAgentConfig(payload: unknown): AgentConfig {
  return agentConfigFrom(configPayload(payload));
}

/** The config to store from a payload: one `validateAgentConfig` takes, each number within its limit. */
export function validateAgentConfigToStore(payload: unknown): AgentConfig {
  const config = validateAgentConfig(payload);
  const refuse = (reason: string) => new AgentValidationError(`max_workspace_mib ${reason}`);
  return {
    ...config,
    max_workspace_mib: positiveIntegerUpTo(SETTING_LIMITS.agentMaxWorkspaceMib, config.max_workspace_mib, refuse),
  };
}
