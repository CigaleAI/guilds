import assert from "node:assert/strict";
import { test } from "node:test";
import { secretPayload, validateSecretName } from "../../src/credentials/validate.js";
import {
  CONFIG_KEYS,
  DEFAULT_MAX_INPUT_TOKENS,
  DEFAULT_MAX_SCRIPTS,
  DEFAULT_MAX_WORKSPACE_MIB,
  DEFAULT_MAX_TOOL_CALLS,
  DEFAULT_MAX_TURN_MINUTES,
  DEFAULT_MAX_WAKE_UPS,
  DEFAULT_MAX_STEPS,
  DEFAULT_MAX_TOKENS,
  DEFAULT_TEMPERATURE,
} from "../../src/agents/config.js";
import {
  AgentValidationError,
  assertUsableRepositories,
  assertSubscriptionAgent,
  isValidSecretAliases,
  validateAgentConfig,
  validateThinkingLevel,
  validateAvatarColor,
  validateAvatarShape,
  validateFocus,
  validateAgentName,
  validateWakeTriggers,
} from "../../src/agents/validation.js";
import { installHarnessesOff } from "../../src/coding/harnesses.js";
import type { GuildOperatorRow, GuildRow } from "../../src/db/guilds.js";
import { canSeeGuild, guildRole } from "../../src/guilds/operators.js";
import {
  GuildValidationError,
  validateGuildOperatorRole,
  validateAbout,
  validateGuildDescription,
  validateGuildTextPatch,
  validateGitAuthorEmail,
  validateGuildName,
  validateKeepToolResultGenerations,
  validateMaxAgents,
  validateRoutinesEnabled,
  validateVisibility,
} from "../../src/guilds/validation.js";

const VALID_CONFIG = {
  model: "openrouter/openai/gpt-5.6-luna",
  temperature: 1.0,
  max_tokens: 8192,
  max_steps: 30,
  max_tool_calls: 50,
  max_input_tokens: 100000,
  browser: false,
};

test("names match spec", () => {
  assert.equal(validateAgentName("researcher"), "researcher");
  assert.equal(validateGuildName("research"), "research");
  assert.throws(() => validateAgentName("Research"), AgentValidationError);
  assert.throws(() => validateAgentName("user"), /reserved/);
  assert.throws(() => validateGuildName("Research"), GuildValidationError);
});

test("about and focus are optional and capped", () => {
  assert.equal(validateAbout(null), "");
  assert.equal(validateAbout("  weekly synthesis  "), "weekly synthesis");
  assert.equal(validateFocus(null), "");
  assert.equal(validateFocus("  papers  "), "papers");
  assert.equal(validateFocus("x".repeat(150)).length, 150);
  assert.throws(() => validateAbout("x".repeat(201)), /200/);
  assert.throws(() => validateFocus("x".repeat(151)), /150/);
});

test("wake triggers are optional and capped", () => {
  assert.equal(validateWakeTriggers(undefined), "");
  assert.equal(validateWakeTriggers("  a new paper is shared  "), "a new paper is shared");
  assert.equal(validateWakeTriggers("x".repeat(500)).length, 500);
  assert.throws(() => validateWakeTriggers("x".repeat(501)), /wake_triggers must be at most 500/);
});

test("description is optional and capped", () => {
  assert.equal(validateGuildDescription(null), "");
  assert.equal(validateGuildDescription("  longer brief  "), "longer brief");
  assert.throws(() => validateGuildDescription("x".repeat(8001)), /8000/);
});

test("git_author_email is optional, a single address, and not .invalid", () => {
  assert.equal(validateGitAuthorEmail(null), "");
  assert.equal(validateGitAuthorEmail(""), "");
  assert.equal(validateGitAuthorEmail("  dev@example.com  "), "dev@example.com");
  assert.throws(() => validateGitAuthorEmail(1), /must be a string/);
  assert.throws(() => validateGitAuthorEmail("not-an-email"), /single email address/);
  assert.throws(() => validateGitAuthorEmail("a@b@c.com"), /single email address/);
  assert.throws(() => validateGitAuthorEmail("dev@localhost"), /single email address/);
  assert.throws(() => validateGitAuthorEmail("dev@example.invalid"), /\.invalid/);
  assert.throws(() => validateGitAuthorEmail("a_1@agents.guilds.invalid"), /\.invalid/);
  assert.throws(() => validateGitAuthorEmail(`${"a".repeat(250)}@b.co`), /254/);
});

test("max_agents is a positive integer", () => {
  assert.equal(validateMaxAgents(5), 5);
  assert.equal(validateMaxAgents("12"), 12);
  assert.throws(() => validateMaxAgents(0), /max_agents/);
  assert.throws(() => validateMaxAgents(1.5), /max_agents/);
});

test("a guild's keep_tool_result_generations is a positive whole number", () => {
  assert.equal(validateKeepToolResultGenerations(1), 1);
  assert.equal(validateKeepToolResultGenerations(4), 4);
  assert.equal(validateKeepToolResultGenerations(2147483647), 2147483647);
  assert.throws(
    () => validateKeepToolResultGenerations(3_000_000_000),
    /keep_tool_result_generations must be at most 2147483647/,
  );
  for (const refused of [0, -1, 1.5, "2", null]) {
    assert.throws(
      () => validateKeepToolResultGenerations(refused),
      /keep_tool_result_generations must be a positive integer/,
    );
  }
});

