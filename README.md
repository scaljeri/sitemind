# SiteMind

> Give your static site a mind.

SiteMind receives documents through an upload API, indexes them in SQLite and
answers questions with citations. The app does not fetch websites or exports by
itself. Your own exporter supplies the content — from Jira, Confluence, a static
site or a collection of notes, for example.

```text
exporter → upload → extraction → chunks → embeddings → SQLite
question → question embedding → keywords + vectors → context → model → answer
```

The models run on Ollama or on an OpenAI-compatible model server. Content is sent
to the configured model endpoints; use local endpoints if the content has to stay
on your own machine.

## Getting started

Node 24 or newer is required.

```bash
npm ci
ollama serve
ollama pull bge-m3
ollama pull mistral-small:24b
```

Put `SITEMIND_ACCESS_TOKEN` in your environment or in `.env` and start the app:

```bash
npm start
# http://127.0.0.1:4173
```

`npm start` is three processes (`npm` → `sh -c` → `node`), and a signal sent to
npm's PID alone never reaches the app: SIGTERM or SIGHUP leaves it running as an
orphan with its WAL open. A terminal's Ctrl+C signals the whole group and is fine.
Under a supervisor that signals one PID (systemd with `KillMode=process`, a plain
`kill <pid>`), run `node --import tsx src/server.ts` instead, as the Dockerfile
does — not the bare `tsx` binary either, which does not pass SIGHUP on at all.

Without a token the upload and delete routes do not exist. The search routes stay
available. The server remains reachable while the model server is not ready yet,
and it retries the connection. No crawl starts automatically.

The example config contains the source `astro-docs`. Create a JSON export and
upload it:

```bash
node scripts/upload.js --source astro-docs ./export
```

A file contains a single item or an array of items:

```json
{
  "id": "plugins",
  "url": "https://example.test/plugins",
  "title": "Configuring plugins",
  "lastUpdated": "2026-09-10T12:00:00Z",
  "format": "markdown",
  "body": "## Configuration\n\nAdd the plugin to the configuration and restart the application."
}
```

See [docs/README.md](docs/README.md) for the item format and examples per source
system, and [embedding/README.md](embedding/README.md) for the embedding
endpoint.

## Built-in help

`help/sitemind.md` (how SiteMind works) and `help/keycloak.md` (login and
per-source access) ship with the app. At startup, after the server listens,
the app indexes them itself as the hidden source `sitemind-help`: always
searched whatever sources are selected, visible to everyone, absent from the
source picker, the statistics and `sitemind_list_sources`. Citations show
"SiteMind help" and link to `/help/<name>`, where the file is served rendered.
Unchanged files are skipped on the next start. `"help": false` at the top
level of the config switches it off and removes its pages at the next start;
the id `sitemind-help` is reserved.

## Large imports

By default the upload script sends at most **50 items per request**, with **four
requests at a time** and a target limit of **1 MiB of JSON per batch**. It reads
files and JSON arrays item by item and holds at most four active batches plus one
upload buffer. A large array file does not have to fit in memory as a whole. A
single item may contain at most 64 MiB of JSON input; larger items are rejected
locally, after which the remaining items continue. The app's own limit may be
lower.

```bash
node scripts/upload.js --source astro-docs ./export --batch-size 50 --concurrency 4
```

- `--batch-bytes`: upper bound for batches; a single larger item goes on its own.
  The server reports its own limit when you sign in. On HTTP 413 the script
  splits a batch further; an individual item that is too large is reported as a
  failure.
- `--timeout`: seconds of silence from the app before a request is given up on,
  120 by default. The app streams each item's outcome and a keep-alive line every
  15 seconds while it works, so a batch that embeds for an hour is fine; against
  an older app without streaming it is the deadline of the whole request. Items
  that have started when a client gives up are still committed by the app (in
  groups of whatever finished within ~15 ms). After a timeout or a broken
  connection the script asks the fingerprint check which items did land and
  counts those as `new` or `updated` (or `recovered` when the app cannot say
  which); a lost item whose connection broke is sent once more.
