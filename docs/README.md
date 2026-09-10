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
| `id` | yes | The item's identity **within this source**. A page found again by its id keeps its history when its URL changes; without one, a renamed page would arrive as a second copy while the old one stayed. |
| `url` | yes | Where a reader is sent when they click the citation. Must be absolute, and may use any scheme (`https://`, `obsidian://`) except ones a browser would execute. |
| `body` | yes | The content. |
| `title` | no, but do set it | Shown on every citation, **and prefixed to every chunk before embedding**. It is not a label; it steers retrieval. |
| `lastUpdated` | no, but do set it | ISO-8601. Feeds the recency weighting in search, and lets an unchanged item be skipped on the next upload. |
| `format` | no | `markdown`, `html` or `text`. Left out, it is guessed from the body and the guess is reported back. Set it when you know. |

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

Everything above assumes the app can reach a model that turns text into vectors.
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

One item per request, so the app's `server.maxUploadBytes` is also the largest
single item it will take. The default is 8 MB; Fastify's own default of 1 MB was
too small for a long Confluence page. Raise it in `sitemind.config.json`:

```json
{
  "server": { "port": 4173, "host": "127.0.0.1", "maxUploadBytes": 16777216 }
}
```

An item over the limit comes back as a failure naming the cause, not a bare
`Payload Too Large`.

## Re-running is safe

Upload the same folder again and nothing is reprocessed unless it changed. The
app stores a hash of each item; identical content is skipped, changed content
replaces the old version, and an interrupted upload picks up where it stopped.
There is no `--resume` flag because none is needed.

Use `--force` to reprocess everything anyway — after switching embedding models,
for example.
