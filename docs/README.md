# Uploading content

SiteMind does not fetch anything. Content is handed to it over HTTP, by a script
you write, and everything after that — extraction, chunking, embedding, storing,
answering — happens inside the app.

```bash
node scripts/upload.js --source jira ./export
```

The folder holds one or more `.json` files. Each file is a single item or an
array of items.

## The item

```json
{
  "id": "10500",
  "url": "https://jira.example.com/browse/PROJ-500",
  "title": "PROJ-500 — Plugins fail to load after upgrade",
  "lastUpdated": "2026-08-05T14:22:00Z",
  "format": "markdown",
  "body": "## Description\n\nAfter upgrading to 3.0 …"
}
```

| field | required | what it is |
| --- | --- | --- |
| `id` | yes | The item's identity **within this source**, as a string (`"10500"`, not `10500`). A page found again by its id keeps its history when its URL changes; without one, a renamed page would arrive as a second copy while the old one stayed. |
| `url` | yes | Where a reader is sent when they click the citation. Must be absolute, and may use any scheme (`https://`, `obsidian://`) except ones a browser would execute. |
| `body` | yes | The content. |
| `title` | no, but do set it | Shown on every citation, **and prefixed to every chunk before embedding**. It is not a label; it steers retrieval. |
| `lastUpdated` | no, but do set it | ISO-8601: a date (`2026-08-05`) or a date and time (`2026-08-05T14:22:00Z`, `2026-08-05T14:22:00.000+0200`). Without a zone the time is UTC. Anything else — `"Aug 5"`, a bare number as a string — is refused, and so is a date more than a day in the future. A number is milliseconds since the epoch. Feeds recency weighting. A date-only change updates metadata without re-embedding. |
| `format` | no | `markdown`, `html` or `text`. Left out, it is guessed from the body and the guess is reported back. Set it when you know. |

Every string must be valid Unicode. A string cut in the middle of an emoji
holds a lone surrogate (`"\ud83d"` in JSON); such an item is refused with the
field named, because the index would store a replacement character and the item
would count as changed on every run. Repair it in the export, for example with
`String.prototype.toWellFormed()`.

In a `markdown` body, headings keep their level (`#` is the top level and, when
the item has no `title`, becomes the page title), `\|` is a pipe inside a table
cell, and inline HTML (`<br>`, `<b>`, `<a href>`) and entities (`&amp;`) are
read as what they mean rather than kept as literal text. Block-level tags such
as `<div>` stay text.

If a whole batch is one shape — which it usually is — pass it once on the
command line instead of repeating it in every file:

```bash
node scripts/upload.js --source jira ./export --format markdown
```

That is a **default**, not an override: an item carrying its own `format` keeps
it, so a mixed batch still works. `id` cannot be given this way — it belongs to
the item, not to the run.

Unknown fields are ignored, not rejected — your exporter may know more than the
app does.

## Which format for which source

| source | you have | send |
| --- | --- | --- |
| Jira | separate fields you assemble yourself | [`markdown`](JIRA.md) |
| Confluence | rendered HTML from the API | [`html`](HTML.md), unchanged — see [CONFLUENCE.md](CONFLUENCE.md) |
| a scraped website | HTML | [`html`](HTML.md) |
| notes, short records | a paragraph or two | [`text`](PLAINTEXT.md) |

## The embedding endpoint

With an embedding endpoint, the app turns chunks into vectors. With `"embed": null`, uploads still work and search uses FTS5 keywords only.
Running that endpoint — which model, how to download it, Ollama versus an
OpenAI-compatible server, and why changing the model later means re-uploading —
is covered in [../embedding/README.md](../embedding/README.md).

## Why structure matters more than you would expect

Two things happen to your `body` that decide how well anything is found later.

**It is split into chunks.** A chunk is what gets embedded and what gets cited.
Headings decide where the splits fall; without them the splitter falls back to
counting characters (1400 by default) and cuts wherever that lands — usually
mid-sentence, mid-comment.

**Each chunk is embedded with its context in front of it:**

```
PROJ-500 — Plugins fail to load after upgrade › Comment — De Vries, 5 Aug 2026

Workaround for anyone not yet migrated: put the legacyPlugins flag back.
```

That first line is why a comment mentioning only a flag name is still findable
under "plugins after the upgrade". No HTML ever reaches the embedding model —
tags are a way of marking structure, nothing more.

So: give every part of a record its own heading. That single habit is the
difference between one 1400-character blob and six labelled, self-contained
chunks.

## Size limits

The upload script defaults to 50 items per batch and four concurrent requests,
with a target of 1 MiB JSON per batch (`--batch-size`, `--concurrency`,
`--batch-bytes`). Both the counting and upload passes stream JSON arrays one
item at a time; large files are not retained in full. Each individual item is
limited to 64 MiB of JSON input; oversized items fail locally and later items
continue. The API accepts objects or arrays of at most 1000 items;
`server.maxUploadBytes` limits the entire request body. The default is 8 MB; Fastify's own default of 1 MB was
too small for a long Confluence page. Raise it in `sitemind.config.json`:

```json
{
  "server": { "port": 4173, "host": "127.0.0.1", "maxUploadBytes": 16777216 }
}
```