test("guild routines switch is a boolean", () => {
  assert.equal(validateRoutinesEnabled(true), true);
  assert.equal(validateRoutinesEnabled(false), false);
  assert.throws(() => validateRoutinesEnabled("false"), /routines_enabled must be a boolean/);
});

test("guild visibility defaults to org and rejects unknown", () => {
  assert.equal(validateVisibility(undefined), "org");
  assert.equal(validateVisibility("private"), "private");
  assert.throws(() => validateVisibility("secret"), /visibility must be/);
});

test("guild text patch validates only the fields it sets", () => {
  assert.deepEqual(validateGuildTextPatch({}), {});
  assert.deepEqual(validateGuildTextPatch({ about: "  weekly  " }), { about: "weekly" });
  assert.deepEqual(validateGuildTextPatch({ description: "  brief  " }), { description: "brief" });
  assert.deepEqual(validateGuildTextPatch({ about: "", description: " both " }), { about: "", description: "both" });
});

test("guild text patch refuses the about before the description", () => {
  assert.throws(
    () => validateGuildTextPatch({ about: "x".repeat(201), description: "x".repeat(8001) }),
    /about must be at most 200/,
  );
  assert.throws(() => validateGuildTextPatch({ description: "x".repeat(8001) }), /description must be at most 8000/);
});

test("private guilds are visible only to their operators", () => {
  const operators: GuildOperatorRow[] = [
    { user_id: "user_admin", name: "ada", role: "admin" },
    { user_id: "user_op", name: "otto", role: "operator" },
  ];
  assert.equal(canSeeGuild({ visibility: "org", operators: [] }, "user_other"), true);
  assert.equal(canSeeGuild({ visibility: "private", operators }, "user_admin"), true);
  assert.equal(canSeeGuild({ visibility: "private", operators }, "user_op"), true);
  assert.equal(canSeeGuild({ visibility: "private", operators }, "user_other"), false);
});

test("guild roles come from the operators on the row", () => {
  const guild: Pick<GuildRow, "operators"> = { operators: [{ user_id: "user_admin", name: "ada", role: "admin" }] };
  assert.equal(guildRole(guild, "user_admin"), "admin");
  assert.equal(guildRole(guild, "user_other"), null);
  assert.equal(validateGuildOperatorRole("operator"), "operator");
  assert.throws(() => validateGuildOperatorRole("owner"), /role must be admin or operator/);
});

test("avatar defaults and rejects unknown", () => {
  assert.equal(validateAvatarShape(null), "teardrop");
  assert.equal(validateAvatarShape("  Star  "), "star");
  assert.equal(validateAvatarShape("clay-7k2m9p"), "clay-7k2m9p");
  assert.equal(validateAvatarShape("critters:bell-123"), "critters:bell-123");
  assert.equal(validateAvatarShape("cameo:profile"), "cameo:profile");
  assert.equal(validateAvatarShape("pixelbot:99"), "pixelbot:99");
  assert.equal(validateAvatarShape("cutouts:paper-1"), "cutouts:paper-1");
  assert.equal(validateAvatarShape("voxel-bot:cube-9"), "voxel-bot:cube-9");
  assert.equal(validateAvatarShape("bottts-neutral:sparky"), "bottts-neutral:sparky");
  assert.equal(validateAvatarColor(null), "#7c5cff");
  assert.equal(validateAvatarColor("  #FF4D8D  "), "#ff4d8d");
  assert.throws(() => validateAvatarShape("no spaces"), /avatar_shape/);
  assert.throws(() => validateAvatarShape("x".repeat(64)), /avatar_shape/);
  assert.throws(() => validateAvatarColor("#fff"), /hex/);
  assert.throws(() => validateAvatarColor("red"), /hex/);
});

test("config requires a model with a provider prefix, whatever the catalog lists", () => {
  assert.equal(validateAgentConfig(VALID_CONFIG).model, "openrouter/openai/gpt-5.6-luna");
  assert.equal(validateAgentConfig({ ...VALID_CONFIG, model: "openai/gpt-4o" }).model, "openai/gpt-4o");
  assert.equal(validateAgentConfig({ ...VALID_CONFIG, model: "local/qwen3-8b" }).model, "local/qwen3-8b");
  assert.equal(validateAgentConfig({ ...VALID_CONFIG, model: "anthropic/claude-opus-5-5" }).model, "anthropic/claude-opus-5-5");
  assert.throws(() => validateAgentConfig({ ...VALID_CONFIG, model: "acme/model" }), /unknown model provider/);
  assert.throws(() => validateAgentConfig({ ...VALID_CONFIG, model: "openrouter/" }), /unknown model provider/);
  assert.throws(() => validateAgentConfig({ ...VALID_CONFIG, model: "gpt-4o" }), /unknown model provider/);
  assert.throws(() => validateAgentConfig({ model: "" }), /non-empty/);
  assert.throws(() => validateAgentConfig({ ...VALID_CONFIG, model: "kimi/kimi-for-coding" }), /unknown model provider/);
});

