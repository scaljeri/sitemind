# HTML

Use `format: "html"` for anything that already is HTML: a scraped page, a
rendered wiki page, an export from a CMS.

See [README.md](README.md) for the item format and how uploading works.

## Send a fragment, not a page

Your `body` is placed inside a `<main>` element, so send the content itself —
no `<html>`, `<head>` or `<body>` wrapper. A `<title>` tag or an `og:title`
`<meta>` in your body is ignored and not indexed; the item's `title` field is
what becomes the page title. If your body has a `<main>` of its own, that one
counts as the content and everything in it is kept.

## What is removed

These are stripped wherever they appear, because on a real website they repeat
on every page and would otherwise turn every page into an identical chunk full
of menu labels:

```
nav   footer   [role="navigation"]   [role="contentinfo"]   [role="search"]
.sidebar   .toc   .breadcrumb   .breadcrumbs
```

Also removed everywhere: `script`, `style`, `noscript`, `template`, `svg`,
`iframe`, `form`, `title`, `meta`, `link`, `base`, `[aria-hidden="true"]`, and
elements classed as cookie banners or advertisements.

`header`, `aside` and `[role="banner"]` are removed only *outside* the main
content. Inside it they are kept — on a documentation page an `<aside>` is
usually a tip worth indexing. At the top level of a body they count as outside:
a scraped page carries its site banner and related-links list exactly there. If
your export puts real content there (an intro in `<header>`, a tip in
`<aside>`), either wrap it in `<article>`/`<section>`, or set
`"chunk": { "stripTopLevelChrome": false }` in the config — then only `nav`,
`footer`, sidebars, tables of contents and breadcrumbs are removed. Changing the
setting re-chunks every page on its next push.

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

## Links

Absolute HTTP and HTTPS links in the content are preserved as
`[link text](https://example.com/destination)`, so the model can include them in
an answer. Convert relative URLs to absolute URLs in your download script,
using the original page URL as the base, before uploading. For example,
`href="/barfoo"` on `https://example.com/yolo` becomes
`href="https://example.com/barfoo"`.

Relative links are resolved against the item's `url` as a fallback, so the
download script may either do that conversion up front or leave it to the app.
Links with other schemes retain only their visible text.
Links are not followed during indexing or answering; upload destination pages
separately to make their contents searchable. Links inside code examples are
left as code.

Previously indexed items need to be uploaded again with `--force` to preserve
their links, even if their HTML has not changed.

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
