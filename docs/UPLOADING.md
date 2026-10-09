# Uploading large exports

How the upload script behaves on big imports, and how items are identified,
updated and deleted. For the item format itself (`id`, `url`, `title`, `body`,
`format`, `lastUpdated`) and examples per source system, see
[README.md](README.md) in this folder.

The upload script needs the app's address and the upload token, from the
command line (`--url`, `--token`) or from the environment or a `.env` file
(`SITEMIND_URL`, `SITEMIND_ACCESS_TOKEN`). `node scripts/upload.js --help`
lists every flag.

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
  ([`server.embedConcurrency`](CONFIGURATION.md#server)) is the ceiling. More concurrent requests than slots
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