- `--concurrency`: without this flag the app's number of embedding slots
  (`server.embedConcurrency`) is the ceiling. More concurrent requests than slots
  produce no extra throughput, only waiting time within the deadline.
- Ctrl+C (and SIGTERM or SIGHUP) aborts the requests in flight, sends nothing new
  and prints the summary so far: handled, in flight and not sent (exit code 130,
  143 or 129). Running the same command again resumes: whatever is already
  stored is skipped, and it verifies what was in flight.
- Two items with a different `id` but the same `url` are both stored, as two
  pages. The script counts them in the final line; check your export when it
  does.
- HTTP 429 and 5xx are retried within limits: a 429 up to eight times over about
  four minutes, a 5xx or a refused connection three times. Each pause is the
  longer of `Retry-After` and the backoff, at most 60 seconds, with a small
  random spread.
- On a repeat run the script first compares fingerprints and only sends changed
  documents. `--no-check` turns that optimization off; `--force` skips both the
  check and vector reuse. An empty source receives documents right away. An older
  app without this capability receives ordinary uploads.
- Progress is shown on fixed terminal lines: a bar with a percentage and
  `(processed out of total)`, below it skipped/failed/updated/new and then
  items/second and ETA. The final block shows requests, bytes, retries and server
  times; concurrent work overlaps, so those times do not add up to the wall-clock
  runtime.

A visible counting phase first counts the number of items, including items inside
JSON arrays. It streams at most four files at a time and releases every item after
counting it. That costs an extra read pass, so the upload can show an exact total.
Use an unchanged export during the run; if files do change, the counter is
corrected. Streams and FIFOs are not read in advance: their total stays `?` until
they have been read.

Invalid regular JSON files are discovered while counting and rejected before the
upload starts. If a file changes afterwards, or an error appears in a FIFO, then
earlier items may already have been processed: a file is not a transaction.

```text
[#########---------------------------] 25% (5000 out of 20000)
Skipped:   120   Failed:     3   Updated:    77   New:  4800
8.2 items/s   ETA: ~1830s
```

The bar counts finished items, failures included. Rejected input counts under
`Failed`; an unreadable or invalid JSON file counts as one failure. Individual
item lines appear only with `--verbose`, above the progress. Failure details are
also listed at the end. With redirected output you get periodic snapshots without
terminal control codes; `--quiet` shows only the final result.

The app bundles embedding input from several items, bounded by count and by bytes.
On a small change, vectors of identical chunks stay usable within the same item
and model. Title and heading context are part of that. Storage stays atomic per
item, and concurrent changes to the same `(source, id)` keep being executed one
after another. SQLite statements are reused.

Existing databases automatically get an `input_hash` column. The first repeat
import fills it in through ordinary uploads, preserving existing embeddings for
unchanged content; later runs can send fingerprints only.

Measure the upload pipeline with temporary data and a simulated model server:

```bash
npm run benchmark:upload -- 200
```

This compares the current code with one item per request and one concurrent
request against the bulk defaults and a repeat import. The stub waits 25 ms per
embedding request; every upload and check request gets an extra 20 ms of delay. A
measurement with 200 single-chunk items gave 11.81 s serially, 0.41 s for the bulk
import (8 embedding requests instead of 200), and 0.12 s on a repeat run. This
shows pipeline overhead; the gain with a real model depends on hardware, text
length and batch capacity. The benchmark never opens your own index.

## Identity, updating and deleting

**An item is identified by `(source, id)`.** That combination updates the same
item on a following upload. A different source or ID is a different item, even
when the URL is the same. URL is metadata and the destination of a citation; it
does not determine which item gets overwritten.

The app keeps a hash of content, title and format. Identical content is skipped.
If only the URL or `lastUpdated` changes, the metadata is updated while the
existing embeddings are kept. Different content or a different embedding model is
indexed again. `--force` processes identical content as well. The API reports
duplicate IDs within the same request; the upload script checks IDs across the
whole import. Different IDs may share the same URL. Records without a content hash
are processed once, even when the date is unchanged.

An item left out of an upload is not deleted: the API cannot know whether you are
offering a complete export or a single change. So delete a vanished item
explicitly:

