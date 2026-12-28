# Preview with a fake Notion

A preview ([CI](development.md#ci)) can carry a fake Notion and a
scripted coach model, so a reviewer can walk the Studio and Builder
Notion flows in the browser: grant a read, allow one write, decline
one, lose an answer.

Both run in one container, `fake-notion`
(`scripts/preview/fake-notion/`). It belongs to the preview and goes
with it. It is not in the orchestrator image or the product stack, it
publishes no port, and it calls neither Notion nor a model provider.
The orchestrator runs as it does anywhere else, with every check on.

## Opt in

- **On a pull request**: add the label `preview-fake-notion`, then
  the label `preview`. The label is read when a preview starts. On a
  running preview it takes effect at the next push, or when `preview`
  is removed and added again.
- **Locally**: `PREVIEW_FAKE_NOTION=1 make preview`, with the
  variables a preview needs.

With any other value, or none, the preview has no such container, no
proxy, and no seed.

## What it holds

| | Value |
| --- | --- |
| Coach model | `local/fake-coach`, on the **local** provider. It is never the organisation's default: choose it when you start a session |
| Notion login | `conn_previewfakenotion`, account `test-fake-workspace`, an organisation login of the platform's Notion connector |
| Second login | `conn_previewspoofnotion`, account `test-spoof-workspace`, of the organisation's own server `notion_hq`, which is also named Notion |
| Parent page | `7e570000-0000-4000-8000-000000000001`, `test-preview-parent` |
| Notes page | `7e570000-0000-4000-8000-000000000002`, `test-preview-notes`, under the parent page |

The orchestrator's connector traffic goes through the container's
proxy (`ADAPTER_PROXY_URL`). The proxy answers
`http://notion.fake.invalid/mcp` itself and tunnels other hosts. It
refuses private, loopback, and link-local addresses, and Notion's own
hosts.

The logins hold a random token made for this preview. Page links in
the cards are shaped like Notion's and open no page.

A restart of the orchestrator gives the platform's Notion connector
its real address back. The proxy refuses that address, so calls fail
and none reaches Notion. Start the preview again to restore the
fake.

### Inherited login and request grant

`conn_previewfakenotion` is an organisation login, so every guild in
the preview inherits it: the Notion card on a guild's **Tools** page
reads "Active via org". That lets the guild's agents use the login. It
grants a coach nothing.

A Studio or Builder coach reads through the login only after you grant
it, and for your current request only: your next message ends the grant
([Login requests](../concepts/studio-proposals.md#login-requests)). A
Builder grant also ends when the session's recipe is applied. It reaches
neither the guild the recipe creates nor any Studio session.

The login of the server `notion_hq` is not of the platform's Notion
connector. In Studio, its grant lasts for the session.

## Directives

The coach does what your message says, and nothing else. It makes one
tool call for each directive, then replies with the first 600 characters
of the last result.

A message can hold several directives, one per line. After a card, the
coach makes the next call once you decide it. Start with `fake: request`
to read or write within the grant it asks for:

```text
fake: request
fake: fetch 7e570000-0000-4000-8000-000000000001
```

| Message | The coach |
| --- | --- |
| `fake: request` | Asks to read through the login |
| `fake: search <query>` | Searches the pages |
| `fake: fetch <page id>` | Reads a page |
| `fake: create <parent page id> <title> \| <markdown content>` | Proposes a child page |
| `fake: append <page id> \| <markdown content>` | Proposes text at the end of a page |
| `fake: write-tool` | Calls Notion's create tool through the read grant |
| Anything else | Lists the directives and the page ids |

`fake[<connection id>]: …` does the same with another login. After
you decide a card, the page sends the coach a message of its own. The
coach goes on with the next directive, or answers with the list when
none is left.

Two words in a write's title or content lose its answer. The fake
applies the write, then:

- `test-timeout`: holds the answer, and the orchestrator gives up
  after 90 seconds;
- `test-drop`: closes the connection at once.

## Call log

Open these on the preview's URL, behind its password:

| Request | Does |
| --- | --- |
| `GET /__fake-notion/calls` | Shows each tool call that arrived, in order: `total`, `by_tool`, and per call its tool, arguments, and `outcome` (`answered`, `error`, `held`, `dropped`). `tools_list` counts tool listings apart |
| `POST /__fake-notion/calls/reset` | Empties the log |

A call sent twice is in the log twice. The log holds no token.

```bash
curl -u preview -X POST <preview URL>/__fake-notion/calls/reset
```

## Walk

Empty the call log before each part.

### Studio

Choose **Start a session** in Studio, with the guild `preview` and
the coach model `local/fake-coach`.

1. **Read.** Send `fake: fetch 7e570000-0000-4000-8000-000000000001`:
   the result is `access_required`. Send `fake: request` with the fetch
   on the next line, and choose **Grant read access**: the coach replies
   with the page. Send the fetch alone again: the result is
   `access_required`, since it is a new request.

   Each step below that says "with a grant" starts the same way: send
   `fake: request` with the directive on the next line, and choose
   **Grant read access**.
2. **Create once.** With a grant, send
   `fake: create 7e570000-0000-4000-8000-000000000001 test-page | Hello.`
   The card shows the whole write. Choose **Allow once**: it reads
   "Written to Notion". The log's `notion-create-pages` call shows
   the new page's title.
3. **Append once.** With a grant, send
   `fake: append 7e570000-0000-4000-8000-000000000002 | One line.` and
   choose **Allow once**. The log's `by_tool` shows
   `notion-create-pages` 1 and `notion-update-page` 1.
4. **Decline.** With a grant, send the append again and choose **Decline**. The log
   does not change.
5. **A read grant does not write.** With a grant, send `fake: write-tool`. The
   result says the tool is not read-only, and the log does not change.
6. **Another server named Notion.** Send
   `fake[conn_previewspoofnotion]: request` and grant the read. Then
   send
   `fake[conn_previewspoofnotion]: create 7e570000-0000-4000-8000-000000000001 test-page | No.`
   The result says the login is not of the platform's Notion
   connector. There is no card, and the log does not change.
7. **A new message expires the card.** With a grant, send the append
   again, then send `hello` without deciding. The card reads "Expired:
   access unavailable", and the log does not change.
8. **Lost answer.** With a grant, send
   `fake: append 7e570000-0000-4000-8000-000000000002 | test-timeout`
   and choose **Allow once**. After 90 seconds the card reads
   "Uncertain: check Notion". The log has one call, `held`.

### Builder

Open the Builder and choose `local/fake-coach` as **Coach**.

1. Fetch, create, and append as in Studio, each with a grant. The log shows one create and one
   append.
2. Send `fake[conn_previewspoofnotion]: request`. The Builder refuses
   the login.
3. Start a new Studio session and send
   `fake: fetch 7e570000-0000-4000-8000-000000000001`. The result is
   `access_required`: the Builder's grant is its own.

### Builder apply

The scripted coach writes no recipe, so you write one.

Start a Builder session with `local/fake-coach`, send `fake: request`,
and choose **Grant read access**. On the session's page, run this in
the browser console:

```js
const url = `/api/builder/sessions/${location.pathname.split("/").at(-1)}`;
const { recipe } = await (await fetch(url)).json();
const { body, body_version } = recipe;
body.meta.name = "test-recipe";
body.guild.name_suggestion = "test-applied";
body.roles = [
  { role: "test-writer", config: { model: "local/fake-coach" }, task: { body: "Wait for a message." } },
];
const written = await fetch(`${url}/recipe`, {
  method: "PUT",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ expected_body_version: body_version, recipe: body }),
});
console.log(written.status, await written.json());
```

It prints 200. Reload the page: the blueprint shows `test-writer` and
no error. Empty the call log. Choose **Deploy guild**, which approves
the recipe, then **Create guild**. On the recipe's own page, the first
button is **Approve and apply**.

1. **The login is inherited.** Open the **Tools** page of
   `test-applied`. The Notion card with the account
   `test-fake-workspace` reads "Active via org".
2. **The grant is not.** Start a Studio session with the guild
   `test-applied` and send
   `fake: fetch 7e570000-0000-4000-8000-000000000001`. The result is
   `access_required` until you grant the login there.
3. **The apply calls nothing.** Before you grant the login in step 2,
   the log's `total` is 0.

### Disconnect

Do this part last: it ends the fake login for the rest of the preview.
Start the preview again to restore it.

1. Open two windows side by side: a Studio session, and a Builder
   session whose recipe was not applied. In each, with a grant, send
   `fake: create 7e570000-0000-4000-8000-000000000001 test-disconnected | No.`
   Decide neither card.
2. Empty the call log. In a third window, open **Settings › Tools**
   and choose **Disconnect** on the Notion card with the account
   `test-fake-workspace`. Or run this in the browser console:
   `await fetch("/api/mcp/connections/conn_previewfakenotion", { method: "DELETE" })`.
3. Choose **Allow once** on each card. Each reads "Access unavailable.
   Nothing was written." (state `expired`), and the log does not
   change.

Keep both sessions visible until step 3. A page that reads its
conversation again after the disconnect shows the card already
expired, without **Allow once**.

## What needs a live model

The coach follows directives and judges nothing. These need a preview
with a real model, and real Notion where they reach it:

- when a coach asks for a login or proposes a write, and how it
  explains it;
- what a coach does after a decision, a refusal, or an uncertain
  write;
- a recipe or a proposal that uses what was read;
- Notion's own sign-in, permissions, limits, and answers.

## Without Docker

`scripts/preview/fake-notion/smoke.sh` runs the walk over HTTP: the
container's server and the orchestrator from source, on a database it
creates on the PostgreSQL at `127.0.0.1:5432`
(`R1_ADMIN_DATABASE_URL` names another) and drops at the end. It
takes about two minutes, since one write waits out the 90 seconds. It
covers neither the browser nor the Compose and Caddy files.
