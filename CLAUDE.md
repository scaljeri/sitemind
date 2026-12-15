# SiteMind — working agreements and pitfalls

Read this before you change anything. It is full of things that are not visible
in the code and that really did go wrong while this was being built.

## Working on this repository

- Environment variables: SiteMind's own settings start with `SITEMIND_`, a
  setting that belongs to another system carries *that* system's prefix
  (`KEYCLOAK_*`, `OLLAMA_HOST`, `JIRA_*`). Do not prefix everything with
  `SITEMIND_`.
- Check a requested change against this app before acting on it. If it names
  a UI element or feature that does not exist here, ask instead of building it.
- Local, unpublished notes go in `CLAUDE.local.md` (ignored by git).

## What the app is

**The app does not fetch content — it receives it.** A script pushes pages to
`POST /api/upload/<source>`; the app extracts, chunks, embeds, stores, and
answers questions with source citations. The models run locally (Ollama) or on
an OpenAI-compatible server; no external APIs.

```
script → POST /api/upload/<source> → extract → chunk → embed → SQLite
                                                                 ↓
question → embed → BM25 + cosine → RRF → recency → topK → LLM → page or answer
```

A source is registered over the API (`POST /api/upload` with `{ id, title,
url? }`, which the client scripts do on their first run) or declared in
`sitemind.config.json` as `sources[]`. Either way it is no more than an id, a
title and optional Keycloak `roles`: where the content comes from is known only
to the script that pushes it.

See `README.md` for the configuration and `MODEL-CHOICE.md` for model selection.

## Running and testing

```bash
npm start          # the server only; nothing is indexed at startup
npm test           # regression and HTTP integration tests with local model stubs
npm run typecheck

node scripts/upload.js --source jira ./export   # uploads prepared items

npx tsx --test tests/store.test.mts                        # one file
npx tsx --test --test-name-pattern="^MCP$" tests/*.test.mts # one top-level test
```

**Always run `npm test` and `npm run typecheck` before you say you are done.**

**`npm run test:e2e` checks the real Compose stack** (`scripts/e2e.mjs`, the
test in `tests/e2e/compose.e2e.mjs`). It builds the images, starts the stack
without and with the bundled Keycloak, checks health, the login gate, a full
sign-in as alice and the logout, then removes containers and volumes. It runs
as its own Compose project with an empty env file, so `.env` and a running
stack are left alone; ports 4173 and 8080 must be free, and it rebuilds
`localhost/sitemind:local`. No model server is needed. Run it after a change
to the Dockerfile, the compose files, the realm or the login flow.

**`SITEMIND_DEBUG=true` is the switch for "it seems to hang".** It sets the
log level to `debug` (an explicit `SITEMIND_LOG_LEVEL` wins; `logLevelFromEnv()`
in `request.ts`, a typo is a startup error), and `/api/ask` then logs each
step with its timing: received, searching, search done, prompt built, waiting
for an answer slot, asking the model, first token, done. `compose.yaml`
defaults it to true. Found with it on 2026-12-01: a question "thinking"
forever was Ollama 0.40 waiting 6.5 minutes for `bge-m3`'s keep-alive to
expire before it would load `gpt-oss:20b` (`load_duration` 394 s on a bare
curl) — not SiteMind.
Every test covers a bug that really was in there; they are not decorative.

**The suite is `node:test`, one process per file, files in parallel.** `npm
test` loads `scripts/isolate-fixture-env.mjs` before the tests. The upload
benchmark and integration fixtures also load it when invoked directly: a
developer's `SITEMIND_DB_PATH` must never replace a temporary database, since
startup prunes sources missing from the fixture. The same applies to model
hosts replacing stubs. Run client subprocesses from their temporary directory
so they cannot reload the developer's `.env`. Node runs the files with its
default concurrency (cores − 1). Only files named `*.test.mts` run — `helpers.mts` is the
shared toolbox (`listen`/`close` on port 0, `closedPort()`, the OpenAI-shaped
`fakeModel()`, `baseConfig()`, `assertSameTopK`, `checkedTest`, `until`,
`settlesWithin`, `assertCpuWithin`, `fastBackoffPreload`), not a test.
Because files run side by side, a test never takes a fixed port or a fixed tmp
path: `listen(server)` binds port 0 and returns the port, tmp data goes in a
`mkdtempSync` directory, and both are released in the test's own `finally`.
`close()` rather than `server.close()`: it also drops keep-alive sockets, which
would otherwise keep the file's process alive after its last test.

**A pending timer keeps a test file running after its last test.** A race
against `delay(60_000)` that the other side won still holds a referenced
timer: `answer-model.test.mts` took 62 s for 3.5 s of tests, and one
`delay(10_000)` added 10 s to another file. Per-test durations do not show
it, only the file's wall time does. Bound a wait with `settlesWithin()` (it
cancels its timer) or `delay(ms, undefined, { ref: false })`, and clear a stub
server's timers when its response closes. A wait for a backoff, a deadline or
a quiet period goes through the knob that sets it (`fastBackoffPreload()` for
the client scripts, `busyTimeoutMs`, `checkpoint.quietMs`), not through
seconds of real time; a negative check ("nothing happened within N ms") stays
only if a mutant shows it can fail. The whole suite runs in about 20 s on a
laptop; a file that suddenly takes much longer than its tests is a leak.

Two shapes of test live side by side. Most files have one top-level `test()`
whose setup is shared and whose cases are `await t.test(name, fn)` subtests —
awaited, so they run in order against the same store or server. The files that
used to be inline in the old runner use `checkedTest(name, (check) => …)`,
where every `check(name, ok, detail)` becomes a subtest of its own; that keeps
each named outcome countable without rewriting it into an assertion.

`--test-name-pattern` filters **top-level** tests only. The subtests are created
while their parent runs, so a pattern that matches only a subtest's name runs
nothing — and reports a green file. Match the parent (`"^Unit — core logic$"`)
and all its subtests run. Chrome-based tests call `t.skip()` when there is no
Chrome; a skipped test shows as skipped in the summary, not as passed.

A timing bound under parallel load needs slack: the stream-deadline test in
`provider.test.mts` used a 60 ms deadline that the response *headers* had to
beat, and with test processes side by side on a Pi 5 they sometimes did not. It is 400
ms now, against a stream that lasts a second.

**Logic you cannot call on its own is logic nobody tests.** For a long time the
suite consisted of integration tests: start an app, open a store, run a search
worker, and then use `app.inject` to see what comes out. That covers the chain,
but never a single decision — and that is exactly where the bugs are. That is
how the error translation towards the browser, the 429 limit on concurrent
uploads, the RRF rank counting and the whole of `sanitizeHtml` ended up being
pinned down nowhere at all.

The rule is therefore: **when a decision is added, put it in a function with an
input and an outcome, and write the test next to it.** If it belongs to a route,
a DOM element or a class, then the decision moves out and the wiring stays
behind. The `tests/unit-*.test.mts` files are the place for it:

- `unit-script.test.mts` — `scripts/upload.js`
- `unit-request.test.mts` — `src/request.ts`
- `unit-ingest.test.mts` — the CPU side of ingesting: `detectFormat`,
  extraction, the extraction worker pool, embed batching
- `unit-core.test.mts` — the rest of `src/`
- `unit-frontend.test.mts` — `public/route-state.js` and `public/view-state.js`
- `unit-sanitize.test.mts` — `public/sanitize.js` and `public/dom-patch.js`, in
  headless Chrome

The other files are named after the module they exercise, not after the review
that found the bug: `store`, `store-write`, `store-writer`, `store-vectors`, `extract-chunk`, `html-depth`,
`upload`, `ingest`, `answer`, `answer-model`, `search`, `config`, `provider`,
`ollama`, `markdown`, `i18n`, `frontend`, `mcp`, `mcp-evaluation`, `app-http`,
`app-wiring`, `pipeline`, `routes-upload`, `routes-sources`, `upload-script`,
`upload-script-app`, `upload-script-progress`, `auth`, `auth-flow`, `compose`,
`connection`, `source`, `crawl-script`, `jira-script`, `upload-folder`,
`run-settings` and `setup`. A new test goes in the file of its module; a new
module with tests gets a file of its own.

**`src/request.ts` is the request logic without Fastify.** What a `?q=`, a
`?sources=`, an `Authorization` header and an error mean lives there, pure and
exported; that is what turned `app.ts` into wiring. Do not put a `req` or a
`reply` in there and do not read a store from it: then it is untestable again.
Two things that now sit in one place because of this and can therefore no longer
drift apart: the Bearer guard (which used to be written out separately for
`/api/upload` and for `/mcp`) and the meaning of "everything selected".

**`public/view-state.js` and `public/route-state.js` are the same thing for the
frontend.** `app.js` touches the DOM on import and can therefore not be
imported; everything that does not need a DOM belongs in those two. The rule
"everything selected is the same as no filter" was written out in there three
times independently, and there was nothing keeping those three in sync. The URL
building now also lives in one place: `ask()` had a second builder of its own
for the same four parameters, while `route()` compared against the outcome of
the first one.

**`scripts/upload.js` runs `main()` only when it is the entry point itself.**
Before that, not a single function in it could be tested in isolation, and two
tests made do with a copy of the file or with `vm.runInContext` on a fragment of
the source — those drifted out of sync as soon as somebody moved a function. The
entry-point guard compares paths (`realpathSync`) and not `import.meta.main`:
the latter only exists from Node 24.2 onwards and `engines` is set to 24.

**The Ollama protocol path now has a suite of its own.**
`tests/ollama.test.mts` stands up a server that behaves like Ollama
(`/api/version` exists, `/v1` does not). The reason: every other suite embeds
against an OpenAI-shaped stub, so `ollama.embed` and `ollama.chatProbe` had been
executed zero times — while a local Ollama is the default setup.

**`topKFromBlocks` is compared against a full sort, not recomputed.** It used to
carry a Cauchy-Schwarz upper bound per block, on the theory that a whole block
could be skipped once the top-K was full. Measured, it skipped nothing: a block
is a *page* of about five chunks and the centre was the first row, so the radius
(avg 0.907 on unit vectors) never fell below the K-th score. It pruned 0 % and
cost 16 % on the real function at 100,000 vectors, plus a second full pass over
every vector at load time to compute the radii. A centroid centre only starts
paying when a page's chunks are near-duplicates of each other. The bound is
gone; what stays is the test in `tests/store.test.mts` that runs random data
past a full sort and demands the same top-K. Leave that comparison in
place — a wrong bound makes correct hits disappear silently, with no error and
only a worse answer to show for it. Since the dot product runs in a wasm SIMD
kernel that sums in f32, near-ties may swap against an f64 reference;
`assertSameTopK` in `tests/helpers.mts` allows exactly that and nothing else.
Do not go back to `deepEqual` on scores.

**The cached vectors live in wasm memory (`src/vector-kernel.ts`).** Measured on
a Raspberry Pi 5 at 100,000 × 1024: 259 ms per scan in JS, 34 ms in the kernel. Two
traps: `memory.grow()` detaches every view on the old buffer, so an
`ArenaBlock` keeps its slot and builds `matrix` per access; and compaction
moves data, so it runs only at the start of a scan (`compactIfWorthIt`),
never while a block may be scored. Freed slots of a page that was not saved
(cancellation, page too large) must be released, or the arena leaks until a
reset — `tests/store-vectors.test.mts` sweeps cancellation points for that. A list
of ids or sources goes into SQL as one JSON parameter
(`IN (SELECT value FROM json_each(?))`), not as `IN (?,?,…)`: every length was
its own statement.

A warning for whoever re-measures this: a weak PRNG will lie to you. A linear
congruential generator repeated the same vector every 26,165 rows, which made
the eighth-best cosine 0.999 and the bound look as if it pruned more than half.
That is deduplication being measured, not search.

**Chrome has become a test dependency, but an optional one.** `sanitizeHtml`
needs a DOM and no jsdom is going into the dependencies; `unit-sanitize.test.mts`
therefore runs the cases in headless Chrome and skips itself if Chrome is not
there (`CHROME_PATH` can point at it if need be). When you add a case, watch out
for `</script>` in the test data: that closes the fixture's inline `<script>`
prematurely, and that exact string is what you want to test.

**The typecheck does not see dead code, and that is what costs the most here.**
In `indexer.ts` there were two variables that were read but never assigned;
`tsc` approves of that, and the consequence — every source showed its bare key
as its label — was only visible in the running app. The same class of mistake
came back during the rename to `sources`: `state` in `app.js` had a key
`sources` twice (the citations of the answer and the source filter), and the
last one won — `ask()` wiped your filter four lines after it had set it. If you
add a variable that feeds a decision further down, write the test that pins that
decision down straight away.

**Node 24 or newer is a hard requirement, not a recommendation.** `node:sqlite`
sat behind `--experimental-sqlite` up to 22.13 (before that:
`ERR_UNKNOWN_BUILTIN_MODULE` on import, so the app does not start), and the
`timeout` option of `DatabaseSync` only arrived in 24.0 and is silently ignored
before that — which is why `openDatabase()` in `store-schema.ts` also sets
`PRAGMA busy_timeout`. Do not
lower `engines`.

`tsx` is required in order to run: the code uses TypeScript parameter properties
(`constructor(private readonly cfg: AppConfig)`), and Node's own type stripping
does not support those. `node src/server.ts` therefore fails with
`ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`. Test scripts with TS syntax need the `.mts`
extension, otherwise esbuild complains.

## Invariants you must not break

**Extraction — site furniture inside `<main>` has been the most expensive bug.**
If `<main>` is the root, then everything is inside it, and the old filter
(`parents('article,main').length === 0`) removed nothing at all. A left-hand
menu inside `main` thus became a chunk full of menu labels on every single page:
sixty pages, sixty chunks that contain "plugins" and say nothing about it,
which with `topK: 8` crowd out the one real chunk. Hence the split:
`CHROME_ALWAYS` (nav, footer, sidebar, toc, breadcrumbs) is removed everywhere,
`CHROME_OUTSIDE_CONTENT` (header, aside, banner) only outside the content — on
documentation sites an `<aside>` is a tip and belongs with the content. Do not
add anything to the wrong list. `chunk.stripTopLevelChrome` (default `true`)
turns off only the second list, for exports whose top-level header or aside is
content; it is part of `indexFingerprint`, so flipping it re-chunks on the next
push.