```bash
curl -X DELETE \
  -H "Authorization: Bearer $SITEMIND_ACCESS_TOKEN" \
  http://127.0.0.1:4173/api/upload/astro-docs/plugins
```

The response contains `status: "deleted"` or `"not_found"`. Repeating is safe; the
other sources and items stay in place. URL-encode source and ID as a path segment.
An upload without usable text reports `failed` and keeps the existing page.
Deleting is done explicitly through DELETE.

To prevent uncontrolled expansion, extraction accepts at most 256 columns, 10,000
rows, 100,000 expanded cells (including the Markdown separator row) and 2 million
characters per table. The whole document may contain at most 8 million extracted
characters. Exceeding that reports `failed` with the reason; split the item up in
that case. Other items in the batch are still processed.

Removing a whole source from `sources[]` cleans up its content at the next server
startup. So keep source IDs stable. A title may change.

Existing databases with globally unique URLs are converted atomically when opened.
Page IDs, chunks, embeddings and metadata are preserved. An even older database
with the column `site` asks you to supply the content again under explicit source
IDs.

## Configuration

`sitemind.config.json` holds the configuration. You pick a different file with
`SITEMIND_CONFIG=./other-config.json npm start`.

```json
{
  "title": "SiteMind",
  "subtitle": "Your site thinks along with you",
  "sources": [{ "id": "astro-docs", "title": "Astro documentation" }],
  "chat": {
    "host": "http://127.0.0.1:11434",
    "model": "mistral-small:24b",
    "protocol": "auto",
    "temperature": 0.2,
    "numCtx": 8192,
    "maxTokens": 1500,
    "startupTimeoutMs": 30000,
    "keepAlive": "10m",
    "warmup": true,
    "foldSystemPrompt": false,
    "firstTokenTimeoutMs": 600000,
    "preload": true
  },
  "embed": {
    "host": "http://127.0.0.1:11434",
    "model": "bge-m3",
    "protocol": "auto",
    "keepAlive": "10m"
  },
  "chunk": { "targetChars": 1400, "overlapChars": 200, "minChars": 120, "stripTopLevelChrome": true },
  "search": {
    "candidates": 60,
    "topK": 8,
    "minScore": 0,
    "minVectorScore": 0.35,
    "recencyBoost": 0.05,
    "recencyHalfLifeDays": 365
  },
  "server": {
    "port": 4173,
    "host": "127.0.0.1",
    "maxUploadBytes": 8388608,
    "questionConcurrency": 2,
    "uploadConcurrency": 4,
    "uploadItemConcurrency": 24,
    "embedConcurrency": 2,
    "embedBatchSize": 32,
    "embedBatchBytes": 131072,
    "maxQueuedRequests": 16
  },
  "answerLanguage": "auto",
  "dbPath": "data/index.db",
  "help": true
}
```

- `protocol`: `auto`, `ollama` or `openai`. An empty model name is discovered.
- `embed: null`: uploading and searching without vectors, through FTS5 only.
  Without FTS5 *and* without an embedding provider, searching is unavailable.
- `numCtx`: context window. For an OpenAI-compatible server this has to match its
  configured window. `maxTokens` is reserved in full before context selection. The
  token estimate uses UTF-8 bytes and a safety margin; the exact tokenizer stays
  model-dependent.
- `minVectorScore`: cosine lower bound before RRF, from 0 to 1. The default of 0.35
  is a starting value, not a certainty calibrated for every model. Keyword matches
  remain valid in their own right. Tune the bound against your own evaluation
  questions.
- `minScore`: lower bound after RRF, before recency weighting; this is not a cosine
  score. With equal weights the maximum is roughly 0.033 for two search methods.
- `recencyBoost`: influence of age, from 0 to 1; 0 disables it. Items without a
  date weigh in neutrally. Keep it small: it multiplies RRF scores that differ
  by only a few percent per rank, so 0.15 already let a brand-new but unrelated
  page climb about twenty places.
- `maxUploadBytes`: upper bound for the whole HTTP upload request, 8 MiB by
  default.