test("config defaults missing generation keys", () => {
  const filled = validateAgentConfig({
    model: "openrouter/openai/gpt-5.6-luna",
    browser: true,
  });
  assert.equal(filled.temperature, DEFAULT_TEMPERATURE);
  assert.equal(filled.max_tokens, DEFAULT_MAX_TOKENS);
  assert.equal(filled.max_steps, DEFAULT_MAX_STEPS);
  assert.equal(filled.browser, true);
});

test("config keeps explicit generation limits", () => {
  const filled = validateAgentConfig({
    ...VALID_CONFIG,
    temperature: 0,
    max_tokens: 32,
    max_steps: 7,
  });
  assert.equal(filled.temperature, 0);
  assert.equal(filled.max_tokens, 32);
  assert.equal(filled.max_steps, 7);
});

test("config rejects legacy tool keys", () => {
  assert.throws(
    () => validateAgentConfig({ ...VALID_CONFIG, tools: ["bash"], secrets: [] }),
    /unknown keys/,
  );
});

test("config requires browser boolean", () => {
  assert.equal(validateAgentConfig(VALID_CONFIG).browser, false);
  assert.equal(validateAgentConfig({ ...VALID_CONFIG, browser: true }).browser, true);
  assert.throws(
    () => validateAgentConfig({ ...VALID_CONFIG, browser: "yes" }),
    /browser must be a boolean/,
  );
  const without = { ...VALID_CONFIG } as Record<string, unknown>;
  delete without.browser;
  assert.equal(validateAgentConfig(without).browser, false, "a missing flag is off");
});

test("an agent config has no box: box, cpu, and memory_mib are unknown keys", () => {
  const model = VALID_CONFIG.model;
  for (const key of ["box", "cpu", "memory_mib"]) {
    assert.equal(CONFIG_KEYS.has(key), false, key);
  }
  assert.equal(CONFIG_KEYS.size, 27);
  assert.throws(() => validateAgentConfig({ model, box: "standard" }), /unknown keys: box/);
  assert.throws(() => validateAgentConfig({ model, cpu: 2, memory_mib: 3072 }), /unknown keys: cpu, memory_mib/);
  assert.equal("box" in validateAgentConfig({ model }), false);
});

test("a config that leaves out the flags has no browser, no harness, and no secret aliases", () => {
  const config = validateAgentConfig({ model: VALID_CONFIG.model });
  assert.equal(config.browser, false);
  assert.equal(config.harness, null);
  assert.equal(config.harness_model, null);
  assert.equal(config.harness_effort, null);
  assert.deepEqual(config.secret_aliases, {});
});

test("a config that leaves out every setting but its model takes every default", () => {
  const model = VALID_CONFIG.model;
  assert.deepEqual(validateAgentConfig({ model }), {
    model,
    temperature: DEFAULT_TEMPERATURE,
    max_tokens: DEFAULT_MAX_TOKENS,
    max_steps: DEFAULT_MAX_STEPS,
    max_tool_calls: DEFAULT_MAX_TOOL_CALLS,
    max_input_tokens: DEFAULT_MAX_INPUT_TOKENS,
    max_wake_ups: DEFAULT_MAX_WAKE_UPS,
    max_turn_minutes: DEFAULT_MAX_TURN_MINUTES,
    keep_tool_result_generations: null,
    max_scripts: DEFAULT_MAX_SCRIPTS,
    max_workspace_mib: DEFAULT_MAX_WORKSPACE_MIB,
    browser: false,
    browser_language: "en-US",
    browser_optimized: false,
    browser_model: null,
    image_model: null,
    video_model: null,
    max_video_seconds: 8,
    harness: null,
    harness_model: null,
    harness_effort: null,
    repositories: [],
    read_only_repositories: [],
    secret_aliases: {},
    scripting: true,
    memory: true,
    thinking_level: "none",
  });
});

test("a config without a model is refused, naming the missing key", () => {
  assert.throws(() => validateAgentConfig({}), /missing keys: model/);
  assert.throws(() => validateAgentConfig({ extra: 1 }), /missing keys: model; unknown keys: extra/);
});

test("a config with coding is refused as an unknown key", () => {
  assert.throws(() => validateAgentConfig({ model: VALID_CONFIG.model, coding: true }), /unknown keys: coding/);
  assert.throws(() => validateAgentConfig({ model: null, harness: "codex", coding: false }), /unknown keys: coding/);
});

test("harness is one of the coding harnesses, and only a subscription agent has one", () => {
  const model = VALID_CONFIG.model;
  assert.equal(validateAgentConfig({ model }).harness, null);
  assert.equal(validateAgentConfig({ model: null, harness: "codex" }).harness, "codex");
  assert.throws(() => validateAgentConfig({ model: null, harness: "opencode" }), /harness must be one of/);
  assert.throws(() => validateAgentConfig({ model, harness: "cursor" }), /harness is for a subscription agent, which has no model/);
});