**Extraction — cheerio's `.text()` glues block children together.** `<li><div>
Plugins</div><div>Manage the plugins</div></li>` became "PluginsManage the
plugins", and then the BM25 token `plugins` no longer exists. That is why
`extractPage` inserts line breaks at `<br>` and around every block element
before it walks the tree. `squash` cleans them up again and `tableToMarkdown`
turns them into spaces inside cells — remove either of those two and the tables
break.

**Extraction — no `.text()` at all, because it recurses.** It is domutils'
`textContent`, one call per nesting level: `'<b>'.repeat(3000)` in a 9 KB body
threw a `RangeError` that reached the uploader as an internal error, and
because the worker's stack differs, the same item passed once it was padded
past the off-thread threshold. `textOf()` is the same string from an explicit
stack; the clone in the `li` branch is a `skip` callback now. `runExtractJob`
turns any stack overflow that is left into an `ExtractionError`, so inline and
worker always agree. Membership in the root and "inside a `<pre>`" are sets
filled in one pass, not a walk to the root per element.

**Extraction — depth is bounded before parsing, and no selector searches the
tree.** Two costs were quadratic in the nesting depth and neither was ours.
parse5 walks its stack of open elements for every block start tag ("a `<p>` in
button scope?"): 20,000 nested `<div>`s took ~12 s to parse, 4,000 nested
`<ul><li>` 7 s. And every `$(sel)`/`.find()` ends in domutils' `find`, which
keeps its stack with `unshift`/`shift` — ~0.3 s per query at 20,000 levels,
4.9 s for 3,000 nested tables. So:

- `extractPage` lists elements with its own walks (`elementsIn`, `findable`)
  and matches them with `$(list).filter(sel)` — css-select's own matcher, one
  element at a time, so the semantics stay exactly those of the query. Watch
  three things a query did implicitly: a `<template>`'s content is a document
  fragment that `$(sel)` enters but `root.find()` on the template does not;
  `parents()` stops at such a fragment; parse5 can build a second `<body>`,
  and then the fallback root is both. Byte-identical on every page the suite
  extracts plus 42,000 random documents (the pinned hash in
  `unit-ingest.test.mts` is the old queries' output).
- `flattenDeepNesting()` in `src/html-depth.ts` runs a model of parse5's stack
  (scope, list-item and button scope, table and select modes, templates,
  foreign content, the adoption agency, raw text, framesets) and returns the
  input untouched unless it nests past `TRIGGER_DEPTH` (1000). Past that it
  cuts the start tags that would open at `KEEP_DEPTH` (128) or deeper, with
  their end tags; a block leaves a line break, text stays in order (headings,
  links, tables and hiding elements that deep become plain text). A hard
  depth limit was rejected because a naive estimate counts thousands of
  unclosed `<p>`s as levels; the model does not, and it errs towards closing
  (on random tag soup it counted at most 2.3 times parse5's real stack, on
  every suite page never deeper). Output changed only for input past the
  trigger, so `EXTRACTOR_VERSION` stayed. After, measured on a Raspberry Pi 5 on
  2026-09-30 at load ~1 (`extractPage` of a closed 20,000-level document, one
  cold run per process): div 83–86 ms, b 55–58 ms, li 113–117 ms, table
  144–151 ms (warm: 38, 22, 73–90, 86–92 ms). An earlier measurement on a
  loaded Raspberry Pi 5 gave div 78, b 94, li 517 and table 1149 ms, so on a busy machine
  the list and table cases cost seconds' worth of a worker, not milliseconds.
  What is left at depth 999 is linear with a factor of about two per tag, and
  foster-parented text in one huge table is still quadratic inside parse5's
  tree adapter (`indexOf` per insertion).

  The model must never count far *deeper* than parse5, or a normal page is
  flattened and loses its headings, links and tables. Two constructs did:
  `</option>` outside a select only popped a current option, while parse5
  treats it as any other end tag and walks past an inline child
  (`'<option>o<span>x</option>'.repeat(600)`: model 1200, parse5 4); and the
  adoption agency gave up after scanning 64 entries for its block and only
  marked the formatting element dead (`<b>` + 65 `<span>`s + `x</b>`, twenty
  times: model 1301, parse5 68). "Is there a block" is now the top of the
  special-element stack, and the walk to the block removes what it passes
  (keeping at most the three formatting elements next to it, as parse5 does),
  jumping dead runs with path-compressed skip pointers. The top of the stack
  is always alive: `current()` used to walk down over dead entries per tag,
  and `'<form></form>'.repeat(80000)` (1 MB) took 89 s in the model. On 9,184
  generated documents (random soup, structured pages, the suite's random
  documents, the tester's edge and shaped cases) the flattened output is
  byte-identical to before and the model counts at most 3.0 times parse5's
  depth (13.4 before, on the shaped cases).

**Extraction — only `<head>` names the page.** `$('title')` read document-wide,
so a `<title>` in an html body was glued onto the declared title and a body
`og:title` beat it; the element itself stayed in the body as chunk text.
`title`, `meta`, `link` and `base` are in `NOISE`. And the root candidates go
through `innermost()`: a body with its own `<main>` inside the wrapper's made
two, `main` stopped being a candidate, a lone `<article>` won, and the section
beside it was dropped without a word.

**Chunking — a heading is the proof that a section is real.** The noise
threshold of 40 characters threw away `<h2>Plugins</h2><p>Not supported since
3.0.</p>` (31 characters) in its entirety, while the heading is exactly the
question being asked. The threshold now only applies to chunks *without* a
heading; furniture does not have one.

**The source filter sits inside the search query, not behind it.**
`store.keywordSearch` and `store.vectorSearch` take a `Set<string>` of source
ids. Filtering after scoring would make `LIMIT` apply to the unfiltered list: if
you ask for eight chunks from source A and fifty from source B are at the top,
you are left with none. `null` means everything and is deliberately something
other than an empty set — nobody means "search in nothing" by selecting nothing,
and that would produce an answer saying the sources do not mention anything
about it. In the UI and in the API the same rule applies: everything selected =
no `sources` parameter at all, so that a shared link does not freeze today's
list of sources and a new source is counted in automatically.

**A source is a declaration, not an instruction.** A `sources[]` entry contains
nothing more than `{ "id", "title", "roles"? }`. It does not say where the content comes from,
because the app does not fetch anything — that is done by the script that pushes
to `POST /api/upload/<id>`. Do not put `url`, `path`, `scope`, `maxPages`,
`include` or `exclude` back in there: `loadConfig` rejects them by name,
precisely because "unknown key" would send you looking for a typo that is not
there.

**A source can also be registered over the API, and then it lives in the
database.** `POST /api/upload` with `{ id, title, url? }` and the upload token
writes a row to `api_sources` (create-only: a second registration of the same
id returns the first one, 200 instead of 201, and never renames it). The `url`
there is metadata for the visitor, not an address the app fetches. A config
declaration with the same id wins. Startup pruning spares registered sources,
so `DELETE /api/upload/:source` is the only way to remove one: it deletes the
registration in a transaction of its own, then the pages in the batches of
`removeSource`, on the writer thread. A crash halfway leaves pages of a source
that is neither declared nor registered, and the next start prunes exactly
those. A config source gets 409: the config would declare it again.

**The `id` is permanent and is not derived.** It is in `pages.source` of every
page. If you change it, the content underneath it is orphaned and the next
startup cleans it up. There is deliberately no rename helper: the old
`renameSite()` existed in order to move a *derived* key across, and that key no
longer exists. An index from before this conversion still carries a `site`
column with such a derived key; the store refuses to open it with an error that
says what you have to do, because guessing would land content under the wrong
source.

**Deleting is explicit.** Taking a source out of `sources[]` cleans that source
up at the next startup; an API source goes with `DELETE /api/upload/:source`.
`DELETE /api/upload/:source/:id` removes a single item,
with the same Bearer token as uploading. An item missing from an upload is never
proof that it has disappeared from the source. Deleting and uploading share a
lock on `(source, id)` so that concurrent changes do not run through each other.

**The item format lives in `src/upload.ts`, and that file knows no product
whatsoever.** `{ url, body, format?, title?, lastUpdated?, id? }`. Four things
you must not let slip:

- `url` must be **absolute**, but not necessarily http or https. A second brain
  addresses its notes with a scheme of its own (`obsidian://open?vault=…`) and
  that is a perfectly good link; an http allowlist would shut such a source out
  before you had even connected it. What does have to go is `javascript:`,
  `data:`, `vbscript:` and `blob:` — that `url` becomes an `href` in the
  citation list, and that text comes from outside. So: a denylist, and it sits
  in three places: `src/upload.ts` (the real boundary), `scripts/upload.js` (to
  catch it locally already) and `app.js` (second line of defense when
  rendering). Forget one of them and it looks like it works until you hit
  exactly that path — the script had its own copy and rejected `obsidian://`
  while the server had long since accepted it.
- `id` is **required**, just like `url` and `body`. It is the identity within
  the source; without it the URL would play that role, and then a renamed page
  produces a second row with the same content. The URL fallback is still in
  `store.findPage()`, for rows from before this requirement. A number is "must
  be a string", not "missing".
- **A lone surrogate is refused, not repaired** (`malformedField()`), in `id`,
  `url`, `title` and `body`. SQLite stores U+FFFD in its place, so the item
  never matched what was sent and was processed on every run. Repairing with
  `toWellFormed()` would make `a\ud800` and `a\ud801` the same id, and would
  make the server's input fingerprint differ from the uploader's.

- **`format` may be absent; then `detectFormat()` guesses it.** That guessing is
  deliberately asymmetric. Reading something as `html` when it is not silently
  costs you content — the tags are stripped and a readable sentence is left
  over, so you do not notice. The other way round is visible: then `<p>` stands
  literally in the answer. So when in doubt, `text`. That is why `HTML_TAG`
  demands a list of real tag names and does not go by a bare `<`: "replace
  <yourname> with…" is text, not HTML. And what was guessed goes back in the
  response (`detectedFormat`), so that the uploader reports it — a guess nobody
  sees is precisely what this project does not want anywhere.