- `firstTokenTimeoutMs`: how long an answer may take to its first token (model
  load, queueing, prompt evaluation); 10 minutes by default. After the first token
  a minute of silence ends the answer. A timeout while the model server still
  answers does not put the app offline.
- `preload`: Ollama only. Starts loading the chat model, with the same
  `keepAlive` and `numCtx`, while the search for a question runs.
- `questionConcurrency` and `uploadConcurrency`: maximum active work per category.
  `questionConcurrency` bounds searches (site, `/api/search`, MCP) and, as a
  separate queue, streaming answers: a long answer no longer blocks a search.
  Changes to the same item are always serialized.
- `uploadItemConcurrency`: maximum active items per upload request (24 by
  default). With four active requests that means at most 96 items being
  processed at once. Their embeddings still share `embedConcurrency` requests;
  the rest is extraction and storage, which a fast embedder leaves as the
  bottleneck.
- `embedBatchSize` and `embedBatchBytes`: at most 32 texts and 128 KiB of UTF-8
  text per document embedding request. A single larger text goes on its own; a
  model that rejects a batch with 400/413/422 is retried with smaller batches.
  On a slow embedder (a CPU) the app shrinks batches further, to about two
  seconds of work each, so that a question during an upload waits for at most
  one short batch; on a CPU that costs no throughput.
- `embedConcurrency`: how many embedding requests the app sends to the embed
  server at once, for questions and documents together. Set it to what the
  server really computes in parallel. Document batches use every slot, except
  for 30 seconds after a question: then they leave one free, so the follow-up
  questions do not wait behind them. The first question after a quiet spell
  waits for the first batch to finish, which the batch sizing keeps short. The
  default of 2 suits a CPU Ollama, which computes one request at a time.
  A GPU server that runs several requests in parallel (Ollama with
  `OLLAMA_NUM_PARALLEL=4`, vLLM, TEI) indexes faster with `"embedConcurrency":
  4`; more slots than the server computes in parallel give no extra throughput.
  The embed deadline counts from the host's last answer to one of the app's
  requests, so a request that waits behind another inside the server does not
  time out on that wait.
- `maxQueuedRequests`: maximum waiting requests per queue. A full queue yields
  HTTP 429, or an error event on an SSE stream that is already open.

Environment variables: `SITEMIND_CHAT_HOST`, `SITEMIND_CHAT_MODEL`,
`SITEMIND_EMBED_HOST`, `SITEMIND_EMBED_MODEL`, `SITEMIND_HOST`, `SITEMIND_PORT`,
`SITEMIND_DB_PATH` (beats `dbPath` in the config),
`SITEMIND_ACCESS_TOKEN`, `SITEMIND_MCP_TOKEN`, `SITEMIND_MCP_PORT`, `SITEMIND_VECTOR_CACHE_MIB`,
`SITEMIND_KEYCLOAK_ISSUER`, `SITEMIND_KEYCLOAK_BACKCHANNEL_URL`, `SITEMIND_PUBLIC_URL`
(beat the Keycloak addresses in the config; see [docs/AUTH.md](docs/AUTH.md)) and
`SITEMIND_CONFIG`. The specific host variables beat the fallback on
`OLLAMA_HOST`. See also [.env.example](.env.example).

## Answers and source selection

`?q=…` shows a generated HTML page. `?q=…&refs=true` shows Markdown with
citations. Both modes preserve `?sources=a,b` and `?lang=nl`. The interface speaks
Dutch, English, German, French and Spanish. The chosen language also steers the
answering model.

The HTML is sanitized against an allowlist. The formatting vocabulary lives in
[skills/page-render.md](skills/page-render.md), [public/page.css](public/page.css)
and [public/sanitize.js](public/sanitize.js). Keep those three in step when you
change something. The prompt text is re-read when the file's timestamp changes.

A stream without a closing message, or one that hits a token limit, is reported as
incomplete. Text already received stays readable; it is not presented as a
successful answer. Closing a connection cancels waiting work and model requests.
With shared question embeddings the model request stops as soon as the last
interested visitor leaves.

## Measuring performance and search quality