test("a subscription agent has no scripting, whatever its payload sets; an agent on a key keeps what it sets", () => {
  const subscription = { model: null, harness: "codex" };
  assert.equal(validateAgentConfig(subscription).scripting, false);
  assert.equal(validateAgentConfig({ ...subscription, scripting: true }).scripting, false);
  assert.throws(() => validateAgentConfig({ ...subscription, scripting: "yes" }), /scripting must be a boolean/);
  assert.equal(validateAgentConfig({ model: "openrouter/a/b" }).scripting, true);
  assert.equal(validateAgentConfig({ model: "openrouter/a/b", scripting: false }).scripting, false);
});

test("an agent without a model is a subscription agent on its harness, any of the four", () => {
  const subscription = validateAgentConfig({ model: null, harness: "codex", harness_model: "gpt-6-luna", harness_effort: "high" });
  assert.equal(subscription.model, null);
  assert.equal(subscription.harness, "codex");
  assert.equal(subscription.harness_model, "gpt-6-luna");
  assert.equal(subscription.harness_effort, "high");
  assert.equal(validateAgentConfig({ model: null, harness: "claude-code" }).harness, "claude-code");
  assert.throws(() => validateAgentConfig({ model: null }), /an agent without a model is a subscription agent: it needs a harness/);
  assert.equal(validateAgentConfig({ model: null, harness: "cursor" }).harness, "cursor");
  assert.equal(validateAgentConfig({ model: null, harness: "antigravity", repositories: ["app"] }).harness, "antigravity");
  assert.throws(() => validateAgentConfig({ model: "  " }), /model must be a non-empty string, or null for a subscription agent/);
  assert.throws(() => validateAgentConfig({ harness: "codex" }), /missing keys: model/);
});

test("a subscription agent takes none of the model loop's settings but their defaults", () => {
  const subscription = { model: null, harness: "claude-code" };
  const defaults = { temperature: 1, thinking_level: "none", max_tokens: 8192, max_input_tokens: 100_000, keep_tool_result_generations: null };
  assert.doesNotThrow(() => validateAgentConfig({ ...subscription, ...defaults }));
  assert.doesNotThrow(() => validateAgentConfig({ ...subscription, max_steps: 5, max_tool_calls: 5, max_wake_ups: 2 }));
  const refused: Array<[string, number | string]> = [
    ["temperature", 0.2],
    ["thinking_level", "high"],
    ["max_tokens", 1000],
    ["max_input_tokens", 5000],
    ["keep_tool_result_generations", 3],
  ];
  for (const [key, value] of refused) {
    assert.throws(
      () => validateAgentConfig({ ...subscription, [key]: value }),
      new RegExp(`a subscription agent takes no ${key}: they set the model loop, which its harness replaces`),
    );
  }
  assert.throws(
    () => validateAgentConfig({ ...subscription, temperature: 0, max_tokens: 10 }),
    /a subscription agent takes no temperature, max_tokens:/,
  );
  assert.equal(validateAgentConfig({ model: VALID_CONFIG.model, temperature: 0.2, thinking_level: "high" }).temperature, 0.2);
});

test("a subscription agent is created or switched to on a harness the box does not turn off", () => {
  const subscription = validateAgentConfig({ model: null, harness: "codex" });
  const keyed = validateAgentConfig({ model: VALID_CONFIG.model });
  try {
    assert.doesNotThrow(() => assertSubscriptionAgent(subscription));
    assert.doesNotThrow(() => assertSubscriptionAgent(subscription, keyed));
    assert.doesNotThrow(() => assertSubscriptionAgent(keyed));
    installHarnessesOff(["codex"]);
    assert.throws(() => assertSubscriptionAgent(subscription), /Codex is turned off on this box/);
    assert.throws(() => assertSubscriptionAgent(subscription, keyed), /Codex is turned off on this box/);
    assert.doesNotThrow(() => assertSubscriptionAgent(subscription, subscription), "an agent on the harness keeps it");
    assert.doesNotThrow(() => assertSubscriptionAgent({ ...subscription, harness: null }), "a config without a harness is no subscription to offer");
  } finally {
    installHarnessesOff([]);
  }
});

test("a subscription agent on any harness is created and updated with or without a repository", () => {
  for (const harness of ["claude-code", "codex", "cursor", "antigravity"] as const) {
    const working = validateAgentConfig({ model: null, harness, repositories: ["app"] });
    assert.doesNotThrow(() => assertSubscriptionAgent(working));
    assert.doesNotThrow(() => assertSubscriptionAgent({ ...working, repositories: [] }), "a create without one");
    assert.doesNotThrow(() => assertSubscriptionAgent({ ...working, repositories: [] }, working), "an update that removes the last one");
  }
});

