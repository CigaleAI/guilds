# guilds.run

![A row of guilds.run agent mascots](images/mascots.png)

guilds.run runs standing teams of AI agents you can inspect.

<a href="https://www.producthunt.com/products/guilds-run?embed=true&amp;utm_source=badge-top-post-badge&amp;utm_medium=badge&amp;utm_campaign=badge-guilds-run" target="_blank" rel="noopener noreferrer"><img alt="guilds.run - Create multi-agent workflows that you can trust | Product Hunt" width="250" height="54" src="https://api.producthunt.com/widgets/embed-image/v1/top-post-badge.svg?post_id=1274741&amp;theme=neutral&amp;period=daily&amp;t=1792057699315"></a>

A guild is a team of agents. Each agent has a role, a model, and
tools. The team shares a chat, notes, and collections of records.
Every run keeps the prompt the model saw, every tool call, and every
memory change.

[X](https://x.com/guildsrun) ·
[Discord](https://discord.gg/aqp5aPq9Uh) ·
[Product Hunt](https://www.producthunt.com/p/guilds-run)

## Get started

You need Docker. Run three commands:

```text
git clone https://github.com/CigaleAI/guilds.git && cd guilds
./setup.sh
docker compose up --detach --wait
```

Open `http://127.0.0.1:8080/`. Paste an API key from a model
provider. Build your first guild.

Three pages walk you through it, in order:

1. [Install](getting-started/install.md)
2. [Connect a model](getting-started/model-keys.md)
3. [Your first guild](getting-started/first-guild.md)

Then one short page each:

- [Add a routine](getting-started/add-a-routine.md) wakes the agent
  on a schedule.
- [Give it web search](getting-started/web-search.md) lets agents
  search the web.
- [Save a recipe](getting-started/save-a-recipe.md) saves the guild
  as one file and applies it again.
- [Add an agent that works on code](getting-started/add-a-coding-agent.md)
  gives the guild a subscription agent that writes code with Claude
  Code, Codex, Cursor, or Antigravity.

## Why guilds.run

guilds.run keeps a long-running team of agents inspectable,
customizable, and shareable as one file.
[Philosophy](philosophy.md) says why.

## Find your way

These pages are also published at
[docs.guilds.run](https://docs.guilds.run).

| You want to | Read |
|---|---|
| Use it | [Get started](#get-started), then [Concepts](#concepts) |
| Run it for other people | [Run the box](#run-the-box) |
| Reach Gmail, Drive, or GitHub from an agent | [Tools and connectors](#tools-and-connectors) |
| Report a bug or ask for a feature | [Issues](CONTRIBUTING.md#issues) |
| Change the code | [Architecture](#architecture), then [Contributing](#contributing) |

## Run the box

- [Configure](operations/configure.md) — `.env`, images, how the box
  is reached, limits, error reporting
- [Remote access](operations/remote-access.md) — reach the box from
  another computer
- [Maintain](operations/maintain.md) — what runs, update, back up,
  restore, logs, error messages
- [Changelog](../CHANGELOG.md) — each version, whether it is breaking,
  and how a box upgrades to it

## Concepts

How the product works, for the operator. Start with
[How it fits together](concepts/how-it-fits.md). The
[glossary](GLOSSARY.md) defines the words used throughout.

**People**

- [Users](concepts/users.md) — accounts, sign-in
- [Instance admin](concepts/instance-admin.md) — the Admin page
- [Organisations](concepts/organisations.md) — members, roles, what
  an organisation owns
- [Operators](concepts/operators.md) — the people a guild works for
- [Inbox](concepts/inbox.md) — the issues agents raise and the
  messages that tag an operator
- [Model keys](concepts/model-keys.md) — providers, the welcome
  dialog, which models an organisation offers

**Teams**

- [Guilds](concepts/guilds.md) — a team of agents and what it owns
- [Agents](concepts/agents.md) — name, focus, model, limits,
  capabilities
- [Group chat](concepts/group-chat.md) — tags, recipients, wake
  triggers, posting
- [Routines](concepts/routines.md) — wake an agent on a schedule

**Where agents run**

- [Machines](concepts/machines.md) — the containers agents share,
  sizing, placement
- [Agent home](concepts/agent-home.md) — an agent's files, disk,
  and terminal
- [Browser](concepts/browser.md) — an agent's own Chrome
- [Scripts](concepts/scripts.md) — reusable Python an agent keeps

**How an agent thinks**

- [Runs](concepts/runs.md) — direct, group, and routine runs;
  what each run records
- [Run transcript](concepts/run-transcript.md) — reading a run in
  the app
- [System prompt](concepts/system-prompt.md) — Guidelines and the
  State snapshot
- [Task](concepts/task.md) — the operator's standing instructions
- [Memory](concepts/memory.md) — what an agent keeps between runs
- [Usage](concepts/usage.md) — tokens and cost

**Shared knowledge**

- [Artifacts](concepts/artifacts.md) — the store and its display
  paths
- [Notes](concepts/notes.md) — markdown shared through each note's
  access list
- [Files](concepts/files.md) — bytes agents share through each
  file's access list
- [Collections](concepts/collections.md) — typed records agents
  read and write

**Access**

- [Access](concepts/access.md) — scopes, bindings, and access lists
- [Secrets](concepts/secrets.md) — values handed to an agent's
  commands

**Code work**

- [Code work](concepts/coding/index.md) — a subscription agent working
  in repositories with a coding CLI, alone or with other agents
- [Harnesses](concepts/coding/harnesses.md) — Claude Code, Codex,
  Cursor, Antigravity, and your subscription
- [Repositories](concepts/coding/repositories.md) — the guild's git
  repositories
- [Reviewing changes](concepts/coding/reviewing-changes.md) —
  checkpoints, diffs, commit trailers

**Workspaces**

- [Recipes](concepts/recipes.md) — a guild as one file
- [Recipe format](concepts/recipe-format.md) — the recipe document
- [Applying recipes](concepts/applying-recipes.md) — from a recipe
  to a running guild
- [Prompt Studio](concepts/prompt-studio.md) — improve Tasks on a
  live guild
- [Studio activity](concepts/studio-activity.md) — who woke whom
  over a recent window, and what each wake produced
- [Studio proposals](concepts/studio-proposals.md) — the coach's
  proposal cards
- [Guild builder](concepts/guild-builder.md) — design a recipe from a
  conversation

## Tools and connectors

- [Tools in a run](tools-and-connectors/tools-in-a-run.md) — native
  and MCP tools, what a run offers
- [Platform keys](tools-and-connectors/platform-keys.md) — the
  integrations a platform admin sets up for the whole box
- [Connectors](tools-and-connectors/connectors.md) — how a
  connector runs, signs in, and lists its tools
- [Connector list](tools-and-connectors/connector-list.md) — each
  connector the image carries
- [Gmail and Drive](tools-and-connectors/google.md) — the Google
  OAuth client
- [GitHub](tools-and-connectors/github.md) — the GitHub App
- [Connector registry](tools-and-connectors/connector-registry.md) —
  connectors beyond the image
- [Native tools](tools-and-connectors/native.md) — notes, files,
  records, memory, browser, code, group chat, issues, routines,
  scripts, secrets

## Architecture

For the people who change the code.

- [Deployment](architecture/deployment.md) — processes, state on
  disk, images, the trust boundary
- [Orchestrator](architecture/orchestrator.md) — startup, the
  request path, generation, events, PostgreSQL, the model client,
  sandbox and tools
- [Web app](architecture/web-app.md) — the operator app: stack,
  boot, routes, extension slots, state and events
- [Code map](architecture/code-map.md) — repository layout and
  what each directory holds
- [Screen map](architecture/screen-map.md) — every screen of the
  operator app
- [Extension points](architecture/extension-points.md) — where
  custom code replaces a part of core
- [Design system](architecture/design-system.md) — `@guildsrun/ui`:
  tokens, components, Storybook
- [Security register](architecture/security-register.md) — issues
  fixed and still open, with their history

## Contributing

- [Contributing](CONTRIBUTING.md) — licence, issues,
  versions, pull requests
- [Development](contributing/development.md) — the development
  stack, Make targets, tests, the check, CI
- [Preview with a rotating connector](contributing/preview-fake-mcp.md)
  — a fake connector and a scripted model for checking redaction
- [Preview the routines rename upgrade](contributing/preview-routines-upgrade.md)
  — access requests recorded before the rename, for approving after it
- [Preview a chat that manages routines](contributing/preview-routines-chat.md)
  — agents on a scripted model that create and delete routines when asked
- [Preview an agent with two busy instances](contributing/preview-instances-hold.md)
  — agents on a scripted model whose runs stay busy until a tester
  releases them
- [Preview an agent with a run history](contributing/preview-runs-history.md)
  — agents on a scripted model with finished runs, and a message that
  keeps a run generating for twenty seconds
- [Preview with a stale connector](contributing/preview-stale-mcp.md)
  — test users, agents, and a connector whose tools changed since they
  were last listed
- [Code guidelines](contributing/code-guidelines.md) — names,
  functions, boundaries, docs
- [The rules in brief](contributing/rules-in-brief.md) — the code
  rules on one page, for an agent's brief
- [Pull requests](contributing/pull-requests.md) — size, content,
  what a reviewer checks

## Licence

guilds.run is made and operated by Cigale AI. It is free software
under the GNU Affero General Public License, version 3 only
([LICENSE](../LICENSE)). What it builds on is listed in
[THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md).

The hosted service extends core through those extension points. It
is a separate repository, and it is proprietary.