For every passage the answering model gets the page title, section, source, URL and
real modification date from `lastUpdated`. The upload date does not count as a
change in content. Missing dates stay explicitly unknown. Recency already weighs
into the search ranking through `recencyBoost` (0.05 by default) and
`recencyHalfLifeDays` (365); these values were measured on a small corpus and are
not a calibration for every dataset.

Both answer modes get the same instructions for content and tone: answer the
question directly, prefer more recent information when content is comparable, but
take audience, version, status and effective date into account. Conflicts have to
stay visible, with citations to both pages. A recent edit is not in itself proof
that an old rule has lapsed.

Identical passages within the same page and section do not take up an extra result
slot. The source metadata counts in full toward the estimated context budget. Only
passages actually handed to the model appear as sources. General style instructions
steer toward a natural, human and businesslike tone. Titles and phrasing follow
from the question and the content; there are no fixed titles or topic-bound answer
formulas. The opening makes the topic and the answer clear. There is no minimum
length that would require filler. These are model instructions; test the actual
answers against your own questions and expected source pages as well. The
regression tests guard ranking, metadata hand-off, deduplication and context
budget, not free-form model output.

SQLite retrieval and vector search run in a separate worker. Vectors are cached per
page; an upload reloads only the changed page. The source filter is applied before
loading. `search.vectorCacheMiB` bounds the cache; the shipped config sets 4096,
and `SITEMIND_VECTOR_CACHE_MIB` overrides it per host. 0 turns caching off. The
bound is a ceiling and not a reservation: the cache fills lazily, one page at a
time, so a bound above what your index needs costs nothing. Full is full —
nothing is evicted to make room, because a search scans the pages in a fixed
order and LRU would throw away exactly the page that is due again shortly. Room
comes free through revision invalidation. Pages with more than 8 MiB of vectors
are read in bounded blocks. Cancellation is checked during loading as well. The
cache reacts to changes made by another app process through durable change
markers. Every cached page is scanned in full: a Cauchy-Schwarz bound in front of
the cosine pruned 0% of blocks on real data and cost 18-21%, so it is gone.

The raw vector matrices use `chunks × dimensions × 4` bytes; the cache bound also
counts chunk-ID arrays. Temporary read buffers, metadata and SQLite fall outside
that bound. Question embeddings have an LRU cache of at most 256 questions and
five minutes; identical concurrent questions share that work. The browser redraws
the growing text at most ten times per second.

```bash
npm run benchmark
npm run benchmark -- 100000
```

The benchmark only ever creates temporary synthetic databases. It measures
cold/warm vector searches, searching after an upload, and the delay of a timer on
the main thread while the worker searches. Embedding and generation time are not
included.

For real search quality, create your own file with expected source URLs:

```json
[
  { "question": "How do I configure plugins?", "expectedUrls": ["https://example.test/plugins"] },
  { "question": "What does a flight to Mars cost?", "expectedUrls": [] }
]
```

An empty list means there is no answer in the index. With `sources` you can pin the
source selection per evaluation question. See
[tests/fixtures/relevance.json](tests/fixtures/relevance.json) for an example;
adapt the content and the expectations to your own index.

```bash
npm run evaluate -- ./questions.json http://127.0.0.1:4173
```

The evaluator reports recall within the configured top-K, correct rejection of
unanswerable questions, and average retrieval time. Compare different
`minVectorScore` values against the same questions, including paraphrases and
exact codes. The score bound does not prove that every sentence the model writes is
covered by the sources.

## Endpoints

| Endpoint | Function |
| --- | --- |
| `GET /api/config` | Public configuration and sources |
| `GET /api/status` | Index size, model connection, search worker and store writer health; always 200 |
| `GET /api/health` | Liveness: 503 once the search worker or the store writer has stopped for good |
| `GET /api/stats` | Statistics per source |
| `GET /api/search?q=…` | Retrieval with sources and rankings |
| `GET /api/ask?q=…` | SSE: `mode`, `sources`, `token`, followed by `done` or `error` |
| `GET /help/:name` | A shipped help file, rendered; the link target of a help citation |
| `POST /api/ollama/reconnect` | Check the model connection again |
| `GET /api/upload` | Check the token and list the sources; Bearer token required |
| `POST /api/upload/:source` | Receive a single item or an array; Bearer token required |
| `POST /api/upload/:source/check` | Compare fingerprints without uploading documents; Bearer token required |
| `DELETE /api/upload/:source/:id` | Delete a single item explicitly; Bearer token required |
| `POST /mcp` | MCP over Streamable HTTP; exists with `SITEMIND_MCP_TOKEN` or with auth provider `keycloak` |
| `GET /auth/login`, `GET /auth/callback`, `POST /auth/logout` | Browser login; only with auth provider `keycloak` |
| `GET /.well-known/oauth-protected-resource[/mcp]` | RFC 9728 metadata for MCP clients; only with auth provider `keycloak` |