test("harness_model is a model name for a set harness; blank or missing leaves the subscription's default", () => {
  const coder = { model: null, harness: "claude-code" };
  assert.equal(validateAgentConfig(coder).harness_model, null);
  assert.equal(validateAgentConfig({ ...coder, harness_model: "  " }).harness_model, null);
  assert.equal(validateAgentConfig({ ...coder, harness_model: " opus " }).harness_model, "opus");
  assert.equal(
    validateAgentConfig({ ...coder, harness_model: "claude-opus-4-8[context=1m,effort=high]" }).harness_model,
    "claude-opus-4-8[context=1m,effort=high]",
  );
  assert.throws(() => validateAgentConfig({ ...coder, harness_model: "--dangerous" }), /harness_model must be a model name/);
  assert.throws(() => validateAgentConfig({ ...coder, harness_model: "opus; rm -rf /" }), /harness_model must be a model name/);
  assert.throws(() => validateAgentConfig({ ...coder, harness_model: 4 }), /harness_model must be a model name/);
  assert.throws(() => validateAgentConfig({ ...coder, harness_model: "x".repeat(121) }), /harness_model must be a model name/);
  assert.throws(() => validateAgentConfig({ model: VALID_CONFIG.model, harness_model: "opus" }), /harness_model needs a harness/);
});

test("harness_effort is one its model runs at; blank or missing leaves the harness's default", () => {
  const coder = { model: null, harness: "codex", harness_model: "gpt-6-luna" };
  assert.equal(validateAgentConfig(coder).harness_effort, null);
  assert.equal(validateAgentConfig({ ...coder, harness_effort: "  " }).harness_effort, null);
  assert.equal(validateAgentConfig({ ...coder, harness_effort: " high " }).harness_effort, "high");
  assert.equal(validateAgentConfig({ ...coder, harness_model: "gpt-6.1-terra", harness_effort: "ultra" }).harness_effort, "ultra");
  assert.throws(() => validateAgentConfig({ ...coder, harness_effort: "ultra" }), /one of low, medium, high, xhigh, max for gpt-6-luna/);
  assert.throws(() => validateAgentConfig({ ...coder, harness_effort: "turbo" }), /harness_effort must be one of: none,/);
  assert.throws(() => validateAgentConfig({ ...coder, harness_effort: 3 }), /harness_effort must be one of: none,/);
  assert.throws(() => validateAgentConfig({ model: VALID_CONFIG.model, harness_effort: "high" }), /harness_effort needs a harness/);
});

test("harness_effort on the default model or a custom one is any effort the harness takes", () => {
  const claude = { model: null, harness: "claude-code" };
  assert.equal(validateAgentConfig({ ...claude, harness_effort: "max" }).harness_effort, "max");
  assert.throws(() => validateAgentConfig({ ...claude, harness_effort: "none" }), /for the default model/);
  const codex = { model: null, harness: "codex", harness_model: "gpt-5-codex" };
  assert.equal(validateAgentConfig({ ...codex, harness_effort: "minimal" }).harness_effort, "minimal");
});

test("a Cursor agent's effort is one its listed model is named for; others carry it in the name", () => {
  const cursor = { model: null, harness: "cursor", repositories: ["app"] };
  assert.equal(validateAgentConfig({ ...cursor, harness_model: "gpt-5.6-sol", harness_effort: "none" }).harness_effort, "none");
  assert.throws(() => validateAgentConfig({ ...cursor, harness_model: "grok-4.7", harness_effort: "max" }), /one of low, medium, high, xhigh for grok-4.7/);
  assert.throws(() => validateAgentConfig({ ...cursor, harness_model: "composer-2.5", harness_effort: "low" }), /composer-2.5 takes no effort on cursor/);
  assert.throws(() => validateAgentConfig({ ...cursor, harness_effort: "low" }), /the default model takes no effort on cursor/);
});

test("secret_aliases maps variable names to other secrets' names, at most 32 of them", () => {
  const model = VALID_CONFIG.model;
  assert.deepEqual(validateAgentConfig({ model }).secret_aliases, {});
  const aliased = validateAgentConfig({ model, secret_aliases: { CLAUDE_CODE_OAUTH_TOKEN: "BOB_TOKEN", GH_PAT: "BOB_GH" } });
  assert.deepEqual(aliased.secret_aliases, { CLAUDE_CODE_OAUTH_TOKEN: "BOB_TOKEN", GH_PAT: "BOB_GH" });
  assert.throws(() => validateAgentConfig({ model, secret_aliases: [] }), /must be an object/);
  assert.throws(() => validateAgentConfig({ model, secret_aliases: "x" }), /must be an object/);
  assert.throws(() => validateAgentConfig({ model, secret_aliases: { "1BAD": "X" } }), /variable names to secret names/);
  assert.throws(() => validateAgentConfig({ model, secret_aliases: { GOOD: "not a name" } }), /variable names to secret names/);
  assert.throws(() => validateAgentConfig({ model, secret_aliases: { GOOD: 4 } }), /variable names to secret names/);
  assert.throws(() => validateAgentConfig({ model, secret_aliases: { SAME: "SAME" } }), /SAME must name another secret/);
  const many = Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`A${i}`, `S${i}`]));
  assert.throws(() => validateAgentConfig({ model, secret_aliases: many }), /at most 32 entries/);
});

