# Plain text

`format: "text"` is the default, and it is the right choice for one case only:
content short enough to be a single chunk, with no sections to speak of.

See [README.md](README.md) for the item format and how uploading works.

## What happens to it

Blank lines separate paragraphs. Single newlines become line breaks. That is
all — there is no heading syntax in plain text, so every chunk of the item ends
up with an empty heading.

This matters more than it sounds. That blank-line rule is the only structure
plain text has, and it is doing real work:

```
Key: PROJ-500

Summary: Plugins fail to load
```

Written on one line each without the blank line between them, those two would
be glued into `PROJ-500Summary:` when the text is extracted, and the token
`PROJ-500` would no longer exist for keyword search. Always separate blocks with
a blank line.

## What you give up

- **Chunk boundaries fall on character count**, not on sections. A long record
  is cut at 1400 characters, usually mid-sentence.
- **Every citation shows no subheading** — the reader sees which record, never
  which part of it.
- **No section anchors.** A citation links to whatever `url` you gave, and
  nothing finer.
- **Each chunk is embedded with only the title in front of it**, so two
  different parts of the same record look nearly identical to the vector.

If that describes your content — a note, a short record, a glossary entry —
plain text is fine and simpler. If your records have sections, use
[markdown](JIRA.md) instead. It costs you two `#` characters per heading.

## Do not fake headings

A line reading `Description:` looks exactly like a sentence to the extractor. So
does `## Description` in a plain-text body: markdown is not parsed unless you
say `format: "markdown"`, so the `##` ends up as literal text in a paragraph.

Same content, three ways of writing it:

| body | chunks | heading |
| --- | --- | --- |
| `Description:` as a label | 1 | *(empty)* |
| `## Description`, sent as `text` | 1 | *(empty)* |
| `## Description`, sent as `markdown` | 2 | `Description` |

## Example

A short record where plain text is the right call:

```json
{
  "id": "gloss-88",
  "url": "https://wiki.example.com/glossary#manifest",
  "title": "Manifest",
  "lastUpdated": "2026-07-14T09:00:00Z",
  "format": "text",
  "body": "A manifest describes what an extension provides and which version of the host it needs.\n\nSince 3.0 the format is JSON. The 2.x XML format is no longer read."
}
```

One chunk, embedded as:

```
Manifest

A manifest describes what an extension provides and which version of the
host it needs. …
```

That is the whole record, so there is nothing to lose by not splitting it.

## Leaving `format` out

If you omit `format` the app guesses. It looks for real HTML tag names, then for
markdown markers at the start of a line (`##`, `-`, `1.`, a code fence, a table
row, a quote). Anything else stays text.

The guess errs towards `text` on purpose: reading text as HTML strips tags and
leaves a readable sentence behind, so the loss is invisible, while the reverse
puts a visible `<p>` in the answer. Which is why `Replace <yourname> with your
own name.` is treated as text, not HTML.

The uploader reports what was guessed:

```
3 item(s) had no "format"; the app guessed: 1 markdown, 1 html, 1 text.
Set it explicitly if that is wrong.
```

Set it explicitly when you know. Guessing exists for callers who do not.
