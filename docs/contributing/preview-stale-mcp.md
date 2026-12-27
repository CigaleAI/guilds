# Preview with a stale connector

A preview ([CI](development.md#ci)) can carry a test connector whose
tools changed since they were last listed. Opening an agent's page
then lists them again, so a tester can check in the browser what that
[refresh](../tools-and-connectors/connectors.md#tools-of-a-login) does
to the agent's tools.

The connector is an MCP server in one container, `stale-mcp`
(`scripts/preview/stale-mcp/`). It belongs to the preview and goes
with it. It is not in the orchestrator image or the product stack,
publishes no port, and has no route to the internet. The orchestrator
runs as it does anywhere else, with every check on.

Nothing here uses a real credential, calls an outside service, or
calls a model. The logins' tokens are made from a random secret of
this preview, which is written to no file. The agents' model,
`local/test-offline`, points at an address where nothing listens, so a
message to one of them fails.

## Opt in

- **On a pull request**: add the label `preview-stale-mcp`, then the
  label `preview`. The label is read when a preview starts. On a
  running preview it takes effect at the next push, or when `preview`
  is removed and added again.
- **Locally**: `PREVIEW_STALE_MCP=1 make preview`, with the variables a
  preview needs. One such preview runs on a machine at a time: its
  network has a fixed address range.

With any other value, or none, the preview has no such container,
network, or seed.

## What it holds

There is one bundle for each tester: `dev`, `lead`, and `emmanuel`.
`<tester>` stands for one of them below.

| | Value |
| --- | --- |
| User | `test-stale-user-<tester>`, id `user_teststale<tester>`, the only member of an organisation of the same name |
| Guild | `test-stale-<tester>`, id `guild_teststale<tester>` |
| Agent | `test-stale-agent-<tester>`, id `a_teststale<tester>` |
| Connector | `test-stale-<tester>`, the organisation's own, which signs in with a token |
| The guild's login | Its stored listing has `test_kept` and `test_removed` and is years old. The connector now lists `test_kept` and `test_new` |
| The private login | Owned by a second agent, `test-stale-peer-<tester>`. Its tools are `test_private_<tester>_notes` and `test_private_<tester>_files` |

`test_kept` is turned on for the agent itself: it is the selected
tool. `test_new` says it is destructive, so it
[starts Off](../tools-and-connectors/connectors.md#what-starts-off).

These are the names the connector lists. The app shows each one after
the connector's
[tool prefix](../tools-and-connectors/connectors.md#tools-of-a-login),
`teststale<tester>`, and a `_`. For `dev`:

| The connector lists | The app shows |
| --- | --- |
| `test_kept` | `teststaledev_test_kept` |
| `test_removed` | `teststaledev_test_removed` |
| `test_new` | `teststaledev_test_new` |
| `test_private_dev_notes` | `teststaledev_test_private_dev_notes` |
| `test_private_dev_files` | `teststaledev_test_private_dev_files` |

Use only your own bundle. The users share no organisation, so none
sees another's guild, agents, or logins. A refresh happens once for
each bundle, and the first page that shows the guild's login uses it
up: open the agent before the guild's tools or the second agent.

## Walk

The preview's password opens the app and does not say who you are.
Open the preview's home page and run this in the browser console, with
your own name as `tester`. It makes you the bundle's user and opens the
agent's **Tools** tab:

```js
const tester = "dev";
localStorage.setItem("guilds-user-id", `user_teststale${tester}`);
localStorage.removeItem("guilds-org-id");
location.assign(`/guilds/guild_teststale${tester}/agents/a_teststale${tester}/tools`);
```

The name at the bottom of the sidebar is the user you act as. The
choice covers every tab of the browser profile. To be the preview's
operator again, set `guilds-user-id` to `user_operator`.

### Inspect refreshed access

1. Under **Integrations**, find `test-stale-<tester>` and show its
   tools. Each name starts with `teststale<tester>_`.
2. `teststale<tester>_test_new` is there, and its switch is off.
3. `teststale<tester>_test_removed` is not there.
4. `teststale<tester>_test_kept` is there, and its switch is on.

### Reopen after refresh

1. Reload the page and show the connector's tools again.
2. `teststale<tester>_test_kept` is still on, and
   `teststale<tester>_test_new` still off.
3. No tool named `teststale<tester>_test_private_…` is there.

To see that the private tools exist, open
`test-stale-peer-<tester>` in the same guild: its **Tools** tab has
them.

## Start over

The refresh happens once. To get a stale listing again, start the
preview again: remove the label `preview` and add it, or locally run
`make preview`. Every preview starts from an empty database and seeds
each bundle anew.

## Without Docker

```sh
cd apps/orchestrator
node --import tsx --test test/unit/preview-stale-mcp.test.ts test/integration/preview-stale-mcp.test.ts
```

These run the label's detection, the connector's server, and the seed,
and read each agent's page as its user. The second needs a PostgreSQL
([Tests](development.md#tests)). They do not cover the Compose file.