test("secret aliases are valid exactly when a config takes them", () => {
  assert.equal(isValidSecretAliases({ A: "B" }), true);
  assert.equal(isValidSecretAliases({}), true);
  assert.equal(isValidSecretAliases({ A: "A" }), false, "an alias of its own name");
  assert.equal(isValidSecretAliases({ "1BAD": "X" }), false, "a variable that is not a name");
  assert.equal(isValidSecretAliases([]), false);
  assert.equal(isValidSecretAliases(null), false);
  assert.equal(isValidSecretAliases(undefined), false);
});

test("a subscription agent's repositories are a list of repository names, each once", () => {
  const coding = { model: null, harness: "codex" };
  assert.deepEqual(validateAgentConfig({ ...coding, repositories: ["shop", "docs"] }).repositories, ["shop", "docs"]);
  assert.deepEqual(validateAgentConfig(coding).repositories, [], "a config that leaves them out picks none");
  assert.throws(() => validateAgentConfig({ ...coding, repositories: "shop" }), /repositories must be a list of repository names/);
  assert.throws(() => validateAgentConfig({ ...coding, repositories: ["Shop"] }), /repositories: Shop is not a repository name/);
  assert.throws(() => validateAgentConfig({ ...coding, repositories: [7] }), /repositories: 7 is not a repository name/);
  assert.throws(() => validateAgentConfig({ ...coding, repositories: ["shop", "shop"] }), /repositories: shop is listed twice/);
});

test("an agent on a key picks repositories, some of them read-only, as a subscription agent does", () => {
  const model = VALID_CONFIG.model;
  const config = validateAgentConfig({ model, repositories: ["shop", "docs"], read_only_repositories: ["docs"] });
  assert.deepEqual(config.repositories, ["shop", "docs"]);
  assert.deepEqual(config.read_only_repositories, ["docs"]);
  assert.deepEqual(validateAgentConfig({ model, repositories: [] }).repositories, []);
});

test("read-only repositories are some of the agent's repositories, each once", () => {
  const picked = { model: null, harness: "codex", repositories: ["shop", "docs"] };
  assert.deepEqual(validateAgentConfig(picked).read_only_repositories, [], "a config that leaves them out reads none only");
  assert.deepEqual(validateAgentConfig({ ...picked, read_only_repositories: ["docs"] }).read_only_repositories, ["docs"]);
  assert.throws(
    () => validateAgentConfig({ ...picked, read_only_repositories: ["wiki"] }),
    /read_only_repositories: wiki must also be in repositories/,
  );
  assert.throws(
    () => validateAgentConfig({ ...picked, read_only_repositories: ["docs", "docs"] }),
    /read_only_repositories: docs is listed twice/,
  );
  assert.throws(
    () => validateAgentConfig({ ...picked, read_only_repositories: "docs" }),
    /read_only_repositories must be a list of repository names/,
  );
});

test("a config picks only repositories the agent can use, and keeps one it already picked", () => {
  const config = validateAgentConfig({ model: null, harness: "codex", repositories: ["shop", "billing", "wiki"] });
  assert.throws(
    () => assertUsableRepositories(config, ["shop"]),
    (error: unknown) =>
      error instanceof AgentValidationError && /the agent cannot use billing, wiki: add it to the guild's Repositories first/.test(error.message),
  );
  assert.doesNotThrow(() => assertUsableRepositories(config, ["shop", "billing", "wiki"]));
  const previous = validateAgentConfig({ model: null, harness: "codex", repositories: ["billing"] });
  assert.throws(() => assertUsableRepositories(config, ["shop"], previous), /cannot use wiki:/);
  assert.doesNotThrow(() => assertUsableRepositories({ ...config, repositories: ["billing"] }, [], previous));
});

test("max_wake_ups defaults to 10 for every agent, on a key or a subscription, and takes a positive whole number", () => {
  const model = VALID_CONFIG.model;
  assert.equal(DEFAULT_MAX_WAKE_UPS, 10);
  assert.equal(validateAgentConfig({ model }).max_wake_ups, DEFAULT_MAX_WAKE_UPS);
  assert.equal(validateAgentConfig({ model: null, harness: "codex" }).max_wake_ups, DEFAULT_MAX_WAKE_UPS);
  assert.equal(validateAgentConfig({ model, max_wake_ups: 1 }).max_wake_ups, 1);
  for (const refused of [0, -1, 2.5, "3", null]) {
    assert.throws(() => validateAgentConfig({ model, max_wake_ups: refused }), /max_wake_ups must be a positive integer/);
  }
});

test("max_turn_minutes defaults to 30, a subscription agent's harness turn's time, and takes a positive whole number", () => {
  const subscription = { model: null, harness: "codex" };
  assert.equal(DEFAULT_MAX_TURN_MINUTES, 30);
  assert.equal(validateAgentConfig(subscription).max_turn_minutes, DEFAULT_MAX_TURN_MINUTES);
  assert.equal(validateAgentConfig({ ...subscription, max_turn_minutes: 90 }).max_turn_minutes, 90);
  for (const refused of [0, -1, 2.5, "3", null]) {
    assert.throws(() => validateAgentConfig({ ...subscription, max_turn_minutes: refused }), /max_turn_minutes must be a positive integer/);
  }
});

