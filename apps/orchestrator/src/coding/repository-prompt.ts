import { modelSourceOf, type AgentConfig, type RunMcpConnection } from "../db/schema/index.js";
import { OWN_TOOL_NAMES, type StandingCaps, type ToolNaming } from "../prompts/index.js";
import { pullRequestToolOf } from "./git.js";
import { HARNESS_MCP_TOOL_PREFIX } from "./harnesses.js";
import type { PickedRepository } from "./repositories.js";

/** What the repository parts of the standing prompt are resolved from. */
export type RepositoryPromptCaps = Required<
  Pick<
    StandingCaps,
    "harness" | "scripts" | "repositories" | "readOnlyRepositories" | "writableRepositories" | "pullRequestTool"
  >
>;

/** The repositories an agent works in, how its turns run, and the connections it is offered. */
export type RepositoryPromptInput = {
  harness: boolean;
  scripts: boolean;
  repositories: PickedRepository[];
  mcp: ReadonlyArray<Pick<RunMcpConnection, "server_id" | "tools">>;
};

/**
 * How a run of an agent with `config` names its tools to its model: under the MCP prefix of the
 * harness that runs a subscription agent's turns, else by their own names.
 */
export function runToolNaming(config: Pick<AgentConfig, "model" | "harness">): ToolNaming {
  const harness = config.harness;
  if (modelSourceOf(config).kind === "key" || harness === null) {
    return OWN_TOOL_NAMES;
  }
  return { prefix: HARNESS_MCP_TOOL_PREFIX[harness] };
}

/**
 * What the standing prompt tells an agent of its repositories: whether it has some, which of them
 * it only reads, and the offered tool that opens the pull requests of the others, by its own name.
 */
export function repositoryPromptCaps(input: RepositoryPromptInput): RepositoryPromptCaps {
  const { harness, scripts, repositories, mcp } = input;
  const worksInRepositories = repositories.length > 0;
  const writable = repositories.filter((repository) => !repository.read_only);
  return {
    harness,
    scripts,
    repositories: worksInRepositories,
    readOnlyRepositories: worksInRepositories && writable.length < repositories.length,
    writableRepositories: worksInRepositories && writable.length > 0,
    pullRequestTool: worksInRepositories ? pullRequestToolOf(writable, mcp) : null,
  };
}
