# How SiteMind works {#top}

SiteMind answers questions about documents that have been uploaded into it,
and shows where every part of the answer comes from. It keeps its own search
index and uses language models chosen by whoever runs it — a local Ollama or
an OpenAI-compatible model server. This page explains how to use it and how it
works; the companion page "Keycloak and per-source access" explains logging in.

## What SiteMind is {#what-it-is}

SiteMind is a question-answering site on top of a document collection. You ask
a question in plain language; SiteMind searches the uploaded documents for the
passages that fit best, hands those passages to a language model, and shows the
answer together with numbered citations that link to the pages it used.

SiteMind does not fetch anything by itself. It does not browse the web and it
does not crawl a site or log in to Jira or Confluence. Content arrives through
an upload: a script exports documents from wherever they live and sends them to
SiteMind. The only documents SiteMind indexes on its own are these help pages,
which ship with the application.

## What SiteMind knows, and what it does not {#limits}

- **It only knows what was uploaded.** If a page was never uploaded, SiteMind
  cannot answer from it, however well known the topic is. "I cannot find
  anything about this" means the uploaded documents do not cover it.
- **It is as current as the last upload.** A change in Jira or Confluence
  reaches SiteMind when the export runs again. A page deleted in the source
  system stays in SiteMind until it is deleted there explicitly.
- **The answer is written by a language model.** It is instructed to use only
  the passages it was given and to cite them, but it can still be wrong. The
  citations are there so you can check: open the cited page when it matters.
- **Only a handful of passages reach the model.** By default the eight best
  passages are used. A question that needs a whole document summarised, or a
  count over hundreds of pages, is beyond what one answer can see.
- **Dates come from the source.** "Last edited" is the modification date the
  export supplied, not the upload date. A page without a date is not treated as
  old.

## Asking a question {#asking}

Type your question in the search field and press Enter. A question may be up to
1000 characters long. Full sentences work well, and so do short topic queries
of two or three words, or an issue key such as "PROJ-123": the search matches
exact words as well as meaning.

While the answer is being written it appears on the screen piece by piece. The
list of pages that were used appears underneath once the answer is complete.

If nothing relevant is found, SiteMind says so instead of guessing. Try other
words, a synonym, or check whether the right sources are selected in the source
picker.

## Page mode and the plain answer with sources {#page-mode}

There are two ways to show an answer.

- **Page mode** is the default. The model builds a small, laid-out page for your
  question: a title, a short direct answer, then the details in sections, lists
  or tables, with citation numbers after the sentences they support.
- **The plain answer with sources** (refs mode) is a compact answer in Markdown
  with numbered citations. Use the link "Prefer the plain answer with sources?"
  under a page, or add `refs=true` to the address. That view has a "Copy answer"
  button, and "Show as page" goes back to page mode.

Both modes use the same search and the same passages; only the presentation
differs.

## Citations and the "Pages used" list {#citations}

Every claim in an answer carries a number in square brackets, such as [1] or
[2][3]. A number refers to a passage that was given to the model. Clicking it
jumps to the "Pages used" list below the answer.

That list groups the passages per page: when three passages come from the same
page, the page appears once with three numbers. Each row links to the page
itself, and where the page has headings with anchors the link opens at the
section the passage came from. When more than one source is configured, each
row also names the source it belongs to, because two sources can both have a
page called "Getting started".

A citation from this help is labelled **SiteMind help** and links to the help
page inside SiteMind itself.

## Sources and the source picker {#sources}

A source is a named collection of documents, for example "Employee handbook",
"HR policies" or a Jira project. The administrator declares the sources in the
configuration; each upload goes to one of them.

When you can see more than one source, a source picker appears next to the
search field. "All sources" searches everything you may see. Untick sources to
narrow the search; the selection becomes part of the address as `sources=…`.
When everything is ticked, that parameter disappears again, so a shared link
for "all sources" also includes sources that are added later.

The picker is hidden when there is only one source: a choice of one is no
choice. This help is not in the picker either; it is always searched alongside
whatever you selected.

## Languages {#languages}

The interface is available in English, Dutch, German, French and Spanish. Pick
a language with the flag button at the top right; the choice is remembered in
your browser. Without a choice SiteMind follows your browser's language.

The interface language also decides the language of the answer, even when the
question or the documents are in another language: you are reading a French
page, so the answer is French. The language is part of the address as
`lang=…`, so a shared link answers in the language it was asked in. A request
to the API without `lang=` gets an answer in the language of the question,
unless the administrator set a fixed `answerLanguage` in the configuration.

## Sharing a question {#sharing}

The address in your browser holds the question (`q=`), the mode, the language
and, when you narrowed it, the source selection. Copy it to share the question.
Opening the link asks the question again, so the answer is written anew: it can
be worded differently, and it reflects the documents as they are at that
moment. Someone who opens the link sees only the sources they are allowed to
see.

## Logging in and what you can see {#login}

An installation can be set up with a login (Keycloak). Then a "Log in" button
appears at the top right, and sources can be limited to people who hold a
certain role — for example HR policies only for the HR team.

- Without logging in you see the sources that are open to everyone. If logging
  in would show you more, SiteMind says "Log in to see more sources." — it does
  not say which or how many.
- After logging in you see the open sources plus every source that carries one
  of your roles.
- A source you may not see behaves as if it does not exist: it is not in the
  picker, not in the search, not in the answer or its citations, and not in the
  statistics.
- "Log out" ends the session in SiteMind and at the login server.

The details, including how roles are assigned in Keycloak, are on the help page
"Keycloak and per-source access".

## The status bar and the statistics page {#statistics}

At the top right a small label shows how much is searchable, for example
"120 pages · 640 chunks". A chunk is a passage of a page, cut at its headings;
search works on chunks. "keyword search only" means no embedding model is
configured, so search matches words but not meaning.

