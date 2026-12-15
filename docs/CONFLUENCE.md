# Confluence

Use `format: "html"` and pass the rendered HTML through unchanged.

See [README.md](README.md) for the item format and how uploading works.

## Do not convert it to markdown first

Confluence already gives you HTML with headings, tables and lists in it. Routing
that through plain text and rebuilding it as markdown is a lossy detour that
costs you:

- **tables**, which survive HTML cleanly and markdown poorly;
- **nested lists**, panels and code macros;
- **the `id` attributes Confluence puts on its own headings** — those are free
  deep links, and in markdown you would have to put every one back by hand as
  `{#…}`.

Markdown is the right choice when you are *assembling* a body from separate
fields, as with [Jira](JIRA.md). Confluence hands you a finished document.

## Which field

| deployment | endpoint | field |
| --- | --- | --- |
| Data Center / Server | `/rest/api/content/{id}?expand=body.view,version,space` | `body.view.value` |
| Cloud | `/wiki/api/v2/pages/{id}?body-format=export_view` | `body.export_view.value` |

Use the **rendered** body, not `body.storage`. Storage format is Confluence's
own XHTML dialect with `<ac:structured-macro>` elements in it; the rendered body
is what a reader actually sees, with macros already expanded.

## The four fields

**`id`** — the Confluence page id. This is the one that matters here: a page
title is part of its URL, so renaming a page changes the URL. Matching on the id
means the rename updates the existing page. Matching on the URL would leave the
old copy sitting next to the new one, both citable, with nothing in the answer
to tell them apart.

**`url`** — the page's web link (`/spaces/DOCS/pages/{id}/{slug}`, or `_links.webui`
prefixed with the base URL).

**`title`** — the page title. It is prefixed to every chunk before embedding, so
a section deep inside a long page still carries the subject with it.

**`lastUpdated`** — `version.when`. Lets an unchanged page be skipped on the next
run, which is what makes a nightly export affordable.

## Example

```json
{
  "id": "884736",
  "url": "https://wiki.example.com/spaces/DOCS/pages/884736/Getting+started",
  "title": "Getting started",
  "lastUpdated": "2026-09-01T08:14:00Z",
  "format": "html",
  "body": "<h2 id=\"Gettingstarted-Requirements\">Requirements</h2><p>You need version 3.0 or newer.</p><h2 id=\"Gettingstarted-Installation\">Installation</h2><p>Run the installer and follow the prompts.</p><table><tr><th>Setting</th><th>Default</th></tr><tr><td>port</td><td>4173</td></tr></table>"
}
```

Confluence's heading ids look like `PageTitle-HeadingText`. They are carried
straight through, so a citation for the second chunk links to
`…/Getting+started#Gettingstarted-Installation` rather than to the top of the
page.

## Before you upload thousands

Confluence pages carry a lot of layout markup — macro wrappers, expand panels,
column divs. The app strips site furniture (`nav`, `footer`, `.sidebar`, `.toc`,
breadcrumbs) but was tuned against documentation sites, not against Confluence.

Upload five representative pages first and check the citations. If chunks come
back full of macro labels rather than prose, strip those elements in your
exporter before sending.