HTTP 413 splits a batch automatically. An individual item over the limit is
reported as a failure. HTTP 429 and 5xx receive bounded retries; each wait is the
longer of `Retry-After` and the backoff, up to 60 seconds. `--timeout` limits
silence from the app (default 120 seconds), not the whole request. When a client
goes away, the items the app has started are still committed; no new item of
that request starts. After a timeout or a broken connection the script asks the
fingerprint check which items were stored and counts those as `new` or
`updated`; only the rest remain failed. Rerun to resume. Results are matched by
`id`, not response order.

A client that sends `accept: application/x-ndjson` gets the outcome as a stream:
the headers at once, one line `{"type":"item", ...}` per finished item, a line
`{"type":"keepalive"}` every 15 seconds and a closing `{"type":"summary", ...}`
with the counts. A stream that ends without its summary broke off. Without that
header the answer is one JSON document with `results`, as before. A failed item
that did not pass validation carries its `index` in the request's array.

`GET /api/upload` also reports `embedConcurrency`. Without an explicit
`--concurrency` the script uses it as a ceiling: more concurrent requests than
embedding slots add no throughput, they only wait inside the deadline.
Ctrl+C, SIGTERM and SIGHUP abort in-flight requests, send nothing further and
print the summary so far, with the items in flight counted apart (exit code 130,
143 or 129).

## Progress display

Before uploading, a counting pass determines the exact number of items across
files and JSON arrays. It reads at most four files concurrently and discards
each body after counting; this adds one read pass without retaining the export.

During upload the terminal shows a fixed progress bar, followed by percentage
and `(processed out of total)`. The next line contains aligned `Skipped`,
`Failed`, `Updated` and `New` counters; speed and ETA appear below. Only completed
outcomes advance the bar, including locally rejected items. A malformed or
unreadable file counts as one failed input. Keep the export unchanged during the
run; a changed file's count is corrected when read for upload.

Malformed regular files are rejected during counting, before uploading any of
their items. A file changed after counting, or a malformed FIFO, can fail after
earlier items were processed; files are not transactions. FIFOs are never read
during counting and keep an unknown total until the stream is consumed.

Per-item details appear only with `--verbose`. Failure details are retained in
the final output. Redirected output contains periodic plain-text snapshots;
`--quiet` suppresses the progress display. Streams/FIFOs are never pre-read and
show an unknown total until their contents are known.

## Re-running is safe

Upload the same folder again and nothing is reprocessed unless it changed. The
app stores a hash of each item; identical content is skipped, changed content
replaces the old version, and an interrupted upload picks up where it stopped.
There is no `--resume` flag because none is needed. The script first compares
fingerprints on supported servers and uploads only documents that need work.
Use `--no-check` to skip this optimization. Older indexes acquire fingerprints
on their first normal re-upload; unchanged documents keep their embeddings.
Small content edits also reuse unchanged chunk vectors within the same item
and model, including the title and heading context.

Use `--force` to reprocess everything anyway — after switching embedding models,
for example.


## Fingerprint protocol

`GET /api/upload` advertises `upload.fingerprintVersion: 1`, `maxBytes` and
`maxItems`. Without that capability, send normal uploads. For an empty source,
the script skips checks because no item can match yet.

`POST /api/upload/:source/check` accepts up to 1000 entries containing `id`,
`url`, `hash` and `lastUpdated` (epoch milliseconds or null). Version 1 hashes
the UTF-8 JSON encoding of `[1, title ?? null, format ?? null, body]` with SHA-256.
An omitted format stays null in this fingerprint, even when the app detects it.
The app computes and stores this hash from the actual uploaded body; it never
accepts a client hash as proof for storing a document.

The response contains `results` with `id` and `needed`. A false value means
fingerprint, source, ID, URL, date and embedding model all match at check time.
The check is read-only and requires the same Bearer token as upload. Metadata
changes still require a normal upload. There is no snapshot across concurrent
imports or deletes; coordinate independent imports of the same source if order
matters. `--force` always sends documents and regenerates their embeddings.

Upload results include chunk reuse counts and `timings` for extraction,
embedding/waiting and storage. Request-level `timings` give queue and total
milliseconds. Parallel per-item durations overlap; they are not wall-clock totals.


## Identity and metadata

The key is `(source, id)`. A new upload with that key replaces the same item.
Different sources or IDs remain independent even if their URLs match. When only
the URL or `lastUpdated` changes, the response says `updated` and embeddings are
reused. Duplicate IDs within one request are reported as failed items; different
IDs may share a URL. The upload script checks duplicate IDs across the entire run.
Legacy records without a content hash are processed even if their date matches.

## Deleting an item

Missing from an upload does not mean deleted. Explicitly remove an item with
`DELETE /api/upload/:source/:id`, using the same Bearer token as for uploads.
The response contains `status: "deleted"` or `"not_found"`; repeat requests are
safe. URL-encode each path segment. The source declaration is not removed.

An upload with no extractable text fails and preserves the existing item.
Oversized tables also fail per item: extraction allows at most 256 columns,
10,000 rows, 100,000 expanded cells (including the Markdown separator row), and
2 million characters per table; total extracted text is limited to 8 million
characters per document. Split such items into smaller documents and retry.

Uploads and deletions for the same item are serialized. Queues are bounded;
HTTP 429 means the server is busy. See [CONFIGURATION.md](CONFIGURATION.md#server) for concurrency settings.
