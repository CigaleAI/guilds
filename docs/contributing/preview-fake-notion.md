# Preview with a fake Notion

A preview ([CI](development.md#ci)) can carry a fake Notion and a
scripted coach model, so a reviewer can walk the Studio and Builder
Notion flows in the browser: grant a read, allow one write, decline
one, lose an answer, connect the login to another workspace.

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

This label cannot be combined with `preview-fake-mcp`,
`preview-instances-hold`, or `preview-runs-history`, which also set the
organisation's **Local endpoint** provider: the preview is refused
before anything starts.

## What it holds

| | Value |
| --- | --- |
| Coach model | `local/fake-coach`, on the **local** provider. It is never the organisation's default: choose it when you start a session |
| Notion login | `conn_previewfakenotion`, account `test-fake-workspace`, an organisation login of the platform's Notion connector |
| Second login | `conn_previewspoofnotion`, account `test-spoof-workspace`, of the organisation's own server `notion_hq`, which is also named Notion |
| Parent page | `7e570000-0000-4000-8000-000000000001`, `test-preview-parent`, in `test-fake-workspace` |
| Notes page | `7e570000-0000-4000-8000-000000000002`, `test-preview-notes`, under the parent page |
| Second workspace | `test-fake-workspace-b`, with the page `7e570000-0000-4000-8000-0000000000b1`, `test-preview-parent-b`. No login is connected to it at first |

The orchestrator's connector traffic goes through the container's
proxy (`ADAPTER_PROXY_URL`). The proxy answers
`http://notion.fake.invalid:8084/mcp` itself and tunnels other hosts. It
refuses private, loopback, and link-local addresses, and Notion's own
hosts.

The fake is also the authorization server of its logins. The
orchestrator's OAuth requests use no proxy. They reach the fake on a
network that only the two containers share, where `notion.fake.invalid`
is its name. The sign-in page opens in the browser at
`/__fake-notion/authorize` and offers the two workspaces. A login's token
opens the pages of the workspace it was issued for and no others.

The seeded logins hold a random token made for this preview, and each
sign-in gets one of its own. The fake issues no refresh token. Page links in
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
| `fake: connect` | In the Builder, shows the card that connects Notion to the organisation |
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

## Call log and controls

Open `/__fake-notion/` on the preview's URL, behind its password. The
page links to the call log and the workspaces, and has a button for each
`POST` below:

| Request | Does |
| --- | --- |
| `GET /__fake-notion/calls` | Shows each tool call that arrived, in order: `total`, `by_tool`, and per call its `workspace` (`null` when its token was refused), tool, arguments, and `outcome` (`answered`, `error`, `held`, `dropped`). `tools_list` counts tool listings apart |
| `POST /__fake-notion/calls/reset` | Empties the log |
| `GET /__fake-notion/workspaces` | Shows each workspace's pages, with their content |
| `POST /__fake-notion/sign-out` | Takes back every token of one workspace, those of both seeded logins included for `test-fake-workspace` |

A call sent twice is in the log twice. The log holds no token.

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

### Connect to another workspace

Do this part after the ones above: it signs out both seeded logins.

1. **Leave an edit pending on each surface.** Open two windows side by
   side: a Studio session with the guild `preview`, and a Builder session
   whose recipe was not applied. In each, with a grant, send
   `fake: create 7e570000-0000-4000-8000-000000000001 test-reconnected | No.`
   Decide neither card, and keep both windows visible until step 5.
2. **Sign the login out.** In a third window, open `/__fake-notion/` and
   choose **Sign out test-fake-workspace**. Then open
   **Settings › Tools** and choose **Test** on the Notion card with the
   account `test-fake-workspace`. Pick the search function, enter the
   query `test`, and choose **Call**: it fails with "connection is
   disconnected". The login keeps its id, `conn_previewfakenotion`.
3. **Connect it to the second workspace.** In the third window, start
   another Builder session with `local/fake-coach` and send
   `fake: connect`. On the card, choose **Connect Notion**, then
   **Open sign-in window**, and pick `test-fake-workspace-b`. The card
   says that Notion is connected, and **Settings › Tools** shows the
   account `test-fake-workspace-b`.
4. Open `/__fake-notion/workspaces` and note the pages. On
   `/__fake-notion/`, choose **Empty the call log**.
5. **Click the old approvals.** Choose **Allow once** on the Studio
   card, then on the Builder card. Each reads "Access unavailable.
   Nothing was written." (state `expired`).
6. Open `/__fake-notion/calls`: `total` is 0. Open
   `/__fake-notion/workspaces`: neither workspace has a page named
   `test-reconnected`, and the pages are those of step 4.
7. **New access works.** In either session, send `fake: request` with
   `fake: fetch 7e570000-0000-4000-8000-0000000000b1` on the next line,
   and grant the read. The coach replies with the second workspace's
   page.

To walk it again the other way, sign out `test-fake-workspace-b`, use
its page in step 1, and pick `test-fake-workspace` in step 3.

### Disconnect

Do this part last: it ends the fake login for the rest of the preview.
Start the preview again to restore it. The steps name the workspace the
login starts with. While it is connected to `test-fake-workspace-b`, use
that account and its page `7e570000-0000-4000-8000-0000000000b1`.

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
conversation again after the login was disconnected, or connected again,
shows the card already expired, without **Allow once**.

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
covers neither the browser nor the Compose and Caddy files, and its
orchestrator reaches the fake's authorization server through the proxy.
