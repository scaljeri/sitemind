# HTML

Use `format: "html"` for anything that already is HTML: a scraped page, a
rendered wiki page, an export from a CMS.

See [README.md](README.md) for the item format and how uploading works.

## Send a fragment, not a page

Your `body` is placed inside a `<main>` element, so send the content itself —
no `<html>`, `<head>` or `<body>` wrapper. A `<title>` tag in your body is
ignored; the item's `title` field is what becomes the page title.

## What is removed

These are stripped wherever they appear, because on a real website they repeat
on every page and would otherwise turn every page into an identical chunk full
of menu labels:

```
nav   footer   [role="navigation"]   [role="contentinfo"]   [role="search"]
.sidebar   .toc   .breadcrumb   .breadcrumbs
```

Also removed everywhere: `script`, `style`, `noscript`, `template`, `svg`,
`iframe`, `form`, `[aria-hidden="true"]`, and elements classed as cookie banners
or advertisements.

`header` and `aside` are removed only *outside* the main content. Inside it they
are kept — on a documentation page an `<aside>` is usually a tip worth indexing.

## What headings do

Headings decide where chunks are split and what each chunk is called. That name
goes into the embedding, in front of the text:

```
Getting started › Installation

Run the installer and follow the prompts.
```

Without headings the splitter falls back to counting characters (1400 by
default) and cuts wherever that lands. A long page then becomes several chunks
that each know only the page title.

**An `id` on a heading becomes the citation's anchor.** With
`<h2 id="installation">`, a citation for that section links to
`…/getting-started#installation` instead of to the top of the page. If your
source already emits heading ids — Confluence does — keep them.

## Tables and lists

Tables are converted to a markdown-like text form, so a row stays one line
rather than collapsing into a run of words. Lists keep their item boundaries.
Both survive; you do not need to flatten them yourself.

## Short blocks are dropped

A block under 40 characters **with no heading of its own** is discarded as
furniture — a button label, a badge, a footer scrap. A short block *with* a
heading is kept, because the heading is the evidence that it is a real section:

```html
<h2>Plugins</h2><p>Not supported since 3.0.</p>
```

That is 34 characters of text and it survives, because it answers a question
someone will ask.

If a metadata line of yours keeps showing up as a citation with no heading,
either give it a heading or leave it out.

## Example

```json
{
  "id": "guide-42",
  "url": "https://docs.example.com/guide/getting-started",
  "title": "Getting started",
  "lastUpdated": "2026-09-01T08:14:00Z",
  "format": "html",
  "body": "<h2 id=\"requirements\">Requirements</h2><p>You need version 3.0 or newer. Older versions cannot read the new manifest format.</p><h2 id=\"installation\">Installation</h2><p>Run the installer and follow the prompts.</p><ul><li>Choose a port</li><li>Point it at your data directory</li></ul>"
}
```

Two chunks:

```
"Requirements"   → …/getting-started#requirements
"Installation"   → …/getting-started#installation
```

## A note on safety

Your `body` is parsed for text, never rendered in a browser, so markup here
cannot execute anything. The `url` field is different — it becomes an `href`,
so `javascript:`, `data:`, `vbscript:` and `blob:` URLs are rejected.
