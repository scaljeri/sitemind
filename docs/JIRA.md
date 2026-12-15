# Jira

Use `format: "markdown"`. You are assembling the body from separate API fields
anyway, and markdown means no tags to escape inside a JSON string.

See [README.md](README.md) for the item format and how uploading works.

For Jira Data Center/Server there is a ready-made importer,
`node scripts/jira.js --project PROJ` (see the main README). It builds
`html` items from Jira's own rendering instead of markdown — Jira's wiki markup
is already rendered there — but follows the same decisions as below. The rest
of this page is for writing an export of your own, for instance for Jira Cloud.

## Template

```
{KEY} · {issuetype} · {status} · {resolution} · {labels}

## Description

{description}

## Acceptance criteria

{acceptance criteria field, if you have one}

## Comment — {author}, {date} {#comment-{commentId}}

{comment body}
```

Repeat the last block for every comment.

## The five decisions that matter

**Title: `KEY — summary`.** Not the summary alone. The title is prefixed to
every chunk before embedding and weighs 1.5× in keyword search, so putting the
issue key there makes `PROJ-500` findable in both halves of the search rather
than only where it happens to appear in the text.

**A heading above every part.** Description, acceptance criteria, and each
individual comment. Without them the whole issue becomes one chunk: a single
vector averaging the description, the resolution and four comments, which is
close to none of them. With them, each part is its own chunk carrying its own
label.

**`{#comment-12345}` on comment headings.** Markdown has no way to set an id,
and the id is what turns a citation from "somewhere in PROJ-500" into a link
that lands on that comment. Use Jira's own comment id; its anchors have exactly
this shape.

**`id` is the Jira issue id, `url` is the browse link.** Use `fields.id`
(numeric) or the key — either works, as long as it is stable. It is what lets a
re-upload update the issue instead of duplicating it.

**`lastUpdated` is `fields.updated`.** It feeds recency weighting, and it lets
the app skip issues that have not changed since the last run. Without it every
nightly run re-embeds everything.

## Leave out

- **Change history** — "changed Status from Open to In Progress" answers no
  question and dilutes the vectors around it.
- **Watchers, vote counts, workflow ids.**
- **One field per line as separate paragraphs.** Each becomes its own tiny
  chunk. Compact the metadata into the single line at the top instead.

Keep in: type, status, resolution, labels, fix version, and the full text of
every comment. Comments are usually where the answer is.

## Example

```json
{
  "id": "10500",
  "url": "https://jira.example.com/browse/PROJ-500",
  "title": "PROJ-500 — Plugins fail to load after upgrade to 3.0",
  "lastUpdated": "2026-08-05T14:22:00Z",
  "format": "markdown",
  "body": "PROJ-500 · Bug · Closed · Won't Fix · labels: plugins, upgrade\n\n## Description\n\nAfter upgrading to 3.0 plugins are no longer loaded. The plugin directory is found, but manifests are ignored.\n\n## Acceptance criteria\n\n- A clear error message when a manifest is from 2.x\n- That message links to the migration guide\n\n## Comment — Peters, 3 Aug 2026 {#comment-88412}\n\nThis is intentional. The plugin loader was replaced by the extension loader in 3.0, which reads a different manifest format.\n\n## Comment — De Vries, 5 Aug 2026 {#comment-88530}\n\nWorkaround for anyone not yet migrated: put the legacyPlugins flag back, but it goes away in 3.2."
}
```

That item becomes five chunks:

```
heading   (none)                            → …/browse/PROJ-500
heading   "Description"                     → …/browse/PROJ-500
heading   "Acceptance criteria"             → …/browse/PROJ-500
heading   "Comment — Peters, 3 Aug 2026"    → …/browse/PROJ-500#comment-88412
heading   "Comment — De Vries, 5 Aug 2026"  → …/browse/PROJ-500#comment-88530
```

The first one is the metadata line. It is long enough to survive on its own and
ends up as a citation with no subheading. That is usually fine — it is the line
that answers "what type and status is this?" — but if you would rather not see
it cited, put it under a `## Details` heading or leave it out; the key is
already in the title.

Ask *"is there a workaround?"* and the answer cites the last one, linking
straight to De Vries's comment.

## Fetching from Jira

Data Center, REST API v2, a personal access token:

```bash
curl -sS -G -H "Authorization: Bearer $TOKEN" "$JIRA/rest/api/2/search" \
  --data-urlencode 'jql=project = PROJ AND updated >= "2026/08/01" ORDER BY updated ASC' \
  --data-urlencode 'fields=summary,description,issuetype,status,resolution,labels,fixVersions,updated,comment' \
  --data-urlencode 'maxResults=100'
```

Two things that bite:

- The server silently caps `maxResults`. Compare `issues.length` against what
  you asked for, or your pager will skip pages.
- JQL date filters use the **server's** timezone, not yours. Overlap by an hour
  when doing incremental exports.