test("keep_tool_result_generations is left to the guild unless the config sets a positive whole number", () => {
  const model = VALID_CONFIG.model;
  assert.equal(validateAgentConfig({ model }).keep_tool_result_generations, null);
  assert.equal(validateAgentConfig({ model: null, harness: "codex" }).keep_tool_result_generations, null);
  assert.equal(validateAgentConfig({ model, keep_tool_result_generations: null }).keep_tool_result_generations, null);
  assert.equal(validateAgentConfig({ model, keep_tool_result_generations: 3 }).keep_tool_result_generations, 3);
  for (const refused of [0, -1, 2.5, "3"]) {
    assert.throws(
      () => validateAgentConfig({ model, keep_tool_result_generations: refused }),
      /keep_tool_result_generations must be a positive integer/,
    );
  }
});

test("config defaults missing run limits", () => {
  assert.equal(validateAgentConfig(VALID_CONFIG).max_tool_calls, 50);
  assert.equal(validateAgentConfig(VALID_CONFIG).max_input_tokens, 100000);
  const withoutLimits = { ...VALID_CONFIG } as Record<string, unknown>;
  delete withoutLimits.max_tool_calls;
  delete withoutLimits.max_input_tokens;
  const filled = validateAgentConfig(withoutLimits);
  assert.equal(filled.max_tool_calls, DEFAULT_MAX_TOOL_CALLS);
  assert.equal(filled.max_input_tokens, DEFAULT_MAX_INPUT_TOKENS);
  assert.equal(filled.max_scripts, DEFAULT_MAX_SCRIPTS);
  assert.equal(filled.max_workspace_mib, DEFAULT_MAX_WORKSPACE_MIB);
  assert.throws(
    () => validateAgentConfig({ ...VALID_CONFIG, max_tool_calls: 0 }),
    /max_tool_calls must be a positive/,
  );
  assert.throws(
    () => validateAgentConfig({ ...VALID_CONFIG, max_input_tokens: 0 }),
    /max_input_tokens must be a positive/,
  );
  assert.throws(
    () => validateAgentConfig({ ...VALID_CONFIG, max_scripts: 0 }),
    /max_scripts must be a positive/,
  );
  assert.throws(
    () => validateAgentConfig({ ...VALID_CONFIG, max_workspace_mib: 0 }),
    /max_workspace_mib must be a positive/,
  );
});


test("config defaults missing scripting and memory to on, and has no CLI flag", () => {
  const filled = validateAgentConfig(VALID_CONFIG);
  assert.equal(filled.scripting, true);
  assert.equal(filled.memory, true);
  assert.equal(validateAgentConfig({ ...VALID_CONFIG, scripting: false }).scripting, false);
  assert.equal(validateAgentConfig({ ...VALID_CONFIG, memory: false }).memory, false);
  assert.throws(() => validateAgentConfig({ ...VALID_CONFIG, cli: true }), /unknown keys: cli/);
  assert.throws(
    () => validateAgentConfig({ ...VALID_CONFIG, scripting: "yes" }),
    /scripting must be a boolean/,
  );
  assert.throws(() => validateAgentConfig({ ...VALID_CONFIG, memory: "yes" }), /memory must be a boolean/);
});

test("validateThinkingLevel accepts valid levels and normalizes", () => {
  assert.equal(validateThinkingLevel("none"), "none");
  assert.equal(validateThinkingLevel("off"), "none");
  assert.equal(validateThinkingLevel("disabled"), "none");
  assert.equal(validateThinkingLevel(""), "none");
  assert.equal(validateThinkingLevel("low"), "low");
  assert.equal(validateThinkingLevel("medium"), "medium");
  assert.equal(validateThinkingLevel("high"), "high");
  assert.equal(validateThinkingLevel("MEDIUM"), "medium");
  assert.throws(() => validateThinkingLevel("ultra"), /thinking_level must be one of/);
});

test("config supports thinking_level and defaults missing to none", () => {
  assert.equal(validateAgentConfig(VALID_CONFIG).thinking_level, "none");
  assert.equal(
    validateAgentConfig({ ...VALID_CONFIG, thinking_level: "high" }).thinking_level,
    "high",
  );
  assert.equal(
    validateAgentConfig({ ...VALID_CONFIG, thinking_level: "low" }).thinking_level,
    "low",
  );
  assert.throws(
    () => validateAgentConfig({ ...VALID_CONFIG, thinking_level: "invalid" }),
    /thinking_level must be one of/,
  );
});

test("config defaults browser_language to en-US", () => {
  assert.equal(validateAgentConfig(VALID_CONFIG).browser_language, "en-US");
  assert.equal(
    validateAgentConfig({ ...VALID_CONFIG, browser_language: "fr-FR" }).browser_language,
    "fr-FR",
  );
  assert.throws(
    () => validateAgentConfig({ ...VALID_CONFIG, browser_language: "xx" }),
    /browser_language must be a supported Chrome language/,
  );
});



test("a config that leaves out the browser mode browses with the step-by-step browser tools", () => {
  const config = validateAgentConfig({ model: VALID_CONFIG.model, browser: true });
  assert.equal(config.browser_optimized, false);
  assert.equal(config.browser_model, null);
});

