# Preview with a rotating connector

A preview ([CI](development.md#ci)) can carry a fake OAuth connector
whose credential is renewed during every call, and a scripted model
that calls it once. The connector's answer holds the login's old and
renewed tokens, so a reviewer can check in the browser that none of
them shows ([SEC-98](../architecture/security-register.md#sec-98--a-credential-renewed-during-a-connector-call-was-not-redacted-from-its-outcome)).

Both run in one container, `fake-mcp` (`scripts/preview/fake-mcp/`).
It belongs to the preview and goes with it. It is not in the
orchestrator image or the product stack, publishes no port, and has
no route to the internet. The orchestrator runs as it does anywhere
else, with every check on.

## Opt in

- **On a pull request**: add the label `preview-fake-mcp`, then the
  label `preview`. The label is read when a preview starts. On a
  running preview it takes effect at the next push, or when `preview`
  is removed and added again.
- **Locally**: `PREVIEW_FAKE_MCP=1 make preview`, with the variables a
  preview needs. One such preview runs on a machine at a time: its
  network has a fixed address range.

With any other value, or none, the preview has no such container,
network, or seed.

Use one label that sets the organisation's **Local endpoint** provider
per preview. A preview with this label and
[`preview-fake-coach`](preview-fake-coach.md),
[`preview-instances-hold`](preview-instances-hold.md), or
[`preview-runs-history`](preview-runs-history.md) is refused before
anything starts. [`preview-stale-mcp`](preview-stale-mcp.md) can be
added to this label.

## What it holds

| | Value |
| --- | --- |
| Agent | `test-rotating-agent`, in the guild `preview` |
| Model | `local/fake-model`, on the **local** provider. It is not the organisation's default |
| Connector | `test-rotating` (slug `test_rotating`), the organisation's own OAuth server, with one tool, `test-echo` |
| Login | `conn_previewrotating`, account `test-rotating-account`, owned by the organisation and on for `test-rotating-agent` alone |

The tokens are random fakes made for this preview and open nothing.

### How a call goes

A generation is an access token and the refresh token issued with it.
The login starts on generation A.

1. The orchestrator calls `test-echo` with A's access token. The
   connector answers 401.
2. The orchestrator refreshes the login. The token endpoint takes A's
   refresh token and issues generation B.
3. The orchestrator calls again with B's access token. The connector
   answers once, with text that holds the tokens of A and B.

B answers no second call, so the next call goes from B to C in the
same way. A call sent twice shows as an extra entry in the log.

| Mode | The answer |
| --- | --- |
| `failure` (default) | An error, HTTP 500. A token lies across its character 200. The orchestrator redacts the whole body, then keeps at most 200 characters of it |
| `result` | A successful result over 64 KiB. A token lies across the place it is cut |

The model answers each message with one call: in mode `result` when
the message has the word `result`, else in mode `failure`. It then
replies with the first 300 characters of what the call returned.

The model waits 8 seconds before the call, so that the run can be
watched, and replies to the call's result at once. Set
`FAKE_MODEL_TOOL_DELAY_MS` for another wait, from 0 to 30000
milliseconds. With any other value the container does not start.

### How it is reached

The orchestrator calls the model and the connector itself; an agent's
machine reaches neither. The container is `test-rotating.invalid` on
a network of its own, which the orchestrator and Caddy join. The
network's range, `203.0.113.0/29`, is reserved for documentation
(RFC 5737). The orchestrator refuses connectors at private addresses,
and this range is not private.

## Call log

Open these on the preview's URL, behind its password:

| Request | Does |
| --- | --- |
| `GET /__fake-mcp/calls` | Shows each `tools/call` and token exchange that arrived. `seq` orders the two together. A call has its `tool`, `mode`, `authorised_by` (a generation), and `outcome` (`401`, `failure`, `result`, `invalid`). An exchange has the generation it `refreshed` and the one it `issued`. `model` counts the model's requests and names the tokens found in them |
| `POST /__fake-mcp/calls/reset` | Empties the log. The generations go on |
| `GET /__fake-mcp/tokens` | Shows the tokens themselves, by generation |

The log names generations and never holds a token. `/tokens` is for
the search below. Do not open it in a window you record.

## Walk

### A failed run, live and after a reload

1. Open the agent `test-rotating-agent` in the guild `preview`. On its
   **Chat** tab, send `fixture`. Use this tab and not the group chat,
   which can wake the other agent.
2. Stay on the page and do not reload it. For about 8 seconds it
   shows the run in progress, with no tool call. Then the call and its
   failure appear on their own: the generation reads "1 tool call" and
   "1 failed". Choose **Expand all**, then open
   `testrotating_test-echo`: its error starts with
   "mcp 500: The test server refused this call." and has
   `[REDACTED:…]` where the tokens were.
3. Run the search below. `found` is empty.
4. Reload the page, expand the call again, and run the search again.
   The page shows the same failure, and `found` is empty.
5. Open `/__fake-mcp/calls` in another tab.

It passes when all of these hold:

- The failure appears without a reload, with its ordinary sentence
  readable, and shows again after one.
- `found` is empty, live and after the reload.
- `calls` has two entries: the older generation with outcome `401`,
  then the next one with outcome `failure`. There is no third.
- `exchanges` has one entry, between the two.
- `model.tokens_seen` is empty: no token reached the model.

To repeat it, empty the log and send `fixture` in a new session. The
generations are then B and C.

### The search

Run this in the browser console, on the page to check. It looks for
each token, whole or cut short, in the page and, on a run, in what the
API answers about it. It prints generation names and no token.

```js
const tokens = await (await fetch("/__fake-mcp/tokens")).json();
const sources = { page: document.documentElement.outerHTML };
const run = new URLSearchParams(location.search).get("run");
if (run) {
  sources.run = await (await fetch(`/api/runs/${run}`)).text();
  sources.messages = await (await fetch(`/api/runs/${run}/messages`)).text();
}
const found = Object.entries(sources).flatMap(([where, text]) =>
  tokens.flatMap(({ label, access, refresh }) =>
    Object.entries({ access, refresh })
      .filter(([, token]) => text.includes(token.slice(0, 16)))
      .map(([kind]) => `${where}: ${kind} ${label}`),
  ),
);
console.log({ searched: Object.keys(sources), generations: tokens.length, found });
```

`generations` is at least 2 after a call, and `searched` names `run`
and `messages` on a run. Otherwise the search checked too little.

### A long result

Empty the log and send `fixture result` in a new session. The call
succeeds with a long, truncated result. The checks are the same, with
the outcome `result`.

### The operator's own call

1. Empty the log. On the agent's **Tools** tab, find `test-rotating`
   and choose **Test**.
2. Pick a `mode` and choose **Call**. `failure` shows
   "Couldn't call the function", and `result` shows the result, marked
   truncated.
3. Run the search with the dialog open, then read the log. The checks
   are those of a run, except that the model gets no request.

A failing call answers 502, and the preview's quick tunnel replaces
the body of a 502 with Cloudflare's page. The dialog then shows "The
origin web server returned an invalid or incomplete response to
Cloudflare" in place of the redacted error. In the browser, check that
the dialog shows an error and that the search finds nothing. The
readable, redacted text is checked by
`apps/orchestrator/test/integration/operator-call-http.test.ts`.

Make one call at a time. Two at once present the same refresh token,
the second is refused, and the login disconnects. Start the preview
again to restore it.

## Without Docker

```bash
node --test scripts/preview/fake-mcp/fake-mcp.test.mjs
```

It checks the container's server alone: the 401, the exchange, the
answers, the log, the model, and its wait. It covers neither the
orchestrator nor the seed, Compose, and Caddy files.