When the model server cannot be reached, a banner says so with a "Reconnect"
button. Search may still work then; answers need the model.

The statistics button (three bars) opens a page per source: pages, chunks,
chunks per page, the newest content date, when it was last uploaded, how many
pages have no date, the embedding model and the search mode. You can also open
it directly by adding `#stats` to the address. All numbers count only the
sources you may see; this help is not counted.

## How search works {#search}

Every question goes through the same steps:

1. The question is turned into a vector by the embedding model, so it can be
   compared on meaning.
2. Two searches run side by side: a keyword search (BM25, in SQLite FTS5) and a
   vector search over the passages.
3. The two ranked lists are merged with reciprocal rank fusion, so a passage
   that both searches like comes out on top.
4. A small weight for recency lifts recently edited pages a little; pages
   without a date are neutral.
5. The best passages (eight by default) go to the language model, which writes
   the answer and cites them.

The source selection and your access rights are applied inside the search
itself, not afterwards, so a narrow selection still gets its full number of
passages. With `"embed": null` in the configuration only the keyword search
runs.

## How content gets into SiteMind {#uploading}

Content is pushed, not fetched. A script of your own exports documents from the
system they live in — Jira, Confluence, a static site, a folder of notes — and
writes them as JSON files. The upload script that ships with SiteMind sends
those files to the app:

```bash
node scripts/upload.js --source handbook ./export
```

- The source id must be declared in `sources[]` of the configuration.
- Uploading needs the write token `SITEMIND_ACCESS_TOKEN`; without it the
  upload routes do not exist at all. The script reads it from `--token`, the
  environment or `.env`.
- Running the same upload again is cheap: unchanged documents are recognised by
  a content hash and skipped, changed ones are processed again, and an
  interrupted run continues where it stopped.
- A document missing from an upload is **not** deleted. Delete one explicitly
  with `DELETE /api/upload/<source>/<id>`. Removing a whole source from the
  configuration removes its content at the next start.

The documentation in `docs/README.md` has examples for Jira, Confluence, HTML
pages and plain text.

## The item format {#item-format}

Every uploaded document is one JSON item:

```json
{
  "id": "leave-policy",
  "url": "https://intranet.example/hr/leave",
  "title": "Leave policy",
  "lastUpdated": "2026-09-10T12:00:00Z",
  "format": "markdown",
  "body": "## Requesting leave\n\nSubmit a request at least two weeks ahead."
}
```

- `id` is required and identifies the document within its source; uploading
  the same id again replaces it.
- `url` is required and must be absolute. It is the link in the citation list.
- `body` is required: the content.
- `format` is `text`, `markdown` or `html`. Markdown headings (`## …`) become
  real sections, which gives better passages and citations that open at the
  right heading. Without `format`, SiteMind guesses and reports its guess.
- `title` and `lastUpdated` (ISO 8601; no time zone means UTC) are optional.

## MCP: SiteMind for AI clients {#mcp}

AI assistants and agents can use SiteMind's search through the Model Context
Protocol at `POST /mcp`. There are three tools: `sitemind_search_passages`
(find passages for a question), `sitemind_get_page` (read a whole page) and
`sitemind_list_sources` (list the sources). They return passages with their
page, source, link and date — evidence, not a finished answer; the AI client
writes the answer itself.

`/mcp` exists when the administrator sets `SITEMIND_MCP_TOKEN` (a read-only
token, different from the upload token) or when login with Keycloak is
configured; then a user's access token works too and its roles decide which
sources the client sees. A typical client configuration:

```json
{
  "mcpServers": {
    "sitemind": {
      "type": "http",
      "url": "https://sitemind.example/mcp",
      "headers": { "Authorization": "Bearer <token>" }
    }
  }
}
```

The full reference is `docs/MCP.md`.

## The HTTP API {#api}

The website itself uses a small HTTP API that scripts can use as well:

- `GET /api/search?q=…` returns the ranked passages with their citations.
- `GET /api/ask?q=…` streams the answer as server-sent events.
- `GET /api/config`, `/api/status` and `/api/stats` describe the installation.

Both question routes accept `sources=` and `lang=`. With Keycloak login, send
`Authorization: Bearer <access token>` to search as a user; without a token a
request sees what an anonymous visitor sees.

## This help {#this-help}

These help pages are a built-in source called "SiteMind help". The application
indexes them itself at startup from the files it ships with, so they are
searchable on every installation. They are always included in a search,
whatever sources are selected, they are visible to everyone, and they do not
appear in the source picker or the statistics. A citation from them is
labelled "SiteMind help" and opens the help page inside SiteMind.

An administrator can switch them off with `"help": false` at the top level of
the configuration; their pages are then removed at the next start.

## When something goes wrong {#troubleshooting}

- **"There is nothing in the index yet."** No documents have been uploaded to
  the sources you can see. Content has to be uploaded first; see "How content
  gets into SiteMind".
- **"No connection to the model server"** with a "Reconnect" button: the
  language model is not reachable. Press "Reconnect" once it is back, or tell
  whoever runs SiteMind.
- **"The server is busy. Please try again shortly."** Too many questions at
  once; ask again in a moment.
- **"The answer is incomplete."** The answer stopped early — the connection
  dropped or the model reached its length limit. Ask again, or ask a narrower
  question.
- **"The context window is too small."** The model's context setting is too
  small for the passages and the answer; an administrator raises `chat.numCtx`
  or lowers `chat.maxTokens`.
- **"Your session has expired or is invalid."** Log in again.
- **Nothing found, while you know the page exists.** Check the source picker,
  try the words the page itself uses, and check that the page was uploaded —
  the statistics page shows when each source was last uploaded.