test("the agent-optimized browser needs the browser on", () => {
  const optimized = { ...VALID_CONFIG, browser_optimized: true, browser_model: VALID_CONFIG.model };
  assert.throws(() => validateAgentConfig(optimized), /browser_optimized requires browser/);
  assert.throws(() => validateAgentConfig({ ...optimized, browser: true, browser_optimized: "yes" }), /browser_optimized must be a boolean/);
  assert.equal(validateAgentConfig({ ...optimized, browser: true }).browser_optimized, true);
});

test("the agent-optimized browser needs a browser_model", () => {
  const optimized = { ...VALID_CONFIG, browser: true, browser_optimized: true };
  const refused = /browser_model must be a \{provider\}\/\{model\} when browser_optimized is on/;
  assert.throws(() => validateAgentConfig(optimized), refused, "missing");
  assert.throws(() => validateAgentConfig({ ...optimized, browser_model: "  " }), refused, "blank");
  assert.throws(() => validateAgentConfig({ ...optimized, browser_model: 4 }), refused, "not a string");
  assert.throws(() => validateAgentConfig({ ...optimized, browser_model: "nowhere/model" }), refused, "unknown provider");
  assert.equal(validateAgentConfig({ ...optimized, browser_model: ` ${VALID_CONFIG.model} ` }).browser_model, VALID_CONFIG.model);
});

test("browser_model is null without the agent-optimized browser; blank reads as null", () => {
  const browsing = { ...VALID_CONFIG, browser: true };
  assert.equal(validateAgentConfig({ ...browsing, browser_model: "" }).browser_model, null);
  assert.equal(validateAgentConfig({ ...browsing, browser_model: null }).browser_model, null);
  assert.throws(
    () => validateAgentConfig({ ...browsing, browser_model: VALID_CONFIG.model }),
    /browser_model is only for the agent-optimized browser/,
  );
});

test("image_model is a model of a provider that generates images; null or blank reads as none", () => {
  const banana = "openrouter/google/gemini-nano-banana-2.1";
  assert.equal(validateAgentConfig({ ...VALID_CONFIG, image_model: ` ${banana} ` }).image_model, banana);
  assert.equal(validateAgentConfig({ ...VALID_CONFIG, image_model: "" }).image_model, null);
  assert.equal(validateAgentConfig({ ...VALID_CONFIG, image_model: null }).image_model, null);
  const refused = /image_model must be a \{provider\}\/\{model\} of a provider that generates images: openrouter/;
  assert.throws(() => validateAgentConfig({ ...VALID_CONFIG, image_model: "openai/gpt-image-2" }), refused, "a provider without images");
  assert.throws(() => validateAgentConfig({ ...VALID_CONFIG, image_model: "banana" }), refused, "no provider");
  assert.throws(() => validateAgentConfig({ ...VALID_CONFIG, image_model: 4 }), refused, "not a string");
});

test("video_model is a model of a provider that generates videos, and max_video_seconds a positive integer", () => {
  const veo = "openrouter/google/veo-3.1";
  assert.equal(validateAgentConfig({ ...VALID_CONFIG, video_model: ` ${veo} ` }).video_model, veo);
  assert.equal(validateAgentConfig({ ...VALID_CONFIG, video_model: "" }).video_model, null);
  assert.equal(validateAgentConfig({ ...VALID_CONFIG, video_model: null }).video_model, null);
  const refused = /video_model must be a \{provider\}\/\{model\} of a provider that generates videos: openrouter/;
  assert.throws(() => validateAgentConfig({ ...VALID_CONFIG, video_model: "openai/sora-2" }), refused, "a provider without videos");
  assert.throws(() => validateAgentConfig({ ...VALID_CONFIG, video_model: 4 }), refused, "not a string");
  assert.equal(validateAgentConfig({ ...VALID_CONFIG, max_video_seconds: 30 }).max_video_seconds, 30);
  assert.throws(() => validateAgentConfig({ ...VALID_CONFIG, max_video_seconds: 0 }), /max_video_seconds must be a positive integer/);
  assert.throws(() => validateAgentConfig({ ...VALID_CONFIG, max_video_seconds: 2.5 }), /max_video_seconds must be a positive integer/);
});

test("secretPayload keeps a value without the whitespace around it and refuses one of only whitespace", () => {
  assert.deepEqual(secretPayload(" sk-token\n"), { value: "sk-token" });
  assert.deepEqual(secretPayload("correct horse battery"), { value: "correct horse battery" });
  assert.throws(() => secretPayload(" \t\n"), /value must contain non-whitespace text/);
  assert.throws(() => secretPayload(42), /value must contain non-whitespace text/);
});

test("a secret's name is required and is an environment variable name", () => {
  assert.equal(validateSecretName(" API_TOKEN "), "API_TOKEN");
  assert.throws(() => validateSecretName(undefined), /name is required/);
  assert.throws(() => validateSecretName("  "), /name is required/);
  assert.throws(() => validateSecretName("api-token"), /environment variable name/);
});
