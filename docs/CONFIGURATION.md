# Configuration

The full reference. The [README](../README.md) lists only the settings you need
to get started.

`sitemind.config.json` holds the configuration. You pick a different file with
`SITEMIND_CONFIG=./other-config.json npm start`. An unknown key — at the top
level or inside a section — is a startup error that names the known keys.

## The whole file, with defaults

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
    "vectorCacheMiB": 512,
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

`chat.model` has no built-in default (empty means "discover it"); the shipped
config sets `mistral-small:24b`. `search.vectorCacheMiB` defaults to 512; the
shipped config sets 4096. `auth` is left out above: without it the provider is
`none`.

## Top level

- `title`, `subtitle`: the name and tagline shown on the site.
- `sources`: the document collections, each `{ "id", "title", "roles"? }`.
  - `id`: letters, digits, `.`, `_` and `-`. It is permanent: every uploaded page
    is stored under it, and changing it orphans that content (the next startup
    cleans it up). Upload to it with `POST /api/upload/<id>`. `sitemind-help` is
    reserved.
  - `title`: the name in the source picker and on citations. May change at any
    time; it takes effect at the next startup.
  - `roles`: optional. Only people holding at least one of these roles see the
    source. Without `roles` everyone sees it, anonymous visitors included. Needs
    `auth.provider` `keycloak`; under `none` it is a startup error. See
    [Login and per-source access](#login-and-per-source-access).
  - A source says nothing about where its content comes from: `url`, `path`,
    `scope`, `maxPages`, `include` and `exclude` are rejected by name. Removing
    a source from the list deletes its content at the next startup.
- `answerLanguage`: `auto` follows the language of the question. A language the
  visitor picks in the interface wins over both.
- `dbPath`: where the index lives. `SITEMIND_DB_PATH` beats it.
- `help`: the built-in help, on by default. See [Built-in help](#built-in-help).
- `auth`: who logs in. See [Login and per-source access](#login-and-per-source-access).

## `chat` and `embed`

`chat` is the model that writes the answers. `embed` is the model that turns
text into numbers that capture its meaning, so a question finds passages that
say the same thing in other words. The two may run on different servers.

- `host`: the model server's address.
- `model`: the model name. An empty name is discovered from the server.
- `protocol`: `auto`, `ollama` or `openai`. `auto` asks the server what it is.
- `embed: null`: uploading and searching without the embedding model, by exact
  words only (SQLite FTS5). Without FTS5 *and* without an embedding provider,
  searching is unavailable. Leaving the `embed` section out is not the same: then
  the defaults (a local Ollama with `bge-m3`) apply.
- `temperature`: how much the answer model improvises. Keep it low: the point is
  citing, not inventing.
- `numCtx`: context window. For an OpenAI-compatible server this has to match its
  configured window. `maxTokens` is reserved in full before context selection. The
  token estimate uses UTF-8 bytes and a safety margin; the exact tokenizer stays
  model-dependent.
- `maxTokens`: the longest answer the model may write.
- `keepAlive`: Ollama only. How long the model stays loaded after a request
  (`"10m"`, `"30s"`; `-1` without quotes keeps it loaded indefinitely).
- `startupTimeoutMs`, `warmup`: how long the app waits for the model server at
  startup, and whether it loads the model straight away so the first question is
  not slow.
- `firstTokenTimeoutMs`: how long an answer may take to its first token (model
  load, queueing, prompt evaluation); 10 minutes by default. After the first token
  a minute of silence ends the answer. A timeout while the model server still
  answers does not put the app offline.
- `preload`: Ollama only. Starts loading the chat model, with the same
  `keepAlive` and `numCtx`, while the search for a question runs.
- `foldSystemPrompt`: puts the instructions inside the first user message instead
  of a separate system message. Some chat templates (Gemma-like models) reject the
  system role with HTTP 400; the app detects that and folds automatically, so you
  only need this to skip the first failed attempt.

See [OLLAMA.md](../OLLAMA.md) for choosing models and
[embedding/README.md](../embedding/README.md) for the embedding server.

## `chunk`

How a document is cut into passages before it is stored.

- `targetChars`: the usual passage length (1400). Headings decide where cuts
  fall; without them the text is cut on length.
- `overlapChars`: how much text neighbouring passages share, so a sentence on the
  boundary is not lost.
- `minChars`: passages shorter than this, *without* a heading, are dropped as
  noise (menus, footers).
- `stripTopLevelChrome`: removes a `<header>`, `<aside>` or banner at the top
  level of uploaded HTML, outside the page's own `<article>`/`<main>` — a scraped
  page's site banner and related-links list. Turn it off when your export's
  top-level header or aside is real content. Navigation, footers and sidebars are
  removed either way.

## `search`

- `candidates`: how many passages each search method fetches before they are
  combined.
- `topK`: how many passages finally go to the answer model (8).
- `minVectorScore`: lower bound for meaning-based matches (cosine) before the
  results are combined (RRF), from 0 to 1. The default of 0.35 is a starting
  value, not a certainty calibrated for every model. Keyword matches remain valid
  in their own right. Tune the bound against your own evaluation questions; see
  [OPERATIONS.md](OPERATIONS.md#measuring-performance-and-search-quality).
- `minScore`: lower bound after RRF, before recency weighting; this is not a cosine
  score. With equal weights the maximum is roughly 0.033 for two search methods.
- `recencyBoost`: influence of age, from 0 to 1; 0 disables it. Items without a
  date weigh in neutrally. Keep it small: it multiplies RRF scores that differ
  by only a few percent per rank, so 0.15 already let a brand-new but unrelated
  page climb about twenty places.
- `recencyHalfLifeDays`: the age at which an item weighs neutrally (365). Newer
  weighs up, older down.
- `vectorCacheMiB`: memory the search may keep for stored meaning vectors.
  `SITEMIND_VECTOR_CACHE_MIB` overrides it per host; 0 turns caching off. It is a
  ceiling, not a reservation. Details in
  [OPERATIONS.md](OPERATIONS.md#measuring-performance-and-search-quality).

`recencyBoost` and `recencyHalfLifeDays` are two separate fields rather than one
nested object on purpose.

## `server`

- `port`, `host`: where the website listens. `127.0.0.1` is only reachable from
  this machine; the Docker image uses `0.0.0.0`.
- `maxUploadBytes`: upper bound for the whole HTTP upload request, 8 MiB by
  default.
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

## Environment variables

All of SiteMind's variables start with `SITEMIND_`, so they do not clash with
other software in the same environment. The app and the upload script also read
a `.env` file in the working directory; a real environment variable wins. See
[.env.example](../.env.example).

| Variable | Purpose |
| --- | --- |
| `SITEMIND_CONFIG` | Path of the config file. |
| `SITEMIND_ACCESS_TOKEN` | Password for uploading and deleting. Without it the upload routes do not exist. |
| `SITEMIND_MCP_TOKEN` | Password for AI clients on `/mcp` (read only). Deliberately a different token. |
| `SITEMIND_MCP_TOKEN_ROLES` | Roles of that MCP token, comma-separated. |
| `SITEMIND_MCP_PORT` | Moves `/mcp` and `/api/upload/*` to a port of their own. |
| `SITEMIND_CHAT_HOST`, `SITEMIND_CHAT_MODEL` | Override `chat.host` and `chat.model`. |
| `SITEMIND_EMBED_HOST`, `SITEMIND_EMBED_MODEL` | Override `embed.host` and `embed.model`. An error with `"embed": null`. |
| `SITEMIND_HOST`, `SITEMIND_PORT` | Override `server.host` and `server.port`. |
| `SITEMIND_DB_PATH` | Overrides `dbPath`. The Docker image sets `/data/index.db`. |
| `SITEMIND_VECTOR_CACHE_MIB` | Overrides `search.vectorCacheMiB`. |
| `SITEMIND_SESSION_SECRET` | Keycloak only, required: at least 32 characters, protects a login in progress. |
| `SITEMIND_KEYCLOAK_CLIENT_SECRET` | Keycloak only: the client secret. Never in the config file. |
| `SITEMIND_KEYCLOAK_ISSUER`, `SITEMIND_KEYCLOAK_BACKCHANNEL_URL`, `SITEMIND_PUBLIC_URL` | Override the Keycloak addresses in the config, per host (see [docs/AUTH.md](AUTH.md)). |
| `SITEMIND_LOG_LEVEL` | How much the server logs (`warn` by default; `info`, `debug`). |
| `SITEMIND_URL`, `SITEMIND_TIMEOUT_MS` | Upload script only: the app's address and its request deadline. |

The specific host variables beat the fallback on `OLLAMA_HOST`, which only fills
in hosts nobody set separately (and never one with protocol `openai`). An empty
value for a variable that expects one is an error rather than a silent fallback.
The old `AI_SITE_*` names are refused with a message naming the new one.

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

```jsonc
"auth": {
  "provider": "keycloak",
  "keycloak": {
    "issuer": "https://login.example.com/realms/acme",
    "clientId": "sitemind",
    "publicUrl": "https://ask.example.com",
    "backchannelUrl": ""
  }
}
```

`issuer` is the address of your Keycloak realm, `clientId` the client SiteMind
logs in with, `publicUrl` the address people use to open SiteMind, and
`backchannelUrl` is only needed when SiteMind itself reaches Keycloak at a
different address than the browser does (containers). `audience` and
`rolesClaim` are optional. The full table is in [docs/AUTH.md](AUTH.md); whether
to use groups or roles in Keycloak is in
[help/keycloak.md](../help/keycloak.md#roles-or-groups).

`docker compose up --build` starts a local Keycloak with demo users alice (hr),
bob (engineering), carol (no roles) and dave (hr, inherited from the group
`HR`).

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

## Answers and source selection

`?q=…` shows a generated HTML page. `?q=…&refs=true` shows Markdown with
citations. Both modes preserve `?sources=a,b` and `?lang=nl`. The interface speaks
Dutch, English, German, French and Spanish. The chosen language also steers the
answering model.

The HTML is sanitized against an allowlist. The formatting vocabulary lives in
[skills/page-render.md](../skills/page-render.md), [public/page.css](../public/page.css)
and [public/sanitize.js](../public/sanitize.js). Keep those three in step when you
change something. The prompt text is re-read when the file's timestamp changes.

A stream without a closing message, or one that hits a token limit, is reported as
incomplete. Text already received stays readable; it is not presented as a
successful answer. Closing a connection cancels waiting work and model requests.
With shared question embeddings the model request stops as soon as the last
interested visitor leaves.