- `format` has three values. `text` (the default) is escaped and wrapped in a
  `<p>` per blank line; without those block boundaries `Key: PROJ-123` sticks to
  `Summary:` and the BM25 token `PROJ-123` no longer exists — the same bug as
  with cheerio's `.text()`. `html` is for what already *is* HTML (a scraped
  page, Confluence DC's `renderedFields`). `markdown` is the form for an export
  you build yourself: `## Heading` becomes a real heading, without escaping tags
  inside JSON.

  **Why that matters has nothing to do with the vector.** Not a single tag ends
  up in the embedding: that gets `title › heading

text` as plain text. What a
  heading does do is two things plain text *cannot* express — where a section
  starts, and what it is called. Without headings the chunker cuts on length (in
  the middle of a comment) and `heading` stays empty, both in the embedding and
  in the citation. Measured on a single issue: flat gave 1 chunk of 1134
  characters without a heading, with headings 6 chunks of 95-219 characters.

  `markdown` reuses `public/markdown.js` — the same renderer the UI uses for
  model output — instead of a second implementation that is going to drift away
  from it. The upload path passes `{ upload: true }`, and only there do three
  things differ: `#` is `<h1>` (so an untitled item gets its title) and every
  level keeps its number (the UI shifts by one and clamped `#####`/`######`
  into one level), `\|` stays inside its table cell, inline tags (`<br>`,
  `<b>`, `<a>`) and entities pass through to cheerio instead of standing as
  literal text in chunks, FTS and embeddings. Block tags stay escaped. Model
  output in the UI is rendered exactly as before; a test pins that. The `[2]` source chips there sit behind `sourceCount`, and that is 0
  here; so a comment that says "step [2]" does not become a link. Markdown has
  no id on a heading, and that is exactly what turns a citation of "somewhere in
  this ticket" into a link to *this* comment. Hence `## Comment — X
  {#comment-88530}`, the kramdown notation. Watch the heading regex in
  `applyHeadingAnchors`: it must not use `[\s\S]`, otherwise it runs past the
  next heading and the anchor lands on the wrong chunk (see "`HEADING_ANCHOR`
  may contain inline markup" below).
- A `lastUpdated` that cannot be parsed is an **error** and does not silently
  become zero: zero is 1 January 1970 and pushes the item as far down as it can
  go. "Parsed" means `parseIsoDate()`: ISO-8601 date or date-time, four-digit
  year, and **no zone means UTC** (`scripts/upload.js` follows the same rule).
  `new Date()` read `"1"` as 2000-12-31, `"12345"` as the year 12345 and
  `"Sep 7"` as 2001 — all finite, all wrong. A date more than a day ahead of the
  server clock is refused too: it keeps the top recency weight until it
  arrives. A number stays milliseconds.
- One broken item is one `failed` in the result, not an aborted request. The
  provider sends thousands of items and has to know *which* ones dropped out.

An unknown field is *not* an error: the provider may know more than the app. The
old field `html` *is* rejected by name — "field body is missing" would send you
looking for a typo in a file that is simply from before this change.

**The identity of a page is `id` within the source, not the URL.**
`pages.external_id` is unique per source (partial index; `NULL` is allowed as
often as it likes, because not every source sends an id). Without an id it falls
back to the URL, the way it used to.

That difference exists for one reason: renaming a Confluence page changes its
URL — the title is in it. Comparing on the URL then gave a second page with the
same content while the old one stayed, both citable, and from the answer there
was no way to see which was the real one. Measured: the same id with a new URL
now gives one row, with the new URL, and the old one no longer exists.

The URL is not unique: different sources or item IDs may carry the same address.
URL fallback is only allowed to a legacy row without an ID within the same
source. The migration away from `UNIQUE(url)` preserves the primary page ID, the
chunks, the vectors and the metadata. A URL conflict must never delete another
item. Source citations therefore group on page ID.

**Resuming and replacing are the same mechanism, and that mechanism is a hash.**
`pages.content_hash` is SHA-256 over `itemAsDocument(item)` — so over the
content, the `format` *and* the `title`, because all three determine the chunks.
`ingestItem()` in `src/ingest.ts` uses it to decide:

- Same hash → update the URL and the date without re-embedding; only skip if the
  metadata is identical too. *This* is resuming: running an aborted upload again
  skips whatever is already in. No `--resume` flag, no state in a file next to
  the script — that would drift out of sync with the database as soon as you
  rebuild `data/`.
- Different hash → process again. *This* is replacing, and it also works when
  the source does not update its `lastUpdated`. Measured: one out of twelve
  items changed with an untouched date gave `1 saved, 11 skipped`.
- Different embedding model → always redo. The old vectors then fall outside
  `loadVectors` and the page would become unfindable while it is still there.
- `?force=1` ignores everything.

**Why the hash comes before `lastUpdated`:** a hash is a fact, `lastUpdated` is
a claim by the source. Without a content hash an item is reprocessed once; the
fingerprint check has to request such a record again as well. An identical date
does not prove identical content. Never store a new transport fingerprint
alongside old content that has not yet been compared against the upload.

Without all of this, a nightly run costs 4000 embeddings for twenty changes.

**The hashes cover the document, not the app's reading of it.** A changed
`chunk.*` setting or extractor leaves every hash equal, so every item would be
skipped forever with its old chunks. `indexFingerprint()` (chunk settings plus
`EXTRACTOR_VERSION` in `ingest.ts`) is stored in `meta`; when it differs at
startup, `applyIndexFingerprint` clears `content_hash` and `input_hash` and the
next push re-chunks, reusing the vectors of unchanged passages. **Bump
`EXTRACTOR_VERSION` whenever `extract.ts` or `chunk.ts` changes what the same
document turns into.** An index without a recorded fingerprint is taken to
match, not reset.

**That leaves `lastUpdated` with one job: the recency weighting.** If you change
only the date, the hash stays the same and nothing is re-embedded — which is
right, because the document is identical. There is a test on this.

**Without `SITEMIND_ACCESS_TOKEN` the upload routes do not exist.** Off, not
open. Every other endpoint of this app reads; this is the only one that writes,
and it writes into the index that all visitors read. Whoever is allowed to push
determines what the model will later cite *with* a source reference. Do not put
an empty default there — then "forgot to set it" cannot be told apart from
"deliberately off".

**`SITEMIND_MCP_TOKEN` works the same way, and is deliberately a *different*
token.** Without it `/mcp` does not exist. MCP only reads; whoever only reads
should not hold a key that also lets you write into the index. So: two
variables, and no fallback from one to the other.

**MCP delivers chunks, not an answer.** `src/mcp.ts` has three tools —
`sitemind_search_passages`,
`sitemind_get_page`, `sitemind_list_sources` — and deliberately no `ask`. The
client already *is*
a language model; putting our chat model in between boils some ten passages back
down to a single paragraph and makes our model server a bottleneck inside
somebody else's agent. Retrieval is the part an agent cannot rebuild itself, the
answer is not. For the same reason no `resources` and no `prompts`: there is no
fixed list of documents to address.

`src/mcp.ts` knows no HTTP and no Fastify — it is handed the store and the
search worker and returns an `McpServer`. That is what makes it testable without
a running app, and what makes a move to a separate process later on a question
of transport.

A request that reaches the MCP transport cannot go through `app.inject`: the
transport calls `socket.destroySoon`, which the injected socket lacks, and the
process crashes. Requests the guard rejects never get that far, so a 401/413
test may inject; anything that should succeed uses real HTTP. The tool descriptions are in English: that is the same language
boundary as with the API, because an MCP client reads that text and makes its
decisions on it.

**The `/mcp` guard matches the routed path, never `req.url`.** `req.url` carries
the query string while Fastify still routes the request, so `POST /mcp?x=1`
compared unequal to `/mcp`, walked straight past the token check, and handed the
whole index — every source, every passage, full page text through
`sitemind_get_page` — to anyone who could reach the port. In the default
single-port deployment that is the public website port. `routePath()` in
`src/request.ts` exists for this; the upload guard's `startsWith` was always
right, and only the MCP copy was wrong. There is a regression test on the query
string, the empty query string, a fragment, and a wrong token.

**Authentication belongs in `onRequest`, ahead of the body.** Fastify's order is
`onRequest` → body parsing → `preHandler`. With the token checked in
`preHandler`, an anonymous client could make the server buffer and `JSON.parse`
a whole `maxUploadBytes` body, and could charge the admission counter without
ever presenting a token — four idle sockets with an announced `content-length`
were enough to give every real upload a 429, indefinitely, because Fastify
disables Node's request timeout. Hence `requestTimeout` on the instance as
well — and deliberately *not* `connectionTimeout`: that one is a socket
inactivity timeout that also runs while a handler works, and at 60 s it cut
off every upload that embedded for longer (measured on a CPU embedder: an empty
reply at exactly 60 s, the work behind it aborted, a page of 86 chunks never
indexed however often it was pushed). A missing `content-length` now costs the worst case
rather than nothing: `transfer-encoding: chunked` announced zero and defeated
the very counter it fed.

That applies to *every* token check, and it was fixed for uploads only at
first: the `/mcp` guard stayed in `preHandler` (a broken body without a token
got 400 instead of 401, and `/mcp` bypassed the admission counter), and
`/api/ollama/reconnect` checked its token inside the handler. Both are in
`onRequest` now — one hook in `machineRoutes` decides via `machineGuard()` which
of the two tokens a routed path needs and charges the counter for `/mcp` as
well; reconnect has a route-level `onRequest`. There is a test per route that
sends a broken body without a token and demands 401.

**We are on MCP SDK v2.** This repository uses `@modelcontextprotocol/server`
and `@modelcontextprotocol/node` at 2.1.0. Most guides and examples still
describe `@modelcontextprotocol/sdk` 1.x with imports such as
`sdk/server/mcp.js`; follow them and you write code that does not even load.
Read the actual SDK for the code.

`search` shares the `questions` queue with `/api/search`. Without that, one
agent can occupy all the answer slots and a visitor gets nothing anymore.
`/api/ask` holds a `questions` slot only for its search; the generation waits in
a separate `answers` queue. Holding the search slot for the whole answer made
every search and MCP call wait minutes behind two streaming answers. And
the source filter goes along inside the search query, just like everywhere else:
filtering afterwards would make `LIMIT` apply to the unfiltered list. An unknown
source id is an error that names the known ids, and not a silent empty result —
that cannot be told apart from "there is nothing about this in the index".

**`joinChunks` has to put the headings back in.** `get_page` rebuilds a page
from the chunks, and those overlap deliberately; the overlap is removed, and
where it existed the chunks join seamlessly, so no blank line is put between
them. The heading is *not* in `chunk.text` but in a field of its own — forget it
and a page comes back as one block of paragraphs with no way to see where a
section begins. There is a test on both.

It has to stay linear, because the read token reaches it. `out += …` followed by
`out.endsWith(…)` flattened the string per chunk, and trying every overlap
length is quadratic per chunk on repetitive text: 5000 chunks took 7-9 s on the
main thread. Parts go in an array joined once, and `longestOverlap()` finds the
overlap against the previous chunk's text with a KMP failure function — no cap
tied to `chunk.overlapChars`, because a cap misses real overlaps once that
setting changes after indexing (and the chunker's overlap can reach almost four
times it). The test compares against the old implementation.

**The machine side is a plugin, not a separate file.** `/api/upload/*` and
`/mcp` sit in `machineRoutes` in `src/routes/machine.ts` (the routes themselves
in `routes/upload.ts` and `routes/mcp.ts`, registered on its `scope`) and are
registered either on the main app or on a second Fastify instance, depending on `SITEMIND_MCP_PORT`. The
split is therefore a setting and not a structure: a NetworkPolicy or a firewall
targets a port and not a path. Fastify encapsulates a plugin, so with that port
set both routes are *away* from the website port and the website is *away* from
the second one — there is a test on both directions. Register on `scope` inside
that plugin and not on `app`, otherwise everything lands on the main port after
all and the variable silently does nothing.

Both instances are built from `instanceOptions()` and both register the
`securityHeaders` plugin. The machine instance used to have options of its own
that had fallen behind — no request or connection timeout, no security headers —
on exactly the port that takes the uploads. Do not give it a copy again.

At shutdown the machine port closes *first*: `app.close()` runs the onClose hook
that closes the store, and an upload that comes in at that moment writes into a
database that is already gone.

**The list of sources comes from the config, not from `pages`.**
`stats().sources` used to run over `SELECT DISTINCT source FROM pages`, and then
exactly the source that contains nothing yet is missing — which is the source
you push to first, so there was nowhere you could select it. That applies to
`/api/config` (the source picker in the UI) *and* to `GET /api/upload` (the list
that `scripts/upload.js` shows).

**`GET /api/upload` exists in order to validate the token *and* deliver the
sources, in one call.** Hence an endpoint of its own and not `/api/config`: that
way the provider notices a wrong token before having filled everything in,
instead of at the first item.

**The app never fetches; client scripts do.** Draining a site or a system —
Jira, Confluence, a website, a folder — happens outside the app, in a script
that pushes to `POST /api/upload/<source>` like anyone else. The app once had a
crawler of its own (`npm run crawl`); fetching inside the server was a category
error and it is gone. `scripts/crawl.js`, `scripts/upload-folder.js` and
`scripts/jira.js` are such *client* scripts: they run on their own machine and
the app still fetches nothing.
Both share `uploadPipeline()` from `scripts/upload.js` (batches, the `/check`
pre-check on a rerun, recovery of lost answers, reachability, stop on
401/403); one broken page or file is one `failed`, and signals behave as in
`upload.js` (summary, exit 128 + n, `lastRun.status: "interrupted"`). The
crawl scope of a file start URL is its directory (`scopePrefix`), and page
bytes are decoded by their declared charset (`decodeHtml`). `upload-folder.js`
needs `pdfjs-dist` and `mammoth` and therefore a checkout with `npm ci`; the
image prunes both.

`scripts/jira.js` is the third client script (2026-11-27): one Jira Data
Center/Server project → one source (`jira-<key>`), one `html` item per issue
built from Jira's `renderedFields` (no wiki-markup or ADF conversion of our
own), a `## Comment` heading per comment with `id="comment-<id>"` as anchor.
`JIRA_URL`, `JIRA_TOKEN` (PAT, Bearer), `JIRA_PROJECT` carry Jira's prefix.
Paging is keyset (`key > "LAST" ORDER BY key`), never `startAt`: an issue
updated mid-run moves in an `updated` order and shifts every offset, and Jira
caps `maxResults` silently. A rerun asks only `updated >= -Nm` (relative, so
the server's timezone does not matter) since `syncedAt` in `.jira.json`, which
only a *completed* run moves. A Jira redirect is an error (an SSO proxy would
get the token), and the project is checked before a source is registered.
`--ca`/`JIRA_CA_FILE` adds a PEM CA through `tls.setDefaultCACertificates`
(Node ≥ 24.5; older says to use `NODE_EXTRA_CA_CERTS`): only adds trust, never disables verification — see the
warning about `NODE_TLS_REJECT_UNAUTHORIZED` below. Jira Cloud is deliberately not supported (Basic auth plus REST v3/ADF); the
script targets Data Center. Tests: `tests/jira-script.test.mts`.

**`scripts/upload.js` is plain JavaScript and imports nothing from `src/`.**
That is the whole reason it is not TypeScript: this way you copy one file to any
machine with Node and it runs — no `npm ci`, no `tsx`, no repo. There is a test
on that property, because one import line is enough to lose it. The price is
that there is no typecheck on it; keeping it small is the only brake.

**`server.maxUploadBytes` is in the config, not in the code.** Fastify allows 1
MB by default and that is too little for a long Confluence page; the right limit
depends on your content and not on the app. The limit applies to the whole
request, even when that request contains an array of items.

**The uploader deduplicates on `id`, and *only* on `id`.** It once did so on
`url`, and since `id` became the identity that was the wrong key: two items with
the same `id` collapsed into one page, the first one disappeared, and the run
reported `1 new, 1 updated, 0 failed` — success, then. Two ids on one url are in
fact allowed (the url is metadata), but it *is* the only route by which the same
content ends up in the index twice. That is why the script does not reject it
but counts it: `N item(s) share a URL with another id` in the closing line, per
item under `--verbose`. Measured: `ITEM-999` with the url of `ITEM-000` gave two
pages, both citable. So the id assignment should be stable in the script that
produces the export.

**A timeout is not a failure, and the script now does something with that.**
Measured with the default flags (50 per batch, 4 at a time, 120 s) on 200
Confluence-sized pages against a single embedding slot: all four requests ran
into the deadline, the app had stored sixty of them in the meantime, and the
script reported `0 new, 200 failed` with exit code 1. Items commit in groups of
whatever finished together (see "Pages that finish together share one
commit"), so a batch whose answer was lost is partially there. Consequences in
`scripts/upload.js`:

- After a timeout *or a broken connection* (an app that restarted or crashed)
  that batch goes past `POST /api/upload/:source/check` (read-only,
  fingerprint). Whatever is there counts as what it was — `new` or `updated`,
  from the check's `exists` or from a source that was empty when the run
  began — and only when neither can tell, as `recovered`; the closing line
  names the count. A broken connection's items that are not there are sent
  once more; a timed-out one is not (the app may still be working on it). The
  recovery ran for timeouts only at first, so an app restart turned everything
  it had stored into failures. They used to count as `skipped`, which was not
  what happened to them.
- `GET /api/upload` reports `embedConcurrency`, and without a `--concurrency` of
  its own the script takes that as its ceiling. More concurrent requests than
  embedding slots yields no throughput (measured: 4× parallel 5.4 items/s, 2×
  parallel 7.8 items/s), only waiting time inside the deadline. An explicit flag
  wins; the choice is then the user's.

**A client that hangs up stops the intake, not the work.** When the uploader's
connection closes, the items of that request that have *started* run to the
end and commit; no new item of the request starts, and a request still waiting
in the queue is dropped. It used to abort everything, and then an item that
took longer than the client's deadline could never be stored however often it
was sent, and every embedding already done for the batch was thrown away. Only
shutdown aborts a started item: a `preClose` hook in `routes/upload.ts` aborts
them and waits for them — at most `UPLOAD_DRAIN_MS`, see "A shutdown has one
budget" — because the store's `onClose` would otherwise close under items that
outlived their client. `forceCloseConnections` destroys the
sockets after that, as before.

**The upload answer streams when asked to.** Node's fetch gives up on response
headers after 300 s (undici's `headersTimeout`, not configurable without the
`undici` package), so a batch that embedded longer failed as a network error
and was sent again whole — measured on a CPU embedder: the same batch four
times. With `accept: application/x-ndjson` the route sends its headers at once,
then one `{"type":"item",…}` line per finished item, a `{"type":"keepalive"}`
every 15 s and a closing `{"type":"summary",…}`; an error after the headers is a
`{"type":"error",…}` line, and a stream without a summary is a broken
connection. Without that header the answer stays one JSON document, so older
clients keep working; `GET /api/upload` says `stream: true`. A full queue is
still a 429 before any 200 — `rejectedAtOnce` races the queue's own promise
against `setImmediate`, because a resolved promise always wins a race against a
rejection one `.then` away.

**Ctrl+C in the uploader prints a summary**, and so do SIGTERM (a service
manager) and SIGHUP (a closed terminal), with exit code 128 + the signal
number. Without a handler the process ended on a progress bar, without a single
figure about what had landed. One `AbortController` aborts the in-flight
requests, nothing new goes out the door anymore, and it prints
`N item(s) handled, M in flight, K not sent`. In flight is its own number: it
said "0 handled, 200 not sent" when a hundred had gone out and seventy-two were
stored. The handlers are installed by `main()`, not on import, or a test process
importing the script would ignore its runner's SIGTERM. Deliberately no local
state: the database is the state and a repeated run skips whatever is there.

**An app that stops answering ends the run.** Each batch retries a refused
connection for about twelve seconds before its items count as failed, so
200,000 items against an app that is down made some three hours of failures.
After three batches in a row without any HTTP response (`reachability()`; an
error status or a timeout resets the count, because then the app *is* there)
reading stops, what is in flight settles, and the closing line says
`App unreachable at <base>` with the count not sent, and that items reported
failed may already be stored; exit code 1.

**`--timeout` limits silence, not the request.** 120 s by default, adjustable
with `--timeout` or `SITEMIND_TIMEOUT_MS`; every chunk the app sends restarts
the clock (`idleDeadline`), and a streaming app sends one every 15 s while it
works. Against an older app that does not stream it is the deadline of the
whole request, as before. Without any limit the uploader sat there indefinitely
against an app whose model endpoint hangs. A timeout is **not** retried: the
next run compares again against what is there. The closing hint suggests a
smaller `--batch-size` only when a timed-out request carried more than one
item; for a single item, raising `--timeout` is the only knob.

**Retries: `max(Retry-After, backoff)`, and more of them for a 429.** The
uploader used the header *instead of* the backoff and the app always said 1:
three retries in three seconds, then whole batches failed under exactly the
load a 429 announces. Now a 429 (alive, busy) gets eight attempts over about
four minutes, a 5xx or a refused connection three; the fingerprint check
retries a 429 the same way instead of falling back to sending every body. The
app's `Retry-After` is an estimate from the average request duration and the
queue (`retryAfterSeconds` in `routes/upload.ts`, 1–120 s), for both the queue
429 and the admission-counter 429. Error text reads `body.error ?? body.message`:
the app's own errors are `{ message, code }`, and reading only `error` printed
"(no message)".

**An item id is trimmed by every route that takes one.** `normalizeItemId()` in
`src/item-id.ts`: the upload trimmed, `/check` and DELETE did not, so an item
uploaded as `" pad "` could not be deleted by that id and came back `needed`
from every check — re-sent on every run. `/check` answers with the id as the
client sent it, so the client can match the answer. A test holds `readItem`'s
trim and this function together.

**A `lastUpdated` without a time zone means UTC**, on both sides. `new Date()`
reads `2026-09-01T10:00:00` as local time, so an uploader and an app in
different zones disagreed by hours and such an item was re-sent on every run.
`parseLastUpdated()` in the script applies the rule to the fingerprint; the
app's side is in `src/upload.ts`.

**`bodyLimit` is `maxUploadBytes` per route, not per instance.** Fastify allows
1 MB by default; a long Confluence page reaches that and then got a bare
`Payload Too Large` back, so the upload POST routes (`/api/upload/:source` and
`/check`) and `/mcp` get `maxUploadBytes` (8 MB by default). Everything else
keeps the 1 MB default: set on the instance, the 8 MB applied to every route
including 404s on the public port, so any anonymous client could make it buffer
8 MB. The uploader translates a 413 into a message that says what you can do
about it.

**The address of the app has to be http or https.** `new URL('localhost:4173')`
simply parses — the scheme then becomes `localhost:` — and that is exactly the
typo you make here. Without the protocol check in `normalizeBase` it got
through and only the first request failed, with an error that said nothing. For
the `url` of an *item* this does **not** apply: there a scheme of its own
(`obsidian://`) is precisely what is allowed.

**`--format` is a default, not an override.** An upload is usually in one form,
so that form should be expressible once on the command line — but an item that
carries a `format` of its own knows better than the invocation does, and a mixed
batch has to keep working. `id` deliberately cannot be passed the same way: it
belongs to the item and not to the run.

**The script is tested as a separate process, not imported.** It calls `main()`
on load, so the "Upload script" test in `upload-script.test.mts` runs it with `execFile` against a fake app that
records what came in. Do not use `execFileSync` there: it blocks the event loop,
which means the stub server in the same process can never answer the child
process's request — a deadlock that looks like a slow script. Before this test,
nothing in the suite touched the file that your users get their hands on first.

**The outcome per item is `new`, `updated`, `skipped` or `failed`.** Those four
stand apart because otherwise the answer to "what happened to my upload?" is cut
in half: on a repeated run you want to see *what* changed, not just *that*
something changed. The server knows the difference because `ingestItem()`
consults `store.pageState()` anyway — if the page did not exist, it is `new`.

With `--force` the original assessment remains the honest answer: an item that
already existed is reported as `updated`, not `new`.

By default the script prints only `updated` and `failed` per line. Listing every
skip would bury the two changes you are looking for under four thousand lines of
"unchanged"; `--verbose` gives you all of them after all, `--quiet` only the
closing line.

**`title` is simply the title — there is no layer under it anymore.** The whole
precedence arrangement (config override, then the crawled title, then the bare
key) existed because the app crawled and therefore "saw" a page title. That is
gone, and with it the `meta` key `siteTitle:`, `getSiteTitle`, `setSiteTitle`,
`setTitleOverrides` and `siteLabel()`. Now `server.ts` passes
`store.setSources(cfg.sources)` at startup and reads `store.sourceTitle(id)`
from it. Consequence: adjusting a title in the config takes effect immediately
at the next startup. That is also why `title` is required — without it the
source picker would show the bare id.

**The specific environment variable beats the general one.**
`SITEMIND_CHAT_HOST` and `SITEMIND_EMBED_HOST` point at one endpoint;
`OLLAMA_HOST` is the knob of the Ollama CLI and only fills in what nobody set
separately. The embedding branch was missing that guard, so anyone who pointed
at a remote embedder *and* had a local Ollama in `OLLAMA_HOST` was silently
embedding against the wrong server — with vectors that mean nothing as a result,
and without a single message. If you add a variable here, give it the same
precedence.

Two variables do not point at a host but override a field of the config file:
`SITEMIND_DB_PATH` and `SITEMIND_VECTOR_CACHE_MIB`. Both treat an empty value as
an error and not as "not set" — `SITEMIND_DB_PATH=` would otherwise silently put
the index back on the default path. And both check the value in the config file
as well, even when the variable overrides it: the mistake is still in the file
and it comes back the day the variable goes.

**`data/` is WAL and therefore three files.** `index.db`, `index.db-wal` and
`index.db-shm`. In the image they live in `/data` (via
`SITEMIND_DB_PATH=/data/index.db`, *outside* `/app`), so that Kubernetes does
one volumeMount and the config does not have to go into the container along with
it. Copying only the first one while the app is running loses everything that
has not been checkpointed yet — measured: 80 out of 300 pages. Shutting down
cleanly cleans up the WAL, after which `index.db` is complete on its own. If you
ever put a backup command here, do it with `VACUUM INTO` or with the app
stopped.

`synchronous = NORMAL`, not FULL: in WAL mode that drops the fsync per commit
(measured 36 ms → 0.6 ms per stored page on a Raspberry Pi 5's SD card). A power cut or
OS crash can lose the last commits but never corrupts the file, and the
hash-based resume re-sends exactly those; a crash of the process alone loses
nothing.

**The WAL is checkpointed on another thread, never inside a commit.** SQLite's
automatic checkpoint runs in whichever COMMIT crosses `wal_autocheckpoint`, on
the thread that commits: 300 Confluence items write ~39 MiB of WAL, crossed the
old 40 MiB threshold every run, and that one COMMIT froze the main thread for
1.5–6.5 s. A passive checkpoint on a timer on the same thread only moved the
stall. So a store that writes starts `src/checkpoint-worker.js` on its first
commit — plain JavaScript, its own `DatabaseSync` connection, no tsx — and sets
`wal_autocheckpoint = 0` on its own connection. The worker runs a PASSIVE
checkpoint at most once a second after commits (at once when the WAL file grew
16 MiB), and TRUNCATEs the file only when the writer has been idle 10 s and the
last passive copied everything, with `busy_timeout = 0` so it never waits for
the write lock.

Passive alone is not enough under a steady stream of commits: each pass is
"complete" only for the frames that existed when it started, SQLite never gets
to reuse the WAL from the top, and the file grew to ~100 MiB per 1000
Confluence items (482 MiB at 5000). A RESTART does reach the end, but it holds
the write lock while it copies and syncs: the main thread's next BEGIN
IMMEDIATE waited up to 3.4 s. So once more than 32 MiB of WAL is in use (frames
× page size from the last checkpoint's result — the file never shrinks, its
size says nothing) the worker *catches up* (`catchUp()`): passive passes until
one finds fewer than 512 new frames, then it raises a hold flag in shared
memory, `GroupCommit` defers its groups on a timer (the event loop keeps
running; `maxHoldMs` 4 s bounds it, the worker gives up after 3 s), and one
last short pass during which no commit landed lets the next commit start the
WAL from the top. After a hold the queued pages commit 32 per transaction, one
transaction per event-loop turn: committing the whole backlog at once held the
main thread 1.1 s. Measured on 5000 Confluence items: WAL peaks 126–159 MiB
with 6–8 resets. Commits outside the group path (metadata, DELETE) ignore the
hold; they only make a catch-up try again. When to do what is `nextCheckpoint()` in
`src/checkpoint-policy.js`, a plain JS module so the worker needs no loader.

**No checkpoint while the writer is in a burst.** Every checkpoint ends in
an fsync, and on ext4 an fsync is a journal commit (data=ordered). For as long
as that commit is under way the *main* thread's appends to the WAL wait in the
kernel — `wait_transaction_locked`, `do_get_write_access`,
`ext4_da_get_block_prep` in `/proc/<pid>/task/<tid>/wchan`. On a Raspberry Pi 5's SD card
(99 % full, 1–5 MB/s of random writes) one checkpoint took 2–21 s. Measured
2026-09-28, 1000 Confluence items with an instant embed stub, a checkpoint
every second: the main thread sat in `D` state 2–3.5 s of every run (wall
11–12.7 s instead of 8.7–9.0 s), and in the bad runs 10–21 s (wall 18–26 s).
That was the "random storage spike" of summed store times of 95–230 s. So
`nextCheckpoint()` returns `none` while the writer committed within `quietMs`
(1 s) and the WAL file is below `burstWalBytes` (256 MiB); after that the old
rules apply. The card cannot write a burst's ~150 MiB (WAL plus database)
within the burst anyway, so the copy has to happen afterwards, and waiting
costs only WAL space. Durability is unchanged: `synchronous = NORMAL` never
synced a commit, and the kernel still writes the WAL back on its own. The
store raises slot 5 of the shared counters around every write transaction
(`noteTransaction`): a writer stuck in the kernel commits nothing for
seconds, and without the flag the worker read that as a pause and started
its fsync right into the stall. What remains is not ours to fix: kernel
writeback of the dirty WAL (dirty_expire, another process's `sync`) runs into
the same card, and 8 MiB of writeback once took 10 s with the main thread
blocked all along — seen in ~1 run in 5, old code and new alike. A card that
full is slow at writing; an SSD or free space on the card is the fix there.
The catch-up hold, busy_timeout lock waits (7 ms over a whole run), dirty
throttling (peak Dirty 60–110 MiB, threshold > 200 MiB) and GC (0.5 s per
run, longest pause 25 ms) were measured and were not it.

The backstop is `checkpointMode()`: every 64 commits the store stats the WAL,
and a worker without a heartbeat for 60 s, a worker that failed, or a WAL above
512 MiB moves checkpointing back to the main thread (`wal_autocheckpoint =
10000` plus the passive timer) with a warning — a slower upload beats a full
disk. `Store.close()` closes the worker's connection first and waits for it
(`Atomics.wait`, bounded), so the store's own connection is the last one and
SQLite still checkpoints and deletes the WAL: a clean shutdown leaves one
`index.db`, and there is a test on that. A crash is as safe as before —
checkpointing from a second connection is ordinary WAL operation.

That is why the `SIGINT`/`SIGTERM` handlers in `server.ts` come **before**
`connectModels()` and not after it. That await lasts until
`chat.startupTimeoutMs` (30s) plus the warmup, and warming up a large model
takes minutes. If they came after it, Ctrl+C during that whole window would get
Node's default behavior: `store.close()` then does not run and the WAL is not
checkpointed. Do not put anything between `app.listen()` and that loop that can
wait.

The handlers also come before `createApp`, and a signal during `createApp` must
*wait* for it: it opens the store, and exiting on the spot left that store open
with its WAL not checkpointed. `createShutdown()` in `src/shutdown.ts` holds the
startup promise, closes machine port then app once it resolves, and does not
start listening after a signal. A second signal exits at once with 130 — that
is someone who does not want to wait, and it may leave a WAL behind — but only
from one second after the first (`DUPLICATE_SIGNAL_MS`). One stop request
routinely arrives twice: `kill -- -pgid` or `pkill -f` hits every process of a
`bash -c "tsx src/server.ts"` job, a terminal's Ctrl+C under `npm start` hits
npm, the shell and the app as one group, and
the `tsx` launcher relays its own copy whenever the app does not acknowledge
within 30 ms. Measured on 2026-09-29 with an upload in flight: 4 of 9 group
SIGINTs took the copy for impatience, exited 130 and left `index.db-wal`.
SIGHUP (a closing terminal or session) is handled like SIGTERM; unhandled it
killed the process on the spot and left the WAL 9 times out of 9.

The `Dockerfile` runs **`node --import tsx src/server.ts`**, one process, and
that is what anything that signals a single PID should run (systemd with
`KillMode=process`, a supervisor, `kill <pid>`). `npm start` has the same
script but is **not** one process: it is `npm` → `sh -c` → `node`, and a
signal to npm's PID never reaches the app. Measured on 2026-09-30,
signalling npm's PID only: SIGTERM and SIGHUP end npm and leave the app
running as an orphan that never saw the signal (SIGHUP also orphans the shell);
SIGINT is ignored by npm and reaches nobody. Only a signal to the whole process
group reaches the app — which is what a terminal's Ctrl+C and systemd's default
`KillMode=control-group` do, so `npm start` in a terminal is fine. In the
Dockerfile it is not: measured with `docker stop` (SIGTERM), npm terminates on
the signal *before* the child has finished shutting down, after which the
container kills the rest (`index.db` 4 KB, `index.db-wal` 119 KB, exit 1;
`--init` changes nothing). And not the `tsx` binary either: that is a launcher
that relays SIGINT and SIGTERM to a second node process and **SIGKILLs** it
when the acknowledgement is still missing after about 60 ms — which an upload
keeps the event loop busy for — and it does not relay SIGHUP at all: SIGHUP to
the launcher's PID ends the launcher and orphans the app (measured
2026-09-30). No handler catches a SIGKILL; after the duplicate-signal fix that
was the one WAL left in 28 tries (bare `tsx`, group SIGINT), against 0 of 20
for `node --import tsx`. Do not put `npm` or the `tsx` binary in front of the
app where a single PID gets the signal.

**A shutdown has one budget, and Fastify's close deadline sits above it.**
Fastify (avvio) fails `close()` once `pluginTimeout` (10 s by default) has
passed — "Plugin did not start in time", exit 1 — and runs the `onClose` hooks
anyway, so the store closed under items still writing. The upload `preClose`
waited without a bound for items inside the writer's commit (a lock held by
another process costs the 5 s busy timeout, an SD-card stall more), and
`StoreWriter.close()` alone was given 15 s. Now `src/shutdown.ts` holds the
budget: `UPLOAD_DRAIN_MS` (10 s) for items in flight, after which the
`preClose` logs how many are still writing and lets the store close under them
(their items are not stored; the next push sends them again),
`WRITER_CLOSE_MS` (15 s), `CHECKPOINT_CLOSE_MS` (10 s), and
`CLOSE_BUDGET_MS` = their sum plus 5 s, which is `pluginTimeout` in
`instanceOptions()`. The Kubernetes `terminationGracePeriodSeconds` is 45 and
`docker stop` needs `-t 45` for the same reason; a test pins the sum.

**A failed write says why.** SQLite rolls a whole transaction back by itself
on SQLITE_FULL and I/O errors, savepoints included, so `ROLLBACK TO item`
threw "no such savepoint" and the outer `ROLLBACK` "cannot rollback - no
transaction is active" — that error replaced the real one for every item and
in the log. `transaction()` and `runGroup()` check `db.isTransaction` first and
rethrow the original error; after such a rollback every item of the group
fails with it (earlier groups stay committed). `storageFailureReason()` in
`src/storage-error.ts` turns a full disk, an I/O error, a lock held past the
busy timeout and a stopped writer into item reasons the uploader prints,
instead of "Something went wrong internally"; the SQLite result code crosses
the writer-thread boundary for it (`serializeWriteError`). Tested with
`PRAGMA max_page_count` and with a second connection holding the write lock.

**The recency weighting has its midpoint at 1, and that is the whole trick.**
`recencyFactor()` in `search.ts` runs `1 + boost * (2w - 1)` with
`w = exp(-ln2 * age / halfLife)`: `1 + boost` for something from now, `1` at the
half-life, `1 - boost` for something much older. A page **without** a date gets
exactly `1`. With a factor that can only go up, every dated item would beat
every undated page purely because it carries a date.

It is a reweighting of what has already been found, not a third RRF list: a
brand-new item that neither retriever found cannot get in. But the weighting
runs over *all* candidates before truncation, so a found-but-weak item can climb
into the top-K — and that is why the boost has to stay small. RRF scores near
the top differ by about 1.6 % per rank (2/61 against 2/62); the old default of
±15 % was worth some twenty ranks. That is why the order in `search()` is now "fetch chunks, reweight, sort,
*then* truncate" and no longer "truncate during the loop" — the age is in the
chunk row. `search.minScore` applies to the **fused** score, before the
weighting; otherwise the same `minScore` means something different per chunk.

`recencyBoost: 0.05` and `recencyHalfLifeDays: 365` are measured, on a small
corpus (2026-09-29: 17 dated and undated chunks, 10 questions, bge-m3, the old
and new version of two pages plus a fresh, unrelated announcement). The right
page came first for 4/10 questions at the old 0.15/180, 6/10 without weighting
and 9/10 at 0.05/365; the announcement reached the top-3 of 3/9 unrelated
questions at 0.15/180 and of none at 0.05/365; the newer of two equally
relevant versions came first 4/4 at every non-zero setting and only 1/4
without weighting. `tests/search.test.mts` pins what the defaults may do.
`recencyBoost: 0` turns the weighting off and has to give back exactly the old
ordering; there is a test on that. They are two separate fields and not a nested
object, because `mergeSection` is shallow and `checkTypes` looks at primitives —
a nested object would come in unchecked.

**Store — FTS5 is optional.** Not every Node build has it. If it is missing,
search runs vector-only instead of crashing. Everything that touches
`chunks_fts` has to sit behind `this.hasFts`. When opening, the store repairs
the keyword index if it has drifted out of sync with `chunks`.

The keyword table is **contentless** (`content=''`, `contentless_delete=1`,
SQLite ≥ 3.43; older builds keep the old table): the keyword index measured 51.6 → 10.3 MB on 20k chunks. An old
table is dropped and rebuilt on open. Nothing may read a text column from it —
`highlight()` and `snippet()` silently return NULL there. Count its rows via
`chunks_fts_docsize`, not the table itself (42 ms → 1 ms at 100k chunks).
Terms in at least half the chunks are pruned from the OR query
(`pruneCommonTerms`) once the index holds 5000 chunks; BM25 gives them ~0 weight
anyway. A re-index writes only the chunk rows that differ (`planChunkRewrite`);
a kept row keeps its id and its FTS row, except after a title change, because
the FTS row carries the title. The anchor is part of the rewrite key, so for a
moved page (same id, new URL) the old anchors are first translated with
`rewriteAnchor`; a kept row then only gets its `anchor_url` updated in place.
Without that, a URL-only change deleted and reinserted every chunk and FTS row
and evicted the page from the search cache while every vector was reused. No
`recordChange` for an anchor: the search cache holds vectors and chunk ids, not
links, so `bumpRevision` is enough (in `updatePageMetadata` too).

**Pages that finish together share one commit.** `upsertPageGrouped()` queues a
finished page in `src/group-commit.ts`; up to 32 pages, or whatever finished
within 15 ms, go into one `BEGIN IMMEDIATE` with a SAVEPOINT per page, so one
page that throws rolls back alone and every caller's promise settles with its
own outcome after the commit. With a CPU embedder pages finish seconds apart
and every group is one page; with a fast (GPU-class) one it pays. Measured on
a Raspberry Pi 5 (2026-09-28, instant embed stub, paired runs, load 3–8), base = per-item
commits with the in-commit checkpoint, new = group commit plus checkpoint
worker:

| run | wall | time inside write transactions | longest main-thread stall | commits |
| --- | --- | --- | --- | --- |
| 1000 Confluence | 14.5 / 21.3 s → 8.8 / 8.8 s | 7.1 / 14.0 s → 1.6 / 1.9 s | 1.6 / 5.4 s → 0.13 / 0.31 s | 1000 → ~140 |
| 1000 Jira | 14.7 / 14.2 s → 18.6 / 8.9 s | 7.8 / 7.2 s → 1.6 / 1.9 s | 1.8 / 2.4 s → 0.09 / 0.25 s | 1000 → ~145 |
| 5000 Confluence | 97 / 123 s → 51–63 s | 54 / 69 s → 10–13 s | 3.4 / 4.1 s → 0.39–0.68 s | 5000 → ~650 |

Bytes written per item fell ~30 % (fewer WAL frames for the shared `meta` and
index pages). Group commit alone (checkpoint still in the commit) kept the
multi-second stalls; the checkpoint worker alone kept 1000 commits but lost the
stalls — both are needed. One earlier 5000-item run showed a single 25 s
transaction that did not come back in five more runs; that is the SD card and
the ext4 journal (see "No checkpoint while the writer is in a burst"), not
dirty throttling. Inside a group every page still bumps the
revision and marks its own page, so the search worker cannot tell the
difference. The `(source, id)` lock is held around the `await`, so a DELETE of
that item waits until the group committed. `Store.close()` writes the pending
group first. A crash loses at most the one group that had not committed; its
callers never got a result, and the next push re-sends those items by hash.

**The upload path writes on a thread of its own.** An app with an upload
token opens its store with `writer: 'thread'`: `upsertPageGrouped`,
`updatePageMetadataAsync` and `removePageAsync` go to `src/store-writer.ts`,
which runs a full `Store` of its own in `writer-worker-main.ts` — the same
`upsertPage`, group commit, `recordChange`/`bumpRevision`, embedDim pin and
SAVEPOINT per item, so none of those rules exists twice. The main thread keeps
its connection for reads (`pageState`, `findPage`, `reusableEmbeddings`,
`stats`, `/check`): WAL lets readers run beside the writer, and a read behind
a round trip to another thread would add latency to every item for nothing.
Four rules hold it together:

- **Once the writer runs, the main connection writes nothing.**
  `transaction()` throws there. The writer's `noteForeignWrites` would count a
  main-connection commit as a stranger's, and the search worker answers that
  with a full cache reset. The startup writes (`applyIndexFingerprint`,
  source pruning) run before `warmWriter()`, and the checkpoint worker they
  started on the main connection is closed when the writer starts: it has to
  hear the *writer's* commits. The writer's store starts its own, from the
  writer thread — it stays a separate thread, because a checkpoint ends in an
  fsync that took 2–10 s on the SD card and every commit would wait for it.
- **An answer means committed.** The writer answers a page after its group
  committed; the item lock in `ingest.ts` is held around that `await`, so a
  DELETE of the same item still waits for the commit, and the main
  connection's next read sees it. An `EmbedDimensionConflict` crosses the
  boundary with its class (`serializeWriteError`). The writer's group commit
  does not wait 15 ms for company (`maxDelayMs: 0` in
  `writer-worker-main.ts`): on a thread that only commits, the pages that
  arrive during one commit are the next group, and the wait only added
  latency per item — with 24 items per request in flight, latency is
  throughput.
- **Vectors move, they are not copied** (`transferableVectors`): only buffers
  a vector owns whole, each once — two identical passages on one page share
  one reused `Float32Array`, and transferring a buffer twice is a
  `DataCloneError`. `indexPage` must not read its vectors after the upsert.
- **A dead writer fails its items and is replaced.** What was sent but not
  answered is rejected ("may not have been stored. Push it again" — its group
  may have committed; the hash sorts that out), and the next write starts a
  new thread; after five deaths in a row without a success, writes fail with a
  message instead. A thread that dies inside a transaction takes its lock and
  its rows with it (tested). `Store.close()` closes the writer first and waits
  for it with `Atomics.wait`: it flushes its group, closes its checkpoint
  worker, then its connection, so the main connection is still the last one
  and a clean close leaves one `index.db`.

**The store is three files, one facade.** `src/store.ts` is the `Store` class
and its write and read paths; `src/store-schema.ts` opens a database (pragmas,
`SCHEMA`, column and identity migrations, the keyword-index migration and
repair); `src/vector-cache.ts` is the vector cache, the page-id lists, the arena
use and `topKFromBlocks`. Around it: `group-commit.ts` (the grouping, no SQLite),
`checkpointer.ts` plus `checkpoint-worker.js` and `checkpoint-policy.js` (the
WAL checkpoint thread), `store-writer.ts` plus `writer-worker.js` and
`writer-worker-main.ts` (the writer thread). Everything the tests import stays re-exported from
`store.ts`. `migrateSchema` stamps `PRAGMA user_version` with `SCHEMA_VERSION`
once every step has succeeded, and a stamped database skips the introspection
and the duplicate scan: open time 10.5 → 3 ms at 20,000 pages / 100,000 chunks
on a Raspberry Pi 5. **Bump `SCHEMA_VERSION` with every new migration step**, or the
step never runs on an index that was opened before. The stamp is written with
`busy_timeout = 0` and left for the next open when the lock is held — opening
never waits for the write lock. The keyword-index checks run on every open
regardless: they depend on the SQLite build, not on the file.

**The interface is available in five languages, the server's messages are not.**
`public/i18n.js` carries all the UI text (nl, en, de, fr, es) plus the list of
flags, and stands apart from `app.js` for the same reason as `citations.js`: pure
data plus one function, and therefore testable. In the HTML,
`data-i18n="key"` points at the content and
`data-i18n-attr="placeholder:key,aria-label:key"` points at attributes — the
latter because an untranslated placeholder is precisely what does *not* stand
out. Three rules:

- **A gap falls back to English, not to the bare key.** A stray English sentence
  in a Spanish interface is annoying; `index.ready` on screen is broken. The
  regression test *does* reject every gap, because the fallback is what makes a
  forgotten translation invisible.
- **A forgotten marker *never* stands out in English**, because then the HTML
  already carries the right text. That is how the hero search field stayed
  untranslated: `data-i18n-attr` was on the field in the header and not on the
  one in the middle, because the two are indented one line differently. Three
  tests now cover this, and all three of them look the *other* way than you
  would expect: every `placeholder` and `aria-label` in the HTML *must* be
  marked, every key in the table *must* appear in the test list, and in `app.js`
  no literal sentence may go to `textContent` anymore. Excluded is everything
  that is data (site title, model name, the question) and everything that comes
  from the server.
- **Menus that are built once do not switch along by themselves.**
  `applyLanguage()` therefore calls `renderSourcePick()` and not
  `syncSourcePick()`: the latter touches the checkmarks and the button, but not
  the "All sources" line *inside* the menu — that one was set when the config
  was loaded and stayed put afterwards. The same goes for a button that
  temporarily replaces its text: remember the key, not the text, otherwise the
  old language comes back after restoring it.
- **The chosen language weighs more heavily than the language of the question.**
  `languageRule()` in `answer.ts` sets `Write in French.` as soon as the visitor
  has chosen French, even if they typed Dutch — they are looking at a French
  page. Without a choice, the old "follow the question" remains. The code goes
  through `isAnswerLanguage()` before it touches the prompt: that is input from
  outside and would otherwise end up literally in the system prompt.
- **That line in the system prompt is not enough — the demand has to come *after*
  the question.** Measured with `mistral-small:24b`: as a bullet at the end of
  the system prompt, `lang=fr` and `lang=de` both gave a perfectly tidy Dutch
  answer. The last thing the model reads before it writes are the Dutch chunks
  and the Dutch question, and it mirrors that language. `languageDemand()`
  therefore sits as the closing line of the user turn, after the question; with
  that, French, German and Spanish did come out. Two regression tests guard that
  it is there *and* that it comes after the question. Note the difference with
  the warning above about the `auto` rule: *there* no language may be named,
  here it very much may — the visitor has chosen it explicitly.
- **The guard in `route()` has to take the language into account.** It skipped a
  repeated question on question, mode, sources and view — but not on language. So
  a language switch did change the buttons and not the answer, and that looks
  like a half-broken translation. `state.answerLanguage` remembers which
  language the answer currently on screen was written in; it is separate from
  `state.language`, because the latter has already been updated by the time
  `route()` has to decide.
- **`?lang=` is *always* in the URL of a question**, unlike `sources`. The answer
  *is* written in that language, so a shared link without the language delivers
  something other than what it promises.

What is not translated and should not be either: the config errors and the
terminal lines. Those are for whoever runs the app, not for whoever visits it.
`emptyAnswer()` is the exception — that is the answer itself.

**The layout language sits in three places and has to stay in sync:**
`public/page.css` (the style), `src/prompts/page-render.md` (what the model knows),
and the allowlist in `public/sanitize.js` (what survives). If you add a class in
one place only, it visibly does nothing — or worse, it is silently filtered out.

**Model output never goes straight into the DOM.** It is text from a language
model about content from a foreign website. `sanitizeHtml()` is not optional.

**The examples in `docs/` are executed, not just read.**
The "Examples in docs/" test in `upload.test.mts` pulls every ```json block out of `docs/*.md`, runs it
through `readItems` and chunks it. Documentation nobody executes ages silently:
rename a field and the examples somebody starts out with are no longer correct.
If you add an example, it falls under this automatically. That paid off
immediately — the JIRA example produced five chunks where the text claimed four,
because the metadata line above the first heading survives on its own.

**The statistics page hangs off `/api/stats`, not off `/api/status`.** The
latter is requested every 15 seconds by every open tab; the per-source count
runs over the chunks and costs 137 ms on 800,000 chunks against 6 ms for
`stats()`. Fine if somebody explicitly asks for it, not as background noise. So
do not add anything to `stats()`.

The page also shows a source that is **no longer in `sources[]`** but still has
rows (`inConfig: false`). That is not an error but it is something to see: at
the next startup it gets cleaned up, and that is the only place that erases a
whole source.

`#stats` in the URL opens it immediately — bookmarkable, and the only way to
take a screenshot of it with headless Chrome. The hash goes through
`replaceState` and not through `location.hash = …`: the latter fires `popstate`,
and `route()` would then put the whole question to the model again.

## Optional login (Keycloak)

A personal setup needs no login; inside an organisation you do. So login is
opt-in, via OIDC against Keycloak, configured entirely in `.env`
(`.env.example` lists every option with an explanation). `src/auth-config.ts`
reads the environment, `src/auth.ts` registers the routes
(`/auth/login`, `/auth/callback`, `/auth/logout`) and the gate in front of
everything else; tests in `tests/auth.test.mts` and `tests/auth-flow.test.mts`.

- `KEYCLOAK_ENABLED`, `KEYCLOAK_ISSUER_URL`, `KEYCLOAK_CLIENT_ID`,
  `KEYCLOAK_CLIENT_SECRET`, `KEYCLOAK_REDIRECT_URI` carry Keycloak's prefix;
  `SITEMIND_AUTH_SESSION_SECRET` (≥ 32 bytes) signs *our* cookie and therefore
  carries ours. The old `SITEMIND_AUTH_ENABLED`/`SITEMIND_OIDC_*` names are
  refused by name: ignoring them silently would turn login *off*.
- Fail closed: any login setting without `KEYCLOAK_ENABLED` is a startup
  error, and the switch accepts only `true` or `false`.
- The machine side does not use the login: uploads use
  `SITEMIND_ACCESS_TOKEN`, `/mcp` uses `SITEMIND_MCP_TOKEN` (Bearer). The
  uploader cannot do an interactive login and does not try to.
- `/api/health` stays public (a probe has no session) and returns fixed
  reasons only.
- Local stack: `./start.sh [--build]` (Podman; passes `ca-bundle.pem` as a
  build secret, which `podman compose` cannot) or
  `docker compose -f compose.yaml -f compose.keycloak.yaml up --build`.
  The realm is `keycloak/sitemind-realm.json`, users **alice / alice**
  (roles `sitemind-user`, `jira`) and **bob / bob** (`sitemind-user` only).
  Both carry email, first and last name: Keycloak 26's default user profile
  requires all three, and without them every first login stopped at an
  "update your account" form. `--import-realm` skips a realm that already
  exists, and the `keycloak-data` volume keeps it across restarts, so a change
  to the realm file reaches only a fresh volume (`docker compose -f compose.yaml
  -f compose.keycloak.yaml down -v`); a running one is changed with
  `kcadm.sh`. The redirect URI and cookies are registered for `127.0.0.1`; a
  visit on another loopback name (`localhost`) is first redirected there
  (`onOtherLoopbackHost()` in `auth.ts`), because a login started on `localhost`
  came back on `127.0.0.1` without its flow cookie: "Sign-in could not be
  completed". Only between loopback names — behind a proxy the Host header
  differs from the public callback, and redirecting would loop.
- Logout ends Keycloak's session too (`endSessionUrl()` in `auth.ts`,
  RP-initiated logout with `id_token_hint`). Clearing only our cookie was no
  logout: the redirect to `/` went through Keycloak's still-live SSO session
  and signed the user straight back in. The ID token rides in the signed
  session cookie for that hint (dropped above 2500 characters; Keycloak then
  asks for confirmation). The realm allows `http://127.0.0.1:4173/` as post
  logout redirect; a real client needs its own root there.
- **Role-based access (`src/authz.ts`, `tests/authz.test.mts`)**: optional,
  only when `KEYCLOAK_ENABLED=true`. At `/auth/callback`, `extractKeycloakRoles()`
  unions `realm_access.roles`, `resource_access[clientId].roles`, and flat
  `roles` from both the ID token and the access token, and stores them in
  `sessions.roles` (`<dbPath>.sessions`, migrated via `ALTER TABLE` if missing).
  `requestRoles(req)` returns `null` when login is disabled (unrestricted) and a
  `ReadonlySet<string>` when enabled.
  - **App gate (`KEYCLOAK_REQUIRED_ROLES`)**: empty allows every signed-in user;
    non-empty requires at least one matching role, otherwise 403 (`auth.forbidden`
    JSON on `/api/*`, HTML with a `POST /auth/logout` form on browser GET —
    `/auth/logout` stays reachable so denied users are never trapped).
  - **Source gate (`KEYCLOAK_SOURCE_ROLES` and `sources[].roles`)**: sources
    without roles remain open to every user who can enter the app; sources with
    roles (in `sitemind.config.json`, `api_sources.roles` via `POST /api/upload`,
    or overridden per source by `KEYCLOAK_SOURCE_ROLES=jira:jira,hr:hr|admin`)
    require a matching role. Enforced on `/api/config`, `/api/stats`,
    `/api/status`, `/api/search`, and `/api/ask`. **Invariant:**
    `resolveSourceFilter()` must never return `null` for a signed-in user:
    sources may be registered after the request begins. The worker intersects
    the selection with the current permissions inside its ranking snapshot,
    and checks permissions again when it reads the final text. Re-registering
    a source id cannot preserve an earlier permission. Status and statistics
    derive totals, models and dates from permitted sources in one snapshot.
    When the user has 0 permitted sources or asks only for
    restricted ones, it returns an empty `Set` and the route short-circuits to
    empty results without querying the store.

## Conventions

**Everything in this repository is English.** Comments, identifiers, file names,
error messages, the server's terminal output, config errors, test names, every
Markdown file, the Dockerfile, the Kubernetes manifests and `.env.example`. No
exceptions, and no "but this line is only for us". The project is open source
and international; a contributor who cannot read the comments cannot fix the
bug they explain.

**The one piece of Dutch that stays is product content.** `public/i18n.js`
carries the interface texts in five languages, and `nl` is one of them —
alongside `de`, `fr` and `es`. Those are translations for visitors, not source
language. The same goes for the five sentences in `NOT_FOUND` in `answer.ts`
and for the Dutch BM25 stopword list in `store.ts`, which is behavior: translate
it and keyword search changes.

**The site stays multilingual, and that has a cost.** A Spanish visitor who gets
an English error line is exactly the half-translation the rest of this project
guards against. So every visitor-facing error carries a `code` next to its
English `message` (`error.noquestion`, `error.toolong`, `error.empty`,
`error.internal`); `showError()` in `app.js` looks it up in `i18n.js` and falls
back to the server's English text when it does not know it. That fallback is
deliberately not a bare key on screen: a new code from a newer server should
produce a readable sentence, not "error.toolong".

Two messages deliberately carry **no** code: a `ModelError` and the offline
notice. They name a host and sometimes a command ("start `ollama serve`"); that
is the next step for whoever runs the app, and an i18n key would hide it.
`explainEmptyIndex()` goes to the log rather than to the browser for the same
reason — a visitor has no use for "node scripts/upload.js".

**The UI's default language is English** (`DEFAULT_LANGUAGE` in `i18n.js`), and
so is the text hard-coded in `index.html`. A visitor's own language still wins:
`?lang=` first, then their stored choice, then the browser's. The default only
decides what someone with no preference at all sees, and for an international
project that is English.

- **Prompts to the model in English** — small models follow English
  instructions noticeably better. Do not name an example language in the
  language rule: "answer in Dutch if the question is Dutch" pushed
  `llama3.1:8b` into Dutch for English questions.
- Comments explain *why*, not *what*. Follow the existing style.
- Error messages name the next step. "The index is empty" is a dead end;
  `explainEmptyIndex()` shows how to do it properly.

**A page whose new version yields no text keeps its old version, and the item
fails.** `indexPage()` returns `{ empty: true }` when extraction leaves no
chunks, writes nothing, and `ingestItem()` reports the item as `failed` ("no
text left in body after extraction"). It used to call `store.removePage`
instead; that turned a failed extraction — a broken export, an oversized table,
a body of nothing but `<script>` — into a silent delete of content that was
fine a moment before. A failed extraction is not an order to delete: the
uploader sees the failure, and removing a page is the explicit DELETE endpoint's
job. `tests/ingest.test.mts` pins this ("An empty or oversized extraction keeps
the metadata and the content").

The app has no run with a beginning and an end, so there is no harvest to
compare against: deletions go through the explicit DELETE endpoint — see the
sources section above.

**Vectors carry their provenance.** `pages.embed_model` says which model they
were made with, and `loadVectors(model)` filters on that. The old majority
heuristic on dimension did not even see two models *with* the same dimension
(bge-m3 → mxbai, both 1024) and simply compared them against each other. Leave
that filter in place, even though it looks redundant.

**Model errors carry their status code.** `ModelError.status` is `null` on a
connection error and otherwise the HTTP status. It determines whether the
indexer makes a retry (5xx yes, 4xx no) and whether the hint "start `ollama
serve`" is allowed — if the server answered with a status, then it *is* running
and that hint is misleading. With protocol `openai` that hint is wrong anyway:
there you do not start anything with `ollama serve`. And `chatStream` sends
`think: false` only to Ollama models that have the `thinking` capability;
sending it blindly gives HTTP 400.

**Reasoning is switched off on the OpenAI side too.** `chat_template_kwargs:
{ enable_thinking: false }` goes along by default — vLLM and llama.cpp pass it
to the Jinja template, which ignores a variable it does not know. Measured on
2026-09-29 against llama.cpp with Qwen3.6 and thinking on: page mode spent all
1500 tokens on `reasoning_content`, the page stayed empty for 57 s and then
said "ask a shorter question"; with `reasoning_format: none` the reasoning
itself streamed onto the page, because the Qwen template opens `<think>` inside
the *prompt* and the stream starts with bare reasoning. With the kwarg: text
after 5.6 s, done in 17 s. A server that refuses unknown fields (OpenAI itself)
answers 4xx before the first token; `provider.ts` then drops the kwarg for that
endpoint and asks again, like the system-role fold. What is left is caught
twice: `inlineThinkFilter` holds back a *leading* `<think>…</think>` block in
`content`, and `finish_reason: length` with reasoning but no content is a
`ReasoningBudgetError` that names `chat.maxTokens` instead of the translated
"ask a shorter question". `reasoning_content` deltas are counted, never shown,
and so is the tail `inlineThinkFilter` holds back inside an unclosed `<think>`
(it counted none of `<think>abc` + `def`, and a `length` ending got the generic
message). A reasoning-only stream that ends with `finish_reason: stop` showed
"No answer received." with no hint; `finishError()` in `model.ts` makes that a
`ReasoningOnlyError` that names the server's reasoning setting. The kwarg
retry (`looksLikeKwargsError`) only fires on a 400/422 that *names*
`chat_template_kwargs` or `enable_thinking` next to a refusal: a bare
"unrecognized" also matched "unrecognized model", asked twice for nothing and
switched `thinkingOff` off for good with a warning that blamed the kwarg.

A server that *answered* with something unusable — the wrong number of
vectors, vectors of differing length, a dimension that no longer matches the
index — throws `ModelOutputError`, a subclass with status `null`. Before, those
were plain `ModelError`s with status `null`, the shape of a refused connection:
one item with a dimension mismatch put the app offline for every visitor and
started a reconnect that could not fix anything. `countsAsOutage` says no to
it, and the batcher neither retries nor splits it. The HTTP hint also depends
on the kind of call (`hintForStatus(status, protocol, 'embed')`): an embed 400
carried the chat hint about Gemma's system role, while there it is the input
(too long for the embedding model's window).

**Two protocols, one seam.** `src/provider.ts` is the only place that knows
which server does what; `src/ollama.ts` and `src/openai.ts` are bare protocol
and `src/model.ts` is the shared HTTP work. The rest of the app calls `embed()`
and `chatStream()` and notices no difference. Four things you must not turn
around:

- **Detection tests `/api/version` before `/v1/models`.** Ollama also serves an
  OpenAI layer. If detection guesses "openai" there, *nothing* breaks — only
  `keep_alive` and the `thinking` capability disappear, and nobody notices that
  until a thinking model leaves the page empty for minutes.
- **The OpenAI stream is SSE, not NDJSON.** `data: {…}` per line, `[DONE]` as
  the closing marker, the token in `choices[0].delta.content`. And
  `stream_options.include_usage` has to be sent along, otherwise no `usage`
  comes back and the truncation warning that *does* exist with Ollama
  disappears — silently.
- **`num_ctx` does not exist with OpenAI.** There the window is fixed at startup
  (`--max-model-len`); `chat.numCtx` is then an *assumption about that server*
  which only bounds the prompt budget in `answer.ts`. If it is out of step, you
  over- or underestimate that budget.
- **Discovery happens once per endpoint** (`resolved`, a WeakSet). Without that
  memoization every question and every embedding batch costs two extra requests
  in order to establish something that does not change for the lifetime of a
  process.

**Embedding also happens on every question.** This is the easiest point of the
whole architecture to forget: `search.ts` embeds the question before any
searching can be done, because it has to land in the same vector space as the
chunks. So a ready-made index does take the embedding model out of the
*indexing* path, but not out of the *question* path. `"embed": null` is
therefore a real choice and not an optimization: it switches vector search off
entirely and leaves only FTS5. The indexer then writes pages and FTS chunks
without embeddings, and both the terminal and the UI say that only keyword
search is being used. If FTS5 drops out *as well*, there is nothing left to
search with and the server warns about that separately — either of the two on
its own is survivable, together it is a dead product.

**The per-request deadline must not cut the answer off.** A fetch signal keeps
hanging on the body stream after the headers. Measured: a healthy stream that
sends a line every 100 ms was truncated by a deadline of 500 ms after 4 of the
20 pieces. With a chat answer that is fatal — 1500 tokens at ~8 tok/s takes well
over three minutes against a `REQUEST_TIMEOUT_MS` of 120 s — and because that
error carries *no* status, `noteFailure` afterwards put the app offline
for *every* visitor. `withDeadline()` therefore returns a `detach()`, and
`postStream()` calls it as soon as the headers are in. Use `postStream` only for
the two `chatStream` calls; `embed` goes through `postJson` (the clock covers the
body and is cleared in `finally` — it used to leak one 120 s timer per call) and
a probe or preload through `postDiscard` (cancels the unread body).

**The wait for the first token has its own budget.** Model load, queueing and
prompt evaluation on a CPU easily exceed 120 s, and Ollama sends no headers
before the first token. `chat.firstTokenTimeoutMs` (10 min) is the header
deadline of a chat stream *and*, through `StreamPace`, the read limit until real
content arrives — not until the first line: vLLM sends headers and a role-only
delta at once. Only after that does `IDLE_TIMEOUT_MS` apply. A timed-out
`ModelError` carries `timedOut`; `outageVerdict()` in `request.ts` does not put
the app offline for it while another answer streamed recently or the server
still answers a cheap GET.

**The vector cache must not evict and must not reorder.** `loadVectors` scans
every single search in `ORDER BY id`, and that is the pessimal case for LRU.
Measured with a cache that could hold half the pages: a 5% hit rate instead of
50%, because every miss threw away exactly the page that was up again a few
steps later. Keep-what-is-there keeps the head of the scan permanently resident.
Space is freed via the revision invalidation; *that* is the only thing that
should evict on grounds of content.

**How big that cache may be is the host's choice, not the repository's.**
`search.vectorCacheMiB` bounds it and `SITEMIND_VECTOR_CACHE_MIB` overrides that
per host — the same index runs on a laptop and on a server with room to keep all
of it resident, and on a board with unified memory the budget competes with the
models on the same GPU. `DEFAULTS` holds 512 MiB for a config that does not
mention the setting; the shipped `sitemind.config.json` sets 4096, because 512
keeps a large index at a fraction resident and that costs a full cold scan per
question. The bound is a ceiling and not a reservation: `mayCache` fills lazily,
one page at a time, and stops there, so a value above what your index needs
costs nothing. `0` switches the caching off and not the vector search:
`mayCache` then refuses every page and each question reads its blocks from
disk again.

That makes the number a deployment concern as well, and `k8s/deployment.yaml`
has to follow it: at 800,000 chunks of 1024 dimensions a fully resident float32
index is 3.05 GiB, so a `limits.memory` below the ceiling plus Node's baseline
gets the pod OOMKilled exactly as the cache fills — which looks like a crash
under load and not like a setting. `requests.memory` stays at the floor for a
small index, which makes the pod Burstable: raise it along once the cache is
really resident, or the kubelet evicts the pod under node pressure.

**`bumpRevision()` alongside `recordChange()`, and that difference is not a
detail.** The search worker resets the *whole* cache if `PRAGMA data_version`
moves while `vectorRevision` stays the same — the safety net for writers outside
the app. A write of our own that only touched metadata looked exactly like that:
the branch in `updatePageMetadata` that only updated `input_hash` marked
nothing, after which every question during a resumed run read the complete cache
off disk again. If you touch vectors, use `recordChange`; if you only touch
metadata, use `bumpRevision`. And never write outside `transaction()`: a bare
`setMeta` is a commit without a bump. The `embedDim:<model>` pin was exactly
that — one full cache reset per model — and now goes through `upsertPage`.

`vector_changes` keeps one row per live page (each change overwrites it), but a
deleted page's row used to stay forever. `pruneVectorChanges` drops deleted
pages' rows more than 4096 revisions old, in steps of 1024, and records the
floor in `meta` (`vectorChangesFloor`); `cacheDecision` resets a cache whose
revision is below the floor, because invalidating could no longer name what was
deleted and that page's matrix would hold cache budget for good.

**An unhandled rejection terminates the process.** `connect()` deliberately
rethrows everything that is *not* a `ModelError`, and `scheduleReconnect()`
calls `connect()` with `void`. Reachable with the default settings: the
warmup embedding goes through the same WorkQueue as the uploads, so during a
bulk upload it gives a `QueueFullError` — not a `ModelError`. `runConnect`
therefore catches *everything* and schedules a retry, `scheduleReconnect` has a
second `.catch`, and `server.ts` does `connectModels()` without `await` but
*with* a `.catch`. Do not remove any of those three: the process then stops
without the `onClose` hook running, and therefore with an uncheckpointed WAL.

**A dead search worker restarts, and `/api/status` says so.** `stopped` was set
and never cleared, so every question failed for the rest of the process's
lifetime while the status bar stayed green — that one reads the store on the
main thread. The worker carries the vector matrices, so OOM is the most likely
end here and that is precisely what is recoverable. `SearchWorker.health()`
hangs under `search` in `/api/status`, and `StoreWriter.health()` under
`writer` (crashes, `lastCrash`, `stopped`): after five writer crashes in a row
every write was refused, the uploader printed "internal error" and the status
said all was well. A probe reads only the status code and `/api/status` is
always 200, so the Kubernetes livenessProbe looks at `/api/health` instead:
503 once either has stopped for good (`livenessVerdict()`), never for the
model server.

**The content of a passage sits inside a fence.** `hit.text` went into the
prompt raw with `\n\n` as the only separator, so whoever is allowed to write in
the source could imitate a next, non-existent passage: its own number, its own
`Source:`, a date newer than any real page, and a `URL:` of its own. If the
model cited that invented number, `buildCitations` linked it to a *real* page.
`passageFence()` makes an unguessable marker per request; `excerpt()` puts it
around the content and `CONTEXT_INTRO` explains what it means. The budget
accounting stays correct because `selectContext` uses the same `excerpt()` for
the overhead — so pass the fence to both.

**The token estimate is off by a factor of two with a lot of punctuation.** ~3
bytes per token holds for running text; measured upper bounds are 2.68 for a
markdown table, 2.09 for a list of ids and 1.89 for minified JSON — exactly what
a Confluence or Jira export produces. Underestimating costs you the system
prompt (Ollama truncates from the front, vLLM refuses with HTTP 400);
overestimating costs one chunk. See `tokenCost()`; the truncation branch uses
the same measure. The factor rises smoothly from 1 to 2 with punctuation plus
half the digits; a hard jump at 20 % counted an id list at exactly 20 % as
prose. The measured bounds are test anchors in `unit-core.test.mts`.

**`detectFormat` separates block tags from inline tags, and looks past code.**
You do not accidentally write block tags in markdown and they decide
immediately. `<br>`, `<a>`, `<b>` and `<code>` on the other hand *do* occur in
markdown: a `<br>` in a table cell is the common trick for a line break. One
combined list caused a Jira export to be read as `html`, after which the
headings disappeared, `heading` stayed empty and the chunker cut on length
instead of on section. Code is stripped first, because on a documentation site
writing *about* `<div>` is perfectly normal.

**Regexes over an uploaded body must stay linear.** They run on the main
thread in `readItems`. `^\s*` with `/m` crosses line breaks, so every line
start rescanned all following blank lines: `'a' + '\n'` × 80,000 took 80 s.
`[^>]*` scanned to the end of the body for every unclosed `<b`. Hence `[ \t]`
in the markdown markers, `[^<>]*>` in the tag patterns, `\s+` plus a check in
`squash`, and the `{#anchor}` split in code instead of `\s*\{#` in a regex.
`unit-ingest.test.mts` pins each with a 200,000-character input under a second.
The renderer in `public/markdown.js` runs on the same bodies; see "The
markdown renderer runs on uploaded content" below.

**`HEADING_ANCHOR` may contain inline markup.** With `[^<]` the match stopped at
the first inline tag: `## Comment — **De Vries** {#comment-1}` got no `id` (so
the citation landed on the top of the page) *and* `{#comment-1}` stayed
literally in the heading text, and thereby ended up in `chunks.heading`, in FTS
*and* in the embedding. The warning still holds: not `[\s\S]`, but a negative
lookahead for a heading boundary. The regex (`HEADING_ELEMENT`) now only finds
the heading; `splitHeadingAnchor()` takes the `{#…}` off its end in code.

**The markdown renderer runs on uploaded content, so it has to be linear.**
`public/markdown.js` is also the upload path's renderer, and five of its
patterns were quadratic on input anyone with the upload token can send:
the `**` regex on unclosed openers (8,000: 0.3 s), the link regex on a run of
`[` (16,000: 0.5 s), the table-separator regex on a long dash run (20,000:
1.9 s), the fence search from every unclosed ``` (8,000: 1.6 s), and the
`\s*\{#` in the old one-regex `HEADING_ANCHOR` on a run of spaces (20,000:
0.9 s). The first two are scanners now that reproduce the regexes exactly
(fuzzed against the old output, 300,000 inputs, no difference); the anchor
comes off the trimmed heading in a second step. `tests/unit-frontend.test.mts` and
`tests/unit-core.test.mts` run each case with a time bound. Before adding a regex
there, try it on 20,000 repetitions of its own prefix without the rest.

**`renderMarkdown(text, n, { streaming: true })` is for the UI's in-between
renders only.** There an unclosed fence runs to the end as `<pre>`: rendered
literally, a code block still being typed showed `# comment` as a heading and
`[2]` as a chip, then jumped. The final render in `finish()` and the upload
path leave the option out and keep the literal rule for a stray fence.

**The deduplication in `chunkPage` looks at heading *and* anchor, not just at
text.** Headings are not a block, so two sections with the same sentence stood
right next to each other in `page.blocks`. Measured: "Windows → Not supported"
followed by "Linux → Not supported" made the entire Linux section disappear,
after which a question about Linux produced the Windows chunk *with* a source
citation.

**Unknown keys are an error at the top level *too*.** `mergeSection` rejects
them inside a section; `loadConfig` read the top level by hand and checked
nothing. `"serach": { "topK": 20 }` loaded without a word, and `"dbpath"` with a
lowercase p silently put the index back on the default path instead of on the
volume.

The same silence had three more doors. `mergeSection` tested `k in base`, which
walks the prototype, so `"toString"` or `"constructor"` counted as known — it is
`Object.hasOwn` now. The top-level text fields (`dbPath`, `title`, `subtitle`,
`answerLanguage`) fell back to their default on a wrong type; `readText()` makes
that an error. And `checkCrossFields()` refuses `chunk.overlapChars >=
chunk.targetChars` and `search.topK > search.candidates`, relations that
`checkTypes` cannot see because it looks at one field at a time.

**Errors become replies in one place.** `errorReply()` in `src/request.ts` maps
an error to status, headers and the visitor-safe body. The mapping was written
out four times in `app.ts` and had drifted: DELETE and `/api/search` sent their
429 without `Retry-After`. Routes call `sendError()` and nothing else.

**The dimension of the embedding model is pinned down in `meta`.**
`pages.embed_model` is a *name*, and that does not change when the model
underneath it *does* change. If a build with 768 dimensions arrives under the
same name, the changed pages get 768 and all the others keep 1024;
`vectorSearch` skips deviating dimensions, so from that moment on vector search
only yields that handful. No error, no warning, and BM25 keeps working — so it
looks healthy. That is why `indexPage` refuses a deviation *with* a next step,
and `upsertPage` pins `embedDim:<model>` inside the page's own transaction —
where it also catches two first pages of one model in the same group.

**`chunkPage` flushes *before* appending, not after.** Afterwards, every chunk
overshot `targetChars` by the full length of the last block — measured 2851 at a
limit of 1400 — and undid the cutting work of `splitOversized`. On top of that,
a table that does not fit in one chunk gets its header row plus separator row
before *every* piece; without that, everything after the first piece is no
longer a table and the model cannot see what column 3 means. The carried
overlap counts towards the limit as well: its oldest blocks are dropped until
the new block fits (it overshot by the whole overlap, measured 1604 at 1400).

**The deeplink replaces a fragment, and encodes the id** (`anchorUrl()`).
`https://x.test/p#top` became `…#top#req`, and an HTML id like `a b"<x>` was
stored raw in the link.

**`th` and `td` belong in `BLOCK_ELEMENTS`, and the descend branch looks at
`pre,table,h1..h6`.** Otherwise a table inside an `li` or a `blockquote` went
through `$el.text()`: cell text glued together into "NameStatus" and the column
relationship disappeared. A heading inside such a container never reached
`headingPath` — Confluence panels regularly render as `blockquote` — so that
chunk missed both its heading context and its deep link, and the heading
exception to the noise threshold did not apply.

**`find()` *with* a context is quadratic in the number of direct siblings.**
Cheerio sorts that result with `compareDocumentPosition`, and that looks up, per
node, its index in the parent's child list. Measured: 542 ms for a flat page
with 8000 paragraphs, against 192 ms with the `scopedFind()` helper that
searches document-wide and filters. Even a selector with zero hits cost 67 ms,
because it is in the sorting and not in the matching. The same goes for the
per-element calls: `prepend('\n')` runs the fragment parser (hence domhandler
`Text` nodes), and `parents()`, `find()` and `children(sel)` inside loops are
replaced by plain walks over `.parent`/`.children`. Measured −30 to −46 % on a
4000-row table, 8000 flat paragraphs and nested sections, with byte-identical
output on every page the suite extracts.

**Extraction runs in a worker pool from 16 KiB up, and always during a bulk
upload.** `src/extract-pool.ts`; the pure work is `runExtractJob()` in
`src/extract-job.ts`, so inline and worker run the same function. A 1 MiB page
blocked the event loop for 740 ms inline; through the pool the largest delay
was 21 ms. With more than one item being ingested (`trackIngest`), every job
goes, whatever its size (`runsOffThread`): a first upload with a fast
embedder had the main thread 87 % busy, a third of it inline extraction of the
70–80 % of items below 16 KiB, with both workers idle 70–90 % of the time. A
job of size 0 (an `html` item's document, which is concatenation) never goes.
Four more things that follow from that: the pool has up to three workers
(`poolSize`), an app with an upload token boots them at startup
(`warmExtractPool`, a worker needs a few hundred ms for tsx and cheerio), each
worker holds two jobs (`JOBS_PER_WORKER`: with one, a worker sat idle while
the main thread was inside a 15–25 ms group commit and could not send the
next), and an item the index has never seen renders and extracts in one round
trip (the `item` job). A crash fails only the job that was running; the one
waiting behind it in that worker goes back to the front of the queue.
Three things to keep:
an `ExtractionError` is serialized with a flag, because `instanceof` does not
survive the boundary and `describeError` only shows that class to the
uploader; a crashed worker fails its own item and is replaced, never the
process; and cancelling a running job only releases the caller — cheerio is
synchronous, so the answer is thrown away when it arrives.

**`/api/stats` runs on the main-thread store, not via the search worker.** That
worker handles messages strictly serially, and `detailedStats()` is a LEFT JOIN
with GROUP BY over all the chunks. For as long as it ran, *every* question stood
still. The reason for doing it in the worker (one connection per database) did
not apply: `app.ts` has its own store. There is a five-second cache on it.

**The connection generation determines whether an error still counts.**
`noteFailure` only looked at `ollama.ok` at the moment of the error. A
question that hit its deadline after 120 s while the reconnect had already
succeeded at t=15 s still put the app offline for everybody — on the grounds of
an error that was 105 seconds old. Every route records `connection.generation`
before the work and passes it along. All of this is `ModelConnection` in
`src/connection.ts`, a class without Fastify so that the gating and the
reconnect rules have unit tests (`tests/connection.test.mts`).

**An SSE consumer that does not read gets 30 seconds.** Waiting for `drain` with
only the close signal meant waiting until the OS gave up on the TCP connection:
one sleeping mobile tab thus occupied one of the two answer slots for hours, and
the heartbeat did not notice because it skips the write as soon as
`writableNeedDrain` is set. After the deadline comes `destroy()`, because only
then does `close` fire and only then does `clientAbort` stop the work behind it.

**Upload bytes are bounded before reading.** The queue bounds the *work*; the
429 only came after buffering and parsing the body. With four concurrent uploads
plus sixteen waiting, twenty requests of `maxUploadBytes` could be inside the
app at the same time. The `onRequest` hook counts the announced bytes, for the
upload routes and `/mcp` alike; `bodyLimit` remains the hard limit per request.

**The system role is not universal.** Gemma-style chat templates reject it with
HTTP 400 from inside the Jinja template. `provider.ts` tries it once, and after
that folds the system text into the first user turn (`foldSystemIntoUser`). That
retry is safe because the 400 falls before the first token; do not move it to a
place where streaming may already have started. The fold is remembered per
endpoint (a WeakMap, like the thinking capability), not process-wide.

**Every Ollama chat call sends the same `num_ctx`.** Probe, preload and answer
go through `loadOptions()`; a probe without `num_ctx` made Ollama load the model
twice, and again on every reconnect. `chat.preload` loads the model while a
question is being searched — fire and forget, never an outage.

**Do not cork the SSE response.** Node already sends the writes of one tick as
one `writev` (3 socket writes for 200 tokens); `res.cork()` on a chunked
response made that 205, and a response ended while corked lost its tokens.
`tokenCoalescer()` merges the tokens of one tick into one frame instead.

**Historical measurement from before the search worker.** Measured on a
synthetic index of 800,000 chunks (roughly 200,000 Confluence pages), 1024
dimensions, a 3.7 GB database. Three things turned out to be expensive, and all
three for a reason that is invisible at small scale:

- **`keywordSearch` did two joins that did nothing.** `JOIN chunks` and
  `JOIN pages` are only there in order to be able to filter on source. Without a
  filter they cost two index lookups per hit: **6308 ms → 35 ms** for one rare
  word. So build the query in two forms and leave the joins out when `sources`
  is `null`.
- **`vectorSearch` created an object per chunk and sorted all of them.** 800,000
  allocations plus a sort of 800,000 elements in order to keep 60 of them — more
  work than the cosine itself. Now a top-K in two flat arrays: **844 ms → 515
  ms**, and the remaining time *is* the cosine (measured separately: 513 ms).
- **`stats()` grouped without an index on `pages.source`**, and is requested
  every 15 seconds by every open tab: **110 ms → 25 ms**.

The cold vector search went from 24427 ms to 4459 ms, but that is a side benefit
of less allocation. Since 2026-09-10, retrieval runs in a worker
and vector matrices are updated per page. The cold first search stays linear, but
one upload no longer causes a full rebuild. `npm run benchmark` measures these
paths on temporary data.

## Pitfalls that have cost time

- **In `page.css` every `> * + *` spacing rule loses to the component resets.**
  `.doc > * + *` is (0,1,0); `.doc p { margin: 0 }` and `.doc h1, .doc h2,
  .doc h3 { margin: 0 }` are (0,1,1) and therefore always won. Only elements
  *without* a margin rule of their own (`.grid`, `.callout`) got their 30px —
  the lede stuck to the title and every heading to the block above it. That was
  masked with `margin-bottom: -12px` on the headings, which at document level
  worked out exactly right (30 − 12 = 18) but leaked in every container with a
  smaller spacing of its own: in a `.card` it became 8 − 12 = −4 and the heading
  slid *over* its own paragraph. All the spacing now sits in one block at the
  bottom of `page.css`, every rule *with* a type selector so that it weighs as
  much as the reset, sorted from generous to tight. Do not move that block
  upwards, and never put a negative margin in it. Containers have `.doc` in
  front of them for the same reason (`.doc .card > * + *`), just like
  `.doc .tags`.
- **The source highlight cannot lean on `:target`.** There *is* a
  `.source:target` rule, but it never fires: the click deliberately uses
  `history.replaceState` instead of `location.hash`, otherwise the back button
  produces a popstate and the whole question goes to the model again. And
  `#source-3` points at an empty `span.source-anchor` *inside* the row, not at
  the row itself — hence `closest('.source')` in `highlightSource()`. Those
  little anchors hang **inside `.source-title`** and not loose in `.source`: as a
  direct child they are flex items, and then the row's `gap: 8px` does count
  between them as well, even though they are zero wide. Every extra citation
  thus pushed the site name 8px to the left — measured with four numbers: 37px
  of margin on the right instead of 13px, which made the right-hand edge appear
  to jump about from row to row. The forced reflow (`void row.offsetWidth`) is
  there because removing-and-putting-back within one frame otherwise counts as
  "nothing changed", and clicking the same number twice visibly does nothing.
- **`[hidden]` loses to a `display` of its own.** `.offline { display: flex }`
  made the `hidden` attribute meaningless, and `<section class="results"
  hidden>` was never made visible. There is now
  `[hidden] { display: none !important; }` in `style.css`; leave that in.
- **A source row names its source as soon as there is more than one.** Two
  sources can both have a page called "Getting started", and then there are two
  identical rows and no way to see which is which. That is why `StoredChunk`
  carries `source` *and* `sourceTitle`; the title comes from the config or
  `api_sources`, which is why `getChunks` reads the titles once per call and
  not per chunk. With a single source it is left out — then every row says
  the same thing and it is noise instead of answer. In the layout the source name
  does *not* shrink along: the title already wraps over several lines anyway,
  and a label truncated to "User Manual Ha…" is precisely what fails to answer
  the only question that column asks.
- **The source list groups per page, not per chunk.** The search returns chunks:
  four passages from the same manual are four hits, and ungrouped that page
  appeared in the list four times — with a heading, a quote *and* a URL per row.
  That left everything there except the answer to the only question the list
  asks: where does this come from? `groupByPage()` sits in
  `public/citations.js` and not in `app.js`, because `app.js` touches the DOM on
  import and is therefore untestable. Watch the `source-N` ids: the model cites
  per chunk, so one row carries several numbers — the first as the `id` on the
  link, the rest as empty `span` anchors inside it. Remove those and a click on
  `[2]` no longer jumps anywhere.
- **`describeFetchError` lives in `src/neterror.ts`, not in the crawler.** As
  long as it only lived there, a closed Ollama port and a non-existent host both
  gave the same meaningless "fetch failed".
- **The sanitizer sets `target`/`rel` *after* the attribute loop.** The loop runs
  over a snapshot, so a `target` that was *in* the tag after the `href` wiped out
  the value it had itself just set. And only `#source-N` is an allowed anchor:
  every other fragment goes nowhere (ids are stripped) but *does* fire
  `popstate`, and then the whole question was put to the model again.
- **Nothing may sit below the answer while it is streaming.** The sources come in
  before the first token (measured: `sources`, *then* 123 token events), but they
  are displayed *below* the answer. Putting them down straight away meant they
  were pushed downwards for the entire length of the stream. `renderSources` is
  therefore only called in `finish()`; the `sources` event only remembers. The
  count *is* needed immediately, though, because the renderer only makes `[3]`
  clickable if source 3 exists.
- **`route()` runs *before* the network calls at startup.** If it came after
  them, a shared link with `?q=…` would first show you the home screen while the
  config and the status were on their way, and the question would only be sent
  afterwards. `ask()` does not need the config — that only fills in the model
  name.
- **A streaming answer is patched into the page, not replaced.** Replacing the
  subtree on every render cost 133 ms for an 18 KB page answer and 56 ms for 7
  KB of markdown on a Raspberry Pi 5, mostly layout of unchanged nodes;
  `patchChildren()` in `public/dom-patch.js` keeps equal nodes and patches
  text from the first differing character, measured 23–40 ms and 8–9 ms. Two
  rules follow. Set anything the final nodes carry (the citation
  `aria-label`s) on the detached fragment *before* patching, or every chip
  differs from its fresh copy and is replaced each time. And scope queries to
  the answer container, not `document`. The render interval is
  `renderDelay()`: at least 100 ms, otherwise four times the last render.
- **The status poll is skipped in a hidden tab and never runs twice at once.**
  `visibilitychange` refreshes when the tab comes back; a stream error and the
  Reconnect button force a poll. Every `fetch` whose body becomes state goes
  through `readJson()`, which throws on a non-OK status: a 500 from
  `/api/stats` used to leave the sheet blank with an unhandled rejection.
- **The frontend has no build and therefore no typecheck.** If you rename a field
  in `state`, nothing notices. That is how the copy button copied `undefined`
  for months (`state.markdown` no longer existed, it had become `state.raw`).
- **Layout you *can* see here, and that pays off.** You do not need a test setup
  for the UI in order to find a cascade bug — a standalone little HTML file that
  loads `style.css` and `page.css` with some representative markup in it, and
  then:

  ```bash
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless \
    --force-device-scale-factor=2 --window-size=900,1100 \
    --screenshot=na.png --allow-file-access-from-files fixture.html
  ```

  That is how the specificity bug above came to light, and straight away two
  more that nobody had reported. For DOM logic the same trick works with
  `--dump-dom` and `--virtual-time-budget=2000`: have the script put its outcome
  in a `<pre>` and read that back. Do this on *every* change in `page.css` or
  `style.css`.

  **On Linux, add `--password-store=basic`.** Without it headless Chrome and
  Chromium hang forever on every `http://` URL while `file://` works: the
  cookie store waits for the Secret Service over D-Bus, and a locked
  gnome-keyring never answers. Found on 2026-09-29 — no connect() to the app
  at all under strace; Playwright works because it passes that flag.
- **Ollama errors and aborted requests are not the same thing.** A visitor who
  clicks away produces an `AbortError`; that must not be wrapped as an
  `OllamaError`, otherwise the app marks Ollama as offline for everybody.
- **Progress lives in the uploader, not in the server.** The app has no run
  with a beginning and an end, so it has no progress to show; what a terminal
  sees are the lines of `scripts/upload.js` (and of the other client scripts),
  and `SITEMIND_DEBUG=true` for the server's own steps.
- **The uploader shows an exact item total and a fixed progress bar.** That is why
  `countItems()` counts regular JSON files up front, arrays included, with at
  most four concurrent reads. Only the counts are kept — plus, with the
  fingerprint pre-check on, a verdict per item (the survey, see "Bulk upload"
  below); after that the upload pipeline reads again only the files that hold
  something to send, in its bounded buffers. No silent counting phase: the
  terminal first shows `Counting items...` with the file progress.

  The upload bar counts completed items, errors included, and shows a percentage
  and `(processed out of total)`. Below it are the four status counters, fixed in
  alignment. Individual item lines only with `--verbose`; error details stay in
  the final result. Redirected output uses no cursor codes, and writes a
  snapshot every 10 seconds or every 5% of the total, whichever comes first
  (`snapshotDue()`); once a second made 3,600 lines per hour of upload.

  Batch sizing uses the byte count the JSON scanner already has (`frame.bytes`),
  and an item is serialised once, when its batch is sent. The count is of the
  file's text, so indentation makes it a little high and a `--format` default a
  little low; a batch that is too large still comes back as a 413 and is split.

  FIFOs and other streams are not opened up front: they would block the counting
  phase or consume content. Their total is unknown until they have been read. The
  existing FIFO test has to keep passing. The ID check spans the whole import,
  never per file; different IDs may carry the same URL, within one batch as well.
- **`tests/` fell outside the typecheck.** `tsconfig.json` had only `src` in
  `include`, so a test fixture that no longer matched its type (an extra field in
  a shared type) stayed silently broken: `undefined` where a number belonged.
  `tests` is in there now, with `allowJs` alongside it because the tests import
  `public/markdown.js`. `public/` itself is still not checked.
- **Turning off certificate validation works process-wide, not per request.**
  Node's fetch has no `rejectUnauthorized`; the only knob is
  `NODE_TLS_REJECT_UNAUTHORIZED`, and that applies to *every* TLS connection of
  the process — including the one to the model server. That is why there is no
  knob for it in this app anymore. If the script that fetches your content has an
  internal certificate to swallow, that flag belongs there and not here.
- **`npm install <pkg>` has wrecked the devDependencies here once.** If you want
  to install something temporarily for a test, do that in a separate directory
  outside the project.

**The embedding endpoint has a directory of its own.** `embedding/` contains a
Dockerfile (Ollama with the model already in it) and a README about model
choice, downloading and the three ways to run it. It stands apart from
`MODEL-CHOICE.md`: that one is about both models together and about choosing a chat
model, this one only about the vector side. If you add something there, keep it
in one of the two — two places that claim the same thing drift apart.

## Verified against real systems

- **The running app *has* now been seen.** On 2026-09-08 with `npm start`, two
  pushed Jira items, a real question and headless Chrome: the home screen, the
  citation list and the answer with `[1]` are correct. What was measured along
  the way: BM25 finds `PROJ-124` as keyword hit 1, so the key survives the
  text-to-HTML path; a second push of the same items gives `0 saved, 2 skipped`,
  so the `lastUpdated` comparison works.
- **Seen on 2026-09-26 against real models:** chat on llama.cpp
  (`llama-server`, Qwen3.6-35B-A3B, OpenAI protocol, detected as such because
  `/api/version` is a 404 there) and embeddings from the `embedding/Dockerfile`
  image on the same Raspberry Pi 5. Refs mode and page mode with real content
  both answer with working citations; page mode with `lang=fr` answered in
  French with the layout classes intact. The source filter narrows
  `/api/search` to one source. `/mcp` without a token is a 401; `get_page` on
  an 86-chunk page takes 28 ms and joins the chunks without seams. The two bugs
  this found — the socket inactivity timeout and same-size retries of a timed-
  out embed batch — have regression tests.
- **CPU embedding is slow, and everything around it has to tolerate that.**
  bge-m3 on a busy Pi 5 needed 882 s for one 86-chunk page. Nothing is wrong
  with that, but every deadline between the uploader and the embedder was
  written for a GPU. Since 2026-09-27 the upload answer streams and the
  uploader's `--timeout` limits silence, so a slow batch no longer needs a
  raised limit (a single page of 882 s embeds inside one item, and the app's
  keep-alive lines cover it). The app itself halves a batch that misses the
  embed deadline, keeps its batches to about two seconds of work
  (`batchByteLimit`), and does not count the time a request waits behind its
  own siblings inside the server (`HostLine`). Keep `embedConcurrency` at 2 on
  a CPU; it is the knob a GPU user raises.
- **Seen on 2026-09-29: the source picker with four sources** (one empty) in
  headless Chromium against the running app, 25 checks: every source listed
  including the empty one, the "All sources" row, a subset filters the request
  and the citations, `?sources=` only when not everything is selected (ticking
  the last one back drops it), a shared link restores the selection, and a
  switch to German re-renders the row inside the menu. One bug: a shared link
  with an unknown id kept it in the label while the server dropped it — fixed,
  `knownSources()`.
- **Seen on 2026-09-29: page mode with a reasoning model** (llama.cpp,
  Qwen3.6, thinking switched on per request through a local proxy). Before the
  fix: 57 s of an empty page, then "incomplete"; with `reasoning_format: none`
  the reasoning on the page. After: text at 5.6 s, no markers. See "Reasoning
  is switched off on the OpenAI side too". Not seen: a model whose reasoning
  ignores `enable_thinking` (gpt-oss, harmony on vLLM) — that path is covered
  by stubs only.
- **The recency weighting was measured on 2026-09-29**, on a small synthetic
  corpus; see the recency section. A real export with dates spread over years
  is still the better test, and `npm run evaluate` the tool for it.
- **The WAL left behind after `pkill -INT -f "tsx src/server.ts"` is
  reproduced and explained** (2026-09-29, 102 tries): the duplicate signal from
  the process group plus the tsx launcher's relay; see the shutdown section.
- **`embedding/Dockerfile` builds** (2026-09-26, arm64): bge-m3 ends up in the
  image and the container answers `/api/embed` at once. The image takes 9.2 GB
  on disk, most of it the Ollama base.


## Search, queues and answers

- `src/app.ts` builds a testable Fastify app; `src/server.ts` does the process
  startup. Since 2026-09-26 `app.ts` is only wiring (store, worker, queues,
  plugins, `onClose` order): the routes are plugins in `src/routes/`, the SSE
  stream is `src/sse.ts`, the model connection `src/connection.ts`.
- `tests/app-http.test.mts` checks HTTP upload, metadata reuse, scoped DELETE,
  migration, source selection and incomplete streams. Test data lives exclusively
  in tmp.
- `maxTokens` counts in full towards the context budget; a window that is too
  small is refused. The byte-based token estimate remains model-dependent.
- A stream without a closing message or with `finish_reason: length` is
  incomplete, not a successful generation and not a global model outage.
- Question embeddings share a bounded cache. Cancellation only stops shared work
  once the last consumer is gone. Queues bound concurrency and give questions
  priority over waiting document embeddings. Priority alone did nothing during
  an upload: the batcher held every embed slot, so nothing waited that a
  question could overtake (measured p50 219 → 1807 ms). Document batches hold
  `documentSlots()`: every slot, but one fewer for 30 s after a question
  (`QUESTION_WINDOW_MS`). A slot kept free *always* halved an upload at the
  default of two slots; see the measurement at `documentSlots`. Questions go
  through `embedQuestion()`, which marks them before they queue. The embed
  queue and the batcher are keyed on `cfg.embed`, not on `cfg`: MCP searches
  with a copied config, and keyed on the copy its questions had a queue of
  their own.
- `minVectorScore` filters cosine before RRF; the default of 0.35 is a starting
  value, not a universal calibration. Use `npm run evaluate` with expectations of
  your own.


## Bulk upload

- The standalone script batches 50 items, 1 MiB of JSON and four concurrent
  requests by default. At most `concurrency` active batches plus one buffer;
  never hold all the content. With the fingerprint pre-check on (the source
  already holds pages, no `--force`), a batch is a *check* batch of up to 500
  items or 8 MiB of their JSON: one `/check` request asks about all of them,
  and only the changed ones go out, in upload-sized slices. A partial check
  buffer waits 300 ms for company (25 ms otherwise), and a freed slot sends
  only a full buffer at once. Measured on 2026-09-27, a rerun of 3000
  unchanged one-item files against the real app on a loaded Pi 5 (median of
  7): 565 → 8 requests, app CPU 492 → 80 ms, uploader CPU 4852 → 3301 ms,
  wall time 4.8 → 4.2 s (the load made wall time noisy; reading and hashing
  the files is most of what is left). The old 25 ms partial flush sent batches
  of about five items, each with a check of its own. A timer also sends a partial batch while the next file is slow. So the
  existing FIFO test has to keep passing.
- **The counting pass is also the check pass (`Survey`).** It parses every
  item anyway, so with the pre-check on it fingerprints each one and sends the
  `/check` batches (500 items, at most `concurrency` at once, counting waits
  for a slot) while it reads. When counting ends the uploader knows every
  verdict: a file whose items are all unchanged is *replayed* from the survey
  (`replayFile`: id, url, format per item, through the same `admit()` identity
  rules as `readOneFile`) and not read again; a file with a changed item is
  read, and its changed items go out without a second check; the upload
  batches are then upload-sized. Answers are matched by position and id —
  swapped answers count as none. A file is only trusted as surveyed while its
  stamp (size, mtime in ns, inode — `fileStamp`, taken from the open file
  before the read) is unchanged; otherwise, or when an item has no verdict,
  it takes the old path of check batch plus upload (`fileAction`). One
  unanswered check ends the survey — against an app that is down every batch
  would spend its retries — and the upload pass's own reachability rule
  decides. Memory: a small integer per item plus `{id, url, format}` stubs
  until a file turns out to need reading, never a body.
  Small regular files (≤ 1 MiB) are read with one synchronous
  open/fstat/read/close (`readSmallFile`, `O_NONBLOCK` so a FIFO cannot block
  the open), and a file holding one object is one `JSON.parse` without the
  scanner (`textItems`, which falls back to the scanner for its error text).
  A read stream per file cost 300–600 ms for 3000 files, one sync read 50–95 ms.
  Measured 2026-09-28 on a Raspberry Pi 5, paired runs against the real app with an
  instant embed stub, old script vs new, load 7–17 throughout: rerun of 3000
  unchanged one-item files 3.49 → 0.84 s median (7 pairs, paired ratio
  0.25); 3000 unchanged items in 60 array files 1.74 → 1.16 s (0.68 — arrays
  of 500 KB were never stream-bound, only the second pass goes); 50 % changed,
  one-item files 22.6 → 18.3 s (3 pairs, 0.78), arrays 16.6 → 16.9 s (1.03,
  the upload dominates); first upload of 1000 items 25.2 → 19.8 s (0.77, not
  slower). Requests on a rerun: 7–9 → 6.
- The whole API request is limited to `maxUploadBytes` and 1000 items. The API
  processes at most `uploadItemConcurrency` items (24; was 8 until 2026-09-29,
  when the extraction pool stopped being the bottleneck) per active request; the same
  `(source,id)` still shares a lock with DELETE. Match results on ID, because
  with parallel work the completion order is not the input order.
- `src/embed-batcher.ts` batches texts across item boundaries, at most 32 texts
  and 128 KiB. One cancelled consumer does not stop shared work for other items.
  One 400/413/422 input is isolated via split batches. A full batch goes at
  once; only a partial one waits 5 ms for company (`flushDelayMs`). `indexPage`
  hands all texts of a page over in one call — slicing them itself kept one
  request in flight whatever `embedConcurrency` said.
- On a CPU embedder a question still waits for the batch running at the
  server, whatever slot is free: the server computes one request at a time. So
  `batchByteLimit()` sizes document batches to about `BATCH_TARGET_MS` (2 s) at
  the measured cost per byte. Measured with bge-m3 on a Raspberry Pi 5: 819-886 ms per
  text for batches of 4, 8 and 32 alike — batch size costs a CPU nothing. On a
  GPU the limit never bites.
- The embed deadline is restarted whenever the host answers another of our
  requests (`HostLine` in `model.ts`), a bounded number of times. From the
  moment of sending, a request that queued inside a serial server timed out
  without having started, was split, and was computed again. "Start the clock
  once the earlier-sent requests are done" was tried and is wrong: requests
  sent in the same tick reach the server in either order (a reused keep-alive
  socket beats a new connection).
- Parsing embed responses was measured (32 × 1024 floats): `JSON.parse` plus
  `Float32Array.from` 3.4-5.2 ms per batch, a hand-written scanner straight into
  `Float32Array` 6.2 ms. V8's native parser wins; do not replace it. It does
  run *after* the request gave its embed slot back (`embed-parse.ts`,
  `postBytes`), and a document batch parses in the extraction pool, ahead of
  the extraction jobs waiting there: 1.3–1.4 s of the main thread per 1000
  items. Behind the extraction jobs it gained nothing (embed wait per item
  22 → 120 ms). A body that is not JSON stays a `ModelError` without a status,
  which the batcher retries, and the error classes survive the worker boundary
  (`serializeError`). A question parses on the main thread: one vector.
- `input_hash` is a separate, versioned transport fingerprint, alongside the
  existing content hash. Only the server computes the stored hash from a real
  upload. Checks are read-only and also compare URL, date and model. This keeps
  the standalone script standalone without copying a Markdown renderer into it.
- Unchanged chunks may reuse vectors within the same item/model, with the title
  and the heading context as part of the key. Force bypasses this.
- `npm run benchmark:upload -- 200` measures the real script/API/SQLite pipeline
  with a model stub and temporary data. It says nothing about real GPU speed.

## First-upload throughput

Measured on a Raspberry Pi 5 (4 cores, SD card 99 % full), 1000 items, defaults, 3
paired runs per row in alternating order, load < 1.0 before each run, medians;
"instant" is an embed stub that answers at once, "GPU-like" one of 15 ms +
0.2 ms per text with 4 in parallel; measured on 2026-09-29. "Before" is the
build without the extraction-pool changes of that day, "older" one week
earlier.

| run | older | before | after | after / before |
| --- | --- | --- | --- | --- |
| Confluence, instant | 14.66 s | 8.60 s | 6.56 s | 0.76 |
| Jira, instant | 13.26 s | 11.38 s | 7.65 s | 0.67 |
| Confluence, GPU-like | | 9.57 s | 8.70 s | 0.91 |
| Jira, GPU-like | | 11.34 s | 9.32 s | 0.82 |

The clean Jira runs were 6.7–7.7 s; one run in six on each side still hit
the SD card (see "No checkpoint while the writer is in a burst"). Where the
time went before: the main thread was 87 % busy (a third of it inline
extraction, a sixth the embed response parse, a fifth SQLite) while the
extraction workers idled. Now it is SQLite and the HTTP work on the main
thread, and three workers at about 55 %.

**The writer thread, measured 2026-09-30** (same setup, paired runs in
alternating order, load < 1.0 before each run, medians):

| run | main-thread writes | writer thread | ratio |
| --- | --- | --- | --- |
| Jira, instant (3 pairs) | 7.46 s | 6.90 s | 0.92 |
| Confluence, instant (3 pairs) | 6.98 s | 6.80 s | 0.97 |
| Jira, GPU-like (2 pairs) | 9.21 s | 9.01 s | 0.98 |
| Confluence, GPU-like (2 pairs) | 10.73 s | 8.70 s | 0.81 |

Every pair built identical indexes (pages, chunks, vectors, FTS term
instances, `vector_changes`, `meta`). The gain is smaller than the main
thread's SQLite share suggested, because SQLite was not what limited the
wall time: with the writes gone the main thread is ~70 % busy (undici's
embed requests, streams, JSON), the writer ~60 %, the extraction workers
well below that, and neither `uploadItemConcurrency` 24 → 96 nor
`embedConcurrency` 2 → 4 moved the wall time. What it does buy is a main
thread that no longer sits in the kernel: with main-thread writes it was in `D`
state for 0.75 s or more in 4 of 15 Jira runs (`folio_wait_bit_common`,
`wait_transaction_locked`, `inode_wait_for_writeback` — ext4 writeback and
journal commits on the SD card, still there with 90 GB free; strace showed
no fsync of ours during the burst). The writer thread gets the same stalls
(4 of 28 runs), but there requests, status polls and questions do not wait
for them. Uploads still do: items wait for their commit.

## Answer context

- Both modes get provenance and `sourceUpdated` in every passage. Never present
  the upload date as the modification date; missing stays unknown.
- Recency remains a reweighting of retrieval candidates. Model instructions
  distinguish relevance, subject-matter scope, effective date and edit date; with
  unclear conflicts, cite both sides rather than silently blending them.
- Only identical text within the same page and section is deduplicated, before
  top-K *and* during context selection. Preserve internal whitespace
  (code/tables).
- The same passage formatter is used for the prompt and for the budget
  calculation. Source labels, dates, JSON escaping and message texts all count
  towards it.
- Answers get a human tone from general context instructions, not fixed titles
  or examples tied to a specific subject. The model picks natural phrasings
  itself, to suit the question and the content. The opening makes the subject
  clear; the text stays focused and businesslike, without a minimum word count.
  `tests/answer.test.mts` tests input and selection; the style and content of real
  model answers additionally call for an evaluation of their own.

## Content fidelity

- `pre` never goes through `squash`: indentation and significant spaces are
  content. Code fragments get separate fences; together they contain exactly the
  same code, without overlap or trimming. Test this all the way into the stored
  chunks.
- Tables keep a bounded grid for rowspan *and* colspan. Rowspan=0 ends at the row
  group; copied cell text counts towards the output limit.

- Retrieval fuses the rank numbers of unique passages. When there are too few
  unique hits, the candidate budget doubles up to at most eight times the
  starting value (ceiling 4096, or the explicitly higher starting value). This
  remains a bounded top-up, not a full scan on modification date. Both lists
  are fetched once, at the ceiling; each round (`rankCandidates`) takes a
  prefix — the old loop redid the whole vector scan per round. Fusion works on
  text-free `PassageRef`s (a digest stands in for the text); full rows are
  fetched for the top-K only and checked against those digests, because a
  rowid can be reused between the two reads.

- `scripts/upload.js` streams both read passes, within a single JSON array as
  well; only a regular file of at most 1 MiB is read whole, in one call. The exact total is preserved. Keep JSON framing (strings/escapes/nesting)
  and JSON validation separate; the second happens per item with JSON.parse.
  Respect backpressure and close streams on errors or on stopping early. Regular
  files with syntax errors are rejected in full during the counting phase; never
  open FIFOs up front. An individual item has a limit of 64 MiB of input.

## Hardening rules

Each rule below came from a found bug and has a regression test that fails
without it. The extraction and chunking changes raised `EXTRACTOR_VERSION`.

**Extraction**
- An embed job lost to a crashed extraction worker is rejected with a
  `LocalModelError`, never re-queued: its buffer was transferred, and a second
  `postMessage` threw `DataCloneError` inside the `'exit'` handler and ended
  the process without closing the store. The batcher retries it, and
  `countsAsOutage` never counts it — the model server did answer. A cancelled
  task carries a shared flag that the worker checks before it starts.
- parse5 reopens every active formatting element in each new block, and
  unique attributes defeat its limit of three equal entries: 900 `<b id=N>`
  followed by 600 `<p>`s built half a million elements (2.9 s, 1.1 GB) without
  nearing `TRIGGER_DEPTH`. `html-depth.ts` models that list; past
  `reconstructionBudget()` it drops later formatting start tags and their end
  tags. The text stays; the element (its link, its `<code>`) is lost.
- `cellSpans()` parses spans the way a browser does; only a rowspan above
  65534 and more than 256 columns are errors. Filters run over every root
  (parse5 can build two `<body>`s), and a root that matches NOISE or chrome is
  filtered inside, not walked raw. An href target is percent-encoded for
  whitespace and `<>()|`.

**Chunking and markdown**
- `splitOversized` repeats a table header only while it is at most a quarter
  of `targetChars`, and a table row is a whole unit. A 1.4 KB header used to
  leave 40 characters of data per piece: 144 KB became 6.4 MB of chunks.
- `mergeTinyChunks` drops the overlap a tiny last chunk carried before
  appending it, or that sentence is in the merged chunk twice.
- The markdown renderer starts a table directly under a paragraph line (GFM),
  supports `~~~` fences (a fence closes only with the same character and at
  least its length), and allows one level of balanced parentheses in a link
  URL. `linkTarget` is a scanner, which also ended a quadratic case on
  `[](http://a` repeated (4.2 s → 16 ms at 20,000).
- The upload path finds inline tags in the raw source, so an escaped
  `&lt;br&gt;` stays text. `parseIsoDate` truncates the fraction and rejects
  years below 1000, and `scripts/upload.js` does the same — the parity test
  holds both. The stored item url is trimmed, and `/check` compares against the
  trimmed url as well.

**Store and search**
- `vectorSearch` scores in the cache's own arena (`scoringArena()`); through
  the scratch arena every cached block was copied first (2.6 → 1.5 ms at
  2000×5×1024). An `alloc` that fails while dead slots exist marks the arena
  starved: the next scan start compacts regardless of the 25 % rule, and the
  page is not cached as a plain array meanwhile. NaN scores are skipped.
- `run()` always reads BigInts and rows never do; wrap `changes` and
  `lastInsertRowid` in `Number()`. `afterCommit` errors are logged, never
  thrown: the work is committed. Schema repairs and migrations bump the
  revision; the FTS repair uses `'delete-all'` on a contentless table.
- `getChunks` reads source titles once per call; never call `sourceTitle` per
  row. `loadVectors` reads `vectorRevision` before `data_version`.
- `keywordSearch` takes the pruned query once it has `enough` rows (the first
  round's `candidates`). Widening stops when `widenedBest()` falls below
  `minScore`: `1/(K+1) + 1/(K+u+1)` over the lists that can still grow, not
  `2/(K+limit+1)`, because a rank-1 passage in one list can still gain a rank
  in the other.
- A closed `SearchWorker` rejects everything pending and refuses new
  requests. `fallBackInline` releases the checkpoint worker without waiting;
  `close()` waits for it.

**Ingest and upload routes**
- The embedding dimension is checked against the pin right after the first
  embed call; on a mismatch nothing more is embedded. Without a pin, only the
  reused vectors are embedded again.
- The upload routes decide an unknown source (404) and a full queue (429) in
  `onRequest`, before the body is buffered. The counted bytes stay held until
  the socket has closed *and* the upload job has settled. Retry-After uses the
  current queue length (`WorkQueue.queued`), not its capacity.
- `/check` skips the model lookup when `embed.model` is set and answers 502 on
  a `ModelError`. A timed-out embed batch sets a lower bound on the next
  time-per-byte estimate. New, forced and re-chunked items use the combined
  extraction call.

**Models**
- Classify a model error on `ModelError.detail` (the server's own words),
  never on `message`: the message carries the host, and a host called
  `system-model.example` made every 400 look like a system-role refusal.
- A mid-stream error event keeps its `code`/`status` (400–599, default 500); a
  429 there is not an outage. An unparseable stream line, or a 200 JSON answer
  to a streaming request, is a `ModelOutputError`.
- Detection falls through to `/v1/models` only when `/api/version` *answered*
  (a 4xx, or no version field); a timeout, a refused connection or a 5xx
  throws and caches nothing. A configured protocol is never detected.
- Ollama's `message.thinking` counts as reasoning; without capabilities in
  `/api/tags`, `/api/show` is asked once per endpoint. After the first token
  the idle clock runs from the last data line. `get()` cancels the body of an
  error response, and its timeout sets `timedOut`.
- `noteFailure` takes the kind of call: an embed failure probes the embed host
  and ignores recent chat progress.

**Answers and the server**
- A failed `listen()` goes through `shutdown.fail()`: machine port, then app,
  then exit 1. A bare `throw` left the store open and `index.db-wal` behind.
- The context budget measures the system prompt, the question and each
  passage's metadata block with `tokenCost`, not only the chunk text: the page
  skill costs about 7,150 tokens where its bytes said 5,179.
- After the SSE write timeout, check `reply.raw.destroyed`: `close` fires a
  tick after `destroy()`, so the abort signal is still live in the catch.
- "Nothing found" falls back to `answerLanguage` when there is no `?lang=`,
  then to English. `/api/health` is public behind the login, so it returns
  fixed reasons only.
- Tokens are read with `readToken()` (trimmed, blank means off), including the
  startup banner.

**Security**
- Logout trusts `Sec-Fetch-Site` when present (the page sends no referrer),
  otherwise an exact `Origin`; `Origin: null` alone is never accepted. An
  empty urlencoded logout body is accepted.
- `KEYCLOAK_ENABLED` must be set whenever another Keycloak setting is:
  fail closed. A signed `sid` must also exist in the SQLite session database
  beside the index. Logout removes it durably without touching the search cache.
- `safeReturnTo` resolves dot segments before it checks. Login cookies use
  path `/auth`, at most 5 at once. Discovery failure is 502 with
  `Retry-After: 5`.
- MCP queries go through `readQuestion()`; `sources` is capped at 1000 ids of
  at most 1024 characters. The MCP route sets the security headers on
  `reply.raw` itself.

**Frontend**
- A source change under an answer waits for the selection to settle: the URL,
  `state.sources` and the mode links follow every tick, but asking again or
  stopping waits 600 ms after the last tick (`sourceChangeSettler`), or runs at
  once when the menu closes.
- A stopped answer is not a finished one: no copy button, no source list, a
  visible notice with "Search again". Copy copies `state.raw` with citations
  renumbered (`renumberCitations`, code skipped). Pages are listed when the
  answer cites none. `teardownStream()` is the only way a stream is closed
  between questions. An unmatched `#source-N` renders as text, and an empty
  url gets no `href`.
- Chrome tests that check English text load with `?lang=en`; otherwise the
  machine's browser language wins.

**Scripts and deployment**
- `start.sh` runs under macOS's bash 3.2: an empty array is
  `${a[@]+"${a[@]}"}`. `compose.yaml` passes the `SITEMIND_*_MODEL` variables
  only when set, because an empty value means "discover the model".
  `setup.js` writes `.env` with mode 0600.
- `upload.js --title` registers an unknown source. Registration and the first
  `GET /api/upload` retry 429, 5xx and refused connections, and parse only JSON
  bodies.

## Open work

- Tests for the remaining coverage gaps: the main flow of
  `scripts/upload-folder.js`, the error branches of `src/routes/ask.ts` and
  `src/checkpointer.ts`. `public/app.js`, `sanitize.js` and `dom-patch.js`
  run only in the Chrome tests and are not measured by Node's coverage.
- `scripts/jira.js` has not run against a real Jira Data Center, and the
  Keycloak login has not run against a production Keycloak; both are covered
  by stubs and the local realm only.
- Measure coverage with:
  `node --import tsx --test --experimental-test-coverage --test-coverage-include='src/**' --test-coverage-include='public/**' --test-coverage-include='scripts/**' tests/*.test.mts`
