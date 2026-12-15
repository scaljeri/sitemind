# MCP

SiteMind exposes its index to AI clients over the [Model Context
Protocol](https://modelcontextprotocol.io). An agent connects, searches, and
gets passages back with their provenance — the page they came from, the source
they belong to, a deep link, and when the source last changed.

It hands over **retrieval, not answers**. Your client is already a language
model; it does not need a second one writing prose in between. The chat model
that powers the website plays no part here, and there is no `ask` tool. See
[Why there is no `ask` tool](#why-there-is-no-ask-tool).

## Turning it on

| Variable | Required | What it does |
| --- | --- | --- |
| `SITEMIND_MCP_TOKEN` | yes | Without it the `/mcp` endpoint does not exist. Not set is off, not open. |
| `SITEMIND_MCP_PORT` | no | Serve the machine-facing routes on their own port. Unset means they sit on the main port alongside the website. |

Use a different value from `SITEMIND_ACCESS_TOKEN`. That one is the write key
for uploading; MCP only ever reads, and a client that only reads should not
hold a key that can also write.

```bash
SITEMIND_MCP_TOKEN=a-long-random-string \
SITEMIND_MCP_PORT=8000 \
npm start
```

With `SITEMIND_MCP_PORT` set, port 80 carries the website and the endpoints the
browser itself calls, and port 8000 carries `/api/upload/*` and `/mcp` — the
surface that takes a token and is called by scripts and agents. That split
exists so you can restrict 8000 at the network level, with a separate Service
or a firewall rule, without touching the site. Leave the variable out and
everything shares one port, which is simpler when an ingress already routes by
path.

The split is complete in both directions: with it set, `/mcp` and
`/api/upload/*` are gone from the website's port, and the website's own
endpoints are gone from 8000. The two ports must differ, and the app refuses to
start if they are the same rather than quietly serving everything on one.

## Connecting

One endpoint, `POST /mcp`, speaking Streamable HTTP. It is stateless: every
request stands on its own, so a proxy that knows nothing about sessions is
fine, and so is a restart between two calls.

Most MCP clients accept a configuration of this shape:

```json
{
  "mcpServers": {
    "sitemind": {
      "type": "http",
      "url": "http://sitemind.internal:8000/mcp",
      "headers": { "Authorization": "Bearer a-long-random-string" }
    }
  }
}
```

From your own code, use an MCP client library rather than writing the protocol
by hand. With the TypeScript SDK (`npm i @modelcontextprotocol/client`):

```ts
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

const transport = new StreamableHTTPClientTransport(
  new URL('http://sitemind.internal:8000/mcp'),
  { authProvider: { token: async () => process.env.SITEMIND_MCP_TOKEN } },
);
const client = new Client({ name: 'my-agent', version: '1.0.0' });
await client.connect(transport);

const result = await client.callTool({
  name: 'sitemind_search_passages',
  arguments: { query: 'how do I request leave?' },
});
console.log(result.structuredContent.passages);
```

A wrong or missing token gives HTTP 401 before any tool runs. If the endpoint
returns 404, `SITEMIND_MCP_TOKEN` is not set on the server.

## Tools

The three tools are `sitemind_search_passages`, `sitemind_get_page` and
`sitemind_list_sources`. The prefix is there because a client mounts every
server it is given into one flat namespace, and `search` is what every other
retrieval server calls its search tool too — two tools with the same name and
the model picks one on a coin flip.

### `sitemind_search_passages`

Find passages. This is the one you will use.

| Argument | Type | Default |
| --- | --- | --- |
| `query` | string | required |
| `sources` | string[] | all sources |
| `limit` | integer | 8, capped at 25 |
| `offset` | integer | 0, capped at 200 |

Results arrive twice in the same response: as readable text in `content`, and
as data in `structuredContent`, under `passages` alongside the paging fields.
Each passage carries:

```json
{
  "pageId": 412,
  "text": "Leave is requested through the HR portal, at least two weeks in advance.",
  "title": "Requesting leave",
  "heading": "Procedure > Deadlines",
  "url": "https://wiki.example.com/hr/leave#deadlines",
  "source": "handbook",
  "sourceTitle": "Employee handbook",
  "sourceUpdated": "2026-03-11T09:14:00.000Z",
  "score": 0.0164
}
```

`pageId` is the handle you pass to `sitemind_get_page`. Treat it as opaque and
valid for this index only; it is not a stable public identifier. Deleting a
page retires its handle, even across restarts. Upgrading an older index keeps
existing handles, but cannot undo reuse that already happened. `url` already
carries the `#anchor` of the heading the passage sits under, so it is the link
to give a reader. `sourceUpdated` is what the source said about its own last
change, or `null` when it said nothing — `null` means unknown, never old.

Search is hybrid: keyword matching and vector similarity, fused, then weighted
by age. Passing `sources` restricts the search itself rather than filtering
afterwards, so asking for five passages from one source gives you five from
that source.

#### `score`

`score` is a Reciprocal Rank Fusion sum multiplied by the recency factor. It is
**not** a similarity and **not** a probability: a top hit sits around 0.035 and
nothing ever approaches 1. RRF scores *ranks*, and the ranks belong to the
candidate set of one query, so comparing a score from one response against a
score from another means nothing at all. Within one response it does say
something useful — where the numbers fall off a cliff is where the evidence
stops — and that is the only thing to use it for.

It appears in both halves of the response: in `structuredContent` and on a
`Score:` line in the text block. It used to sit only in the structured half, so
a text-only client ranked on something a structured client could not see.

#### Paging

Paging is **by rank, not by cursor**. `offset` skips that many ranks of the same
scored list, so `offset: 25, limit: 25` is ranks 26-50 of this query. Every call
rebuilds and rescores the whole ranking, so a page is a slice of a fresh ranking
rather than a fixed position in a frozen result set: if content changed in
between, two pages can overlap or skip. There is no cursor to hold on to, and
holding an offset across an upload is not safe.

Beside `passages` the response carries:

| Field | Meaning |
| --- | --- |
| `offset` | The rank the first returned passage sits at, counting from 0. |
| `count` | How many passages are in this response. |
| `total` | How many passages this query yielded. Exact when `hasMore` is false, a lower bound when it is true. |
| `hasMore` | Is there at least one more passage after this slice? |
| `nextOffset` | The `offset` for the next page, or `null` when this was the last one. |

`total` is deliberately not "how many chunks in the index match": scored
retrieval has no such number. Retrieval stops one rank past the page you asked
for, which is exactly enough to answer "was I cut off?" without paying for a
depth you did not ask for. `offset` caps at 200 — past a couple of hundred ranks
the passages have stopped answering the question, and a narrower query or a
`sources` filter is the real fix.

The text block ends with a line saying which ranks it holds and what to pass
next, so a text-only client can page as well:

```
[ranks 1-8 of at least 9; call again with offset=8 for the next 8]
```

#### An empty result

Zero passages has four causes, and the response says which one it was rather
than leaving you to guess:

| Cause | What the text block says |
| --- | --- |
| Nothing has ever been pushed | `The index is empty: no source has any pages yet…` |
| Every source you filtered on is empty | `…the source(s) you filtered on hold no pages at all: scratch (0 pages)…` |
| The sources do hold content, this query found nothing | `No passages matched this query within handbook (3 pages)…` |
| You paged past the end | `No passages at offset 100: this query yielded 9 passage(s) in total…` |

The distinction matters: "this is not documented" and "nothing was ever uploaded
here" are different findings, and an agent that cannot tell them apart will
report the first when the second is true.

### `sitemind_get_page`

Read one whole page after search pointed you at it.

| Argument | Type | Default |
| --- | --- | --- |
| `pageId` | integer | required |
| `maxChars` | integer | 50000, capped at 200000 |
| `offset` | integer | 0 |

Returns the same metadata plus:

| Field | Meaning |
| --- | --- |
| `text` | The window of the reassembled page. |
| `offset` | Character the window starts at (clamped to the page length). |
| `count` | Length of the window, in characters. |
| `totalChars` | Length of the whole reassembled page. |
| `truncated` | Is there more text after this window? |
| `nextOffset` | `offset` for the next window, or `null` at the end. |

So a long page is read in windows rather than cut off: `totalChars` says up
front how much there is, and following `nextOffset` until it is `null` gives you
the page exactly once, with nothing lost and nothing doubled. An `offset` past
the end is clamped rather than refused, so you get the length back instead of an
error. The text block carries the same in one line, whether or not the page was
cut off:

```
[characters 0-50000 of 132904; call again with offset=50000 for the next 50000]
```

Two things to know, because the text is not what you might assume.

**It is the indexed text, not the source file.** SiteMind does not keep the
original HTML. What you get back is what extraction made of it: tables as
markdown, navigation and footers removed, code in fenced blocks, and headings
written back as markdown `##` lines because they are stored apart from the text.
Good for reading, not a substitute for fetching the original.

**It is reassembled from overlapping chunks.** Chunks overlap on purpose so an
answer that straddles a boundary is not cut in half. Joining them back together
would repeat sentences, so the overlap is removed when the page is rebuilt.
That makes this a faithful reconstruction rather than a byte-for-byte original.
Character offsets are offsets into that reconstruction, and they are stable as
long as the page itself does not change.

### `sitemind_list_sources`

No arguments, and no paging: the complete source registry is returned under
`sources`, including empty sources. It combines config declarations and
persistent API registrations; new registrations are visible without restarting.
API-registered sources may also include a descriptive `url`:

```json
{
  "sources": [
    { "id": "handbook", "title": "Employee handbook", "pages": 412 },
    { "id": "jira", "title": "Jira", "pages": 0 }
  ]
}
```

Call this once at the start if you plan to use the `sources` filter. An unknown
id in `sources` is an error, and the error names the ids that do exist. A source
with `pages: 0` is declared but has had nothing pushed to it yet, so filtering
on it can only ever come back empty.

### Annotations

All three tools carry the same four hints, and all four are stated rather than
left on their defaults:

| Hint | Value | Why |
| --- | --- | --- |
| `readOnlyHint` | `true` | Nothing here writes. |
| `destructiveHint` | `false` | Defaults to `true`; leaving it out announced the opposite of the truth. |
| `idempotentHint` | `true` | Same arguments, same answer, for an unchanged index. |
| `openWorldHint` | `false` | Defaults to `true`. This is one closed local index; nothing is fetched from the outside at query time. |

## A typical exchange

1. `sitemind_list_sources` — learn what you can filter on. Optional, and
   cacheable for the lifetime of your agent.
2. `sitemind_search_passages` with the user's question. Read the passages. In
   most cases you are done here: the passages carry their own links and dates,
   so you can answer and cite without another call.
3. `sitemind_get_page` only when a passage is clearly the right page but you
   need more of it than the passage carries — a procedure whose steps run past
   the chunk boundary, a table you only saw part of.

Resist calling `sitemind_get_page` on every hit. Eight passages are a few
thousand characters; eight pages can be several hundred thousand. Resist paging
too: if `hasMore` is true and the first eight passages did not answer the
question, a better query almost always beats rank 9 through 16.

## Errors

Tool errors come back as MCP tool errors with a message meant to be read, not
as protocol failures. The ones you will actually meet:

| Situation | What you get |
| --- | --- |
| Empty `query` | An error saying the query is missing. |
| `limit` above 25, `offset` above 200, or an argument of the wrong type | A JSON-RPC error rather than a tool error: the schema rejects it before the tool runs. |
| Unknown id in `sources` | An error naming the known source ids. |
| `pageId` that does not exist | An error saying so; the page may have been deleted since your search. |
| `offset` past the end of a page | Not an error: an empty `text` clamped to `totalChars`, so you can see by how much you overshot. |
| Zero passages | Not an error either: a message saying *which* of the four causes it was. See [An empty result](#an-empty-result). |
| Embedding model unreachable | An error with the underlying reason. Search does not quietly fall back to keyword-only — a silently halved search is worse than a visible failure. |
| Server busy | An error telling you to retry shortly. Search shares its concurrency limit with the website, so an agent cannot starve visitors. |

An index configured without an embedding endpoint is a different case: that is
a deliberate setup, search runs on keywords alone, and it succeeds.

## Limits and deliberate omissions

**No resources, no prompts.** MCP supports both. SiteMind has no fixed document
list worth addressing and no prompt templates worth handing out, so the whole
surface is three tools.

**No writing.** Content enters through `POST /api/upload/<source>` with the
separate write token, driven by a script you run. Uploading is not an agent's
job: an incomplete push is never evidence that something was removed from the
source, and that judgement belongs to whatever produced the export.

**Reads are not access-controlled beyond the token.** Anyone holding
`SITEMIND_MCP_TOKEN` can search everything in the index, and the index inherits
the permissions of the account that exported into it. There is no per-user or
per-source authorization. In particular, `/mcp` ignores Keycloak roles
(`KEYCLOAK_REQUIRED_ROLES`, `KEYCLOAK_SOURCE_ROLES`, `sources[].roles`): the
token carries no user, so it reads every source, restricted ones included, and
the source listing and empty-result texts reveal their ids and counts. Hand the
token out accordingly.

## Why there is no `ask` tool

SiteMind's website answers questions with its own chat model. Exposing that as
an MCP tool would put two models in series: yours asks, SiteMind's reduces a
dozen passages to a paragraph, and yours receives prose instead of evidence.
You lose the passages, the scores and the ability to weigh conflicting sources
yourself, and you gain a dependency on a model you do not control and cannot
tune.

Retrieval is the part of SiteMind an agent cannot easily rebuild. The answer is
not.

## Evaluation

The measure of this server is not that the three tools exist but that an agent
holding nothing else can get work done with them. The ten questions below are
that test. They are read-only and independent, each needs several tool calls,
and each has one answer that can be checked by string comparison.

They are answered against a fixture corpus, so the answers never drift with real
content. The corpus is the JSON block below, and `tests/mcp-evaluation.test.mts` reads it
out of this file, uploads it, and solves all ten through `POST /mcp` — so a
change to the corpus that invalidates an answer fails the suite instead of
ageing quietly in a document nobody runs.

Four sources: `handbook`, `runbook`, `archive`, and `scratch`, which is
configured and deliberately left empty. The archive carries no `lastUpdated`
anywhere, because "unknown" and "old" have to stay distinguishable.

```json
[
  {
    "id": "hb-leave",
    "url": "https://wiki.example/handbook/leave",
    "title": "Requesting leave",
    "format": "markdown",
    "lastUpdated": "2026-03-11T09:14:00Z",
    "source": "handbook",
    "body": "## Notice period {#notice}\n\nLeave has to be filed at least 15 working days before the first day away. A shorter notice needs your manager to approve it in writing, and the approval is kept with the request.\n\n## Carry-over {#carry-over}\n\nUp to five unused days roll into the next calendar year. Whatever is left above that lapses on 31-03 and is never paid out in money.\n\n## While you are away {#away}\n\nHand your open tickets to a colleague and set an out-of-office reply that names them, so nobody has to guess who took over."
  },
  {
    "id": "hb-expenses",
    "url": "https://wiki.example/handbook/expenses",
    "title": "Claiming expenses",
    "format": "markdown",
    "lastUpdated": "2026-01-20T08:00:00Z",
    "source": "handbook",
    "body": "## Receipts {#receipts}\n\nAny single amount above 25 euro needs a receipt attached to the claim. Below that a line on the form is enough and nothing has to be scanned.\n\n## Cut-off {#cut-off}\n\nA claim filed before the 5th of the month is settled in that month's payroll run. Anything later waits for the next one.\n\n## Travel by car {#car}\n\nMileage is reimbursed at a fixed rate per kilometre, set once a year by the finance team and published on this page in January."
  },
  {
    "id": "hb-onboarding",
    "url": "https://wiki.example/handbook/onboarding",
    "title": "Your first week",
    "format": "markdown",
    "lastUpdated": "2025-11-02T12:00:00Z",
    "source": "handbook",
    "body": "## Equipment {#equipment}\n\nA laptop and a headset are waiting for you on your first morning. Anything beyond that goes through the equipment request form.\n\n## Accounts {#accounts}\n\nYour accounts are created the working day before you start, so you can log in on the first morning without waiting for anyone.\n\n## Buddy {#buddy}\n\nEvery newcomer is paired with a buddy for the first six weeks. The buddy is never your own manager."
  },
  {
    "id": "rb-restore",
    "url": "https://ops.example/runbook/restore",
    "title": "Restoring the index from a backup",
    "format": "markdown",
    "lastUpdated": "2026-05-04T16:30:00Z",
    "source": "runbook",
    "body": "## Before you start {#before}\n\nStop the application first. Copying the database while it is running loses everything that is still sitting in the write-ahead log, and that loss is silent.\n\n## Steps {#steps}\n\n1. Scale the deployment down to zero replicas.\n2. Confirm that no write-ahead log file is left beside the database.\n3. Copy the backup onto the volume.\n4. Start one replica and watch the log until it reports the index open.\n5. Run one query to confirm that the vectors load.\n\n## Afterwards {#after}\n\nPush the most recent export again. A restore never contains what arrived after the backup was taken, and nothing else will notice the gap."
  },
  {
    "id": "rb-tokens",
    "url": "https://ops.example/runbook/tokens",
    "title": "Rotating the access tokens",
    "format": "markdown",
    "lastUpdated": "2026-06-18T10:05:00Z",
    "source": "runbook",
    "body": "## Which tokens exist {#which}\n\nThere are two and they are deliberately different values. The write token lives in SITEMIND_ACCESS_TOKEN and guards uploading. The read token lives in SITEMIND_MCP_TOKEN and guards the machine-facing read endpoint.\n\n## Order of work {#order}\n\nRotate the read token first: nothing depends on it except the agents, and they fail loudly and immediately. Rotate the write token second, inside a window in which no export is running.\n\n## After rotating {#after}\n\nRun one upload of a single item to prove that the write path still works before you walk away."
  },
  {
    "id": "rb-embed",
    "url": "https://ops.example/runbook/embedding",
    "title": "Scaling the embedding pool",
    "format": "markdown",
    "lastUpdated": "2026-02-14T07:45:00Z",
    "source": "runbook",
    "body": "## When to scale {#when}\n\nScale up when an upload spends most of its time waiting for a slot rather than waiting for the database to commit.\n\n## What not to do {#dont}\n\nMore requests in flight than there are slots buys nothing. Measured on the same export: four in flight gave 5.4 items per second, two in flight gave 7.8 items per second."
  },
  {
    "id": "ar-plugins",
    "url": "https://old.example/plugins",
    "title": "Plugin framework",
    "format": "markdown",
    "source": "archive",
    "body": "## Status {#status}\n\nThe plugin framework was removed in version 3.0 and nothing replaced it. Requests to bring it back are closed without discussion.\n\n## What to do instead {#instead}\n\nEverything that used to be a plugin is now a separate service sitting behind the gateway, with its own deployment."
  },
  {
    "id": "ar-themes",
    "url": "https://old.example/themes",
    "title": "Theme packs",
    "format": "markdown",
    "source": "archive",
    "body": "## Status {#status}\n\nTheme packs stopped being built after version 2.4. The last pack that was ever published is called Meadow, and it is still downloadable from the archive."
  }
]
```

The `source` field on each item is how the fixture says where it belongs; the
real upload API takes it from the URL path instead, so an uploader never sends
it.

### The ten questions

Answers also live in `docs/mcp-evaluation.xml`, in the format the evaluation
harness reads.

| # | Question | Answer |
| --- | --- | --- |
| 1 | Exactly one of the configured sources has never had a page pushed into it. Give its id. | `scratch` |
| 2 | One source holds only pages whose last reported change date is unknown. Give that source's title exactly as it is configured. | `Decommissioned wiki` |
| 3 | Of every page that does report a change date, which one reports the oldest? Give the page title. | `Your first week` |
| 4 | Above which single amount in euro does a claim need a receipt attached? Answer with digits only. | `25` |
| 5 | Unused leave beyond the carry-over limit disappears on a fixed date each year. Give that date as DD-MM. | `31-03` |
| 6 | The operations page about getting a copy of the database back into service breaks the work into a list of steps. How many steps does that list hold? | `5` |
| 7 | Of the two tokens the runbook says to rotate, one goes first. Name the environment variable that holds it. | `SITEMIND_MCP_TOKEN` |
| 8 | The decommissioned wiki names the final release in a line of visual add-ons. What is that release called? | `Meadow` |
| 9 | The runbook quotes two measured throughput figures for uploading in parallel. Give the higher one, in items per second. | `7.8` |
| 10 | Search returns a deep link for the section that fixes the monthly deadline for reimbursement claims. What is the fragment identifier, without the `#`? | `cut-off` |

None of them is a single lookup. Questions 1, 2 and 3 need
`sitemind_list_sources` and then one search per source, paged to the end, to read
the dates off the passages — and question 3 turns on `null` meaning *unknown* and
not *old*, so an undated page must not win it. Question 6 needs a search to find
the page and then `sitemind_get_page`, because the list of steps runs past a
chunk boundary and no single passage holds all of it. Question 7 is two hops
inside one page: which token goes first, and only then which variable holds that
one. Questions 4, 5, 8 and 9 deliberately avoid the words the corpus uses.
Question 10 asks for something that exists only in the passage metadata and not
in the text at all.

Two things the test does *not* prove, and it says so in its own comments. It runs
against the stub model server from `tests/helpers.mts`, whose embeddings are
meaningless, so only the BM25 half of the hybrid does real work there — this is
an answerability test, not a retrieval-quality test. And an agent will not
necessarily find the page on its first phrasing; some solvers try a second one,
exactly as an agent would. To grade a real model instead of a solver, run the
`mcp-builder` harness against a live server with the corpus loaded:

```bash
python scripts/evaluation.py -t http \
  -u http://127.0.0.1:8000/mcp \
  -H "Authorization: Bearer $SITEMIND_MCP_TOKEN" \
  docs/mcp-evaluation.xml
```
