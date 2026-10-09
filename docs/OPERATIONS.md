# Operations

Running SiteMind for real: how it fits together, its HTTP endpoints, measuring
speed and search quality, tests, Docker, Kubernetes and backups. Settings are in
[CONFIGURATION.md](CONFIGURATION.md).

## How it fits together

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

Without `SITEMIND_ACCESS_TOKEN` the upload and delete routes do not exist. The
search routes stay available. The server remains reachable while the model server
is not ready yet, and it retries the connection. Nothing is indexed at startup
apart from the built-in help.

## Stopping the process cleanly

`npm start` is three processes (`npm` → `sh -c` → `node`), and a signal sent to
npm's PID alone never reaches the app: SIGTERM or SIGHUP leaves it running as an
orphan with its WAL open. A terminal's Ctrl+C signals the whole group and is fine.
Under a supervisor that signals one PID (systemd with `KillMode=process`, a plain
`kill <pid>`), run `node --import tsx src/server.ts` instead, as the Dockerfile
does — not the bare `tsx` binary either, which does not pass SIGHUP on at all.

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

## MCP

The index can also be reached as a set of tools for an AI client:
`sitemind_search_passages`, `sitemind_get_page` and `sitemind_list_sources`
over the Model Context Protocol. Set
`SITEMIND_MCP_TOKEN` and the route exists; with `SITEMIND_MCP_PORT`, `/mcp` and
`/api/upload/*` move to a port of their own, so you can shield them separately.
See [MCP.md](MCP.md).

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
[tests/fixtures/relevance.json](../tests/fixtures/relevance.json) for an example;
adapt the content and the expectations to your own index.

```bash
npm run evaluate -- ./questions.json http://127.0.0.1:4173
```

The evaluator reports recall within the configured top-K, correct rejection of
unanswerable questions, and average retrieval time. Compare different
`minVectorScore` values against the same questions, including paraphrases and
exact codes. The score bound does not prove that every sentence the model writes is
covered by the sources.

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
[`k8s/deployment.yaml`](../k8s/deployment.yaml) is a complete example (Secret, PVC, Deployment with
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