## Login and per-source access

A source can be limited to people with a role: `{ "id": "hr", "title": "HR",
"roles": ["hr"] }`. A source without `roles` stays visible to everyone,
anonymous visitors included; one with roles to whoever holds at least one of
them. Who someone is comes from `auth.provider`: `none` (the default, nobody
logs in — and then `roles` is a startup error), `keycloak` (OpenID Connect
login in the browser, Bearer tokens for the API and MCP), or `builtin` (reserved,
not implemented, refuses to start). An invisible source behaves exactly like one
that does not exist, in the answer, the citations, search, statistics and every
MCP tool. Uploads keep using `SITEMIND_ACCESS_TOKEN` and are not affected.

`docker compose up --build` starts a local Keycloak with demo users alice (hr),
bob (engineering), carol (no roles) and dave (hr, inherited from the group
`HR`). See [docs/AUTH.md](docs/AUTH.md); whether to use groups or roles in
Keycloak is in [help/keycloak.md](help/keycloak.md#roles-or-groups).

## MCP

The index can also be reached as a set of tools for an AI client:
`sitemind_search_passages`, `sitemind_get_page` and `sitemind_list_sources`
over the Model Context Protocol. Set
`SITEMIND_MCP_TOKEN` and the route exists; with `SITEMIND_MCP_PORT`, `/mcp` and
`/api/upload/*` move to a port of their own, so you can shield them separately.
See [docs/MCP.md](docs/MCP.md).

## Tests and files

```bash
npm run typecheck
npm test
```

The tests use temporary databases and local model stubs. No running Ollama model is
needed. The HTTP integration tests also check upload decisions, metadata updates,
deletions, migration preservation and incomplete answers.

`src/server.ts` starts the process; `src/app.ts` builds the testable Fastify app.
`src/ingest.ts` decides about reuse and updates. `src/store.ts` manages SQLite
(opening and migrations in `src/store-schema.ts`, the vector cache in
`src/vector-cache.ts`),
`src/search-worker*` the worker and `src/search.ts` the ranking.

## Docker and backups

```bash
docker build -t sitemind .
docker run -p 4173:4173 -v sitemind-data:/data \
  -e SITEMIND_CHAT_HOST=http://modelserver:11434 \
  -e SITEMIND_EMBED_HOST=http://modelserver:11434 \
  -e SITEMIND_ACCESS_TOKEN sitemind
```

The container listens on `0.0.0.0` by default. Use a persistent volume for `/data`
(the image sets `SITEMIND_DB_PATH=/data/index.db`); the index is not in the image.
In Kubernetes that is one `volumeMount` on `/data` with `fsGroup: 10001`;
`k8s/deployment.yaml` is a complete example (Secret, PVC, Deployment with
`Recreate`, ClusterIP Service) with the reasoning included. The healthcheck and
the livenessProbe use `GET /api/health`, which ignores the model server (a model
outage does not cause a restart loop) and answers 503 only once the search worker
or the store writer has stopped for good. A shutdown with an upload in flight may
take up to 40 s; give `docker stop` `-t 45` (the manifest sets
`terminationGracePeriodSeconds: 45`).

SQLite uses WAL. For a simple consistent backup: stop the app and then copy the
whole data directory. Separate copies of a live database and its WAL files taken at
different moments are not a consistent snapshot. For online backups, use SQLite's
backup functionality. Keep a backup available before a database migration or a
change of source IDs.
