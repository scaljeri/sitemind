import { createHash } from 'node:crypto';
// Deliberately the same renderer the UI uses for model output, instead of a
// second markdown implementation that would slowly drift away from it. The
// `[2]` source chips sit behind `sourceCount` and therefore stay out here.
// `public/` falls outside the typecheck; this import is therefore `any`.
import { renderMarkdown } from '../public/markdown.js';
import { normalizeItemId } from './item-id.js';

/**
 * The format in which content enters the app, and the conversion into
 * something `extractPage` understands.
 *
 * Deliberately without any product knowledge. What fills an item — a Jira
 * export, an export, a wiki — is the business of the script that uploads; the
 * app only knows "a page that names its own URL".
 */

export interface UploadItem {
  /**
   * Absolute. This becomes `pages.url`: metadata for the
   * link in the citation list, and the basis for the `#anchor` deeplink. A
   * relative path would send the reader to SiteMind itself instead of to the
   * source, and you cannot tell that from the click.
   */
  url: string;
  /** The content. Plain text, unless `format` says otherwise. */
  body: string;
  /**
   * How `body` has to be read.
   *
   * - `text` (the default) — plain text. Blank lines separate paragraphs, no
   *   further structure. Usable for short content; a long page then becomes
   *   one chunk without headings.
   * - `markdown` — `## Heading` becomes a real heading, plus lists, tables and
   *   code. For an export from Jira or Confluence this is usually the most
   *   pleasant form: no tags to escape in JSON.
   * - `html` — for what already is HTML, such as a scraped page or Confluence
   *   DC's `renderedFields`.
   */
  format: 'text' | 'markdown' | 'html';
  /** Optional; without a title `extractPage` falls back to the first <h1>. */
  title?: string;
  /** Last change according to the source, in ms since the epoch. */
  lastUpdated: number | null;
  /** `true` if `format` was not sent along and has therefore been guessed. */
  detectedFormat: boolean;
  /**
   * The id of the item in the source system. **Required.**
   *
   * This is the identity within the source: an existing page is found back by
   * it, even if its URL has changed in the meantime (a renamed wiki page).
   * Without an id the URL would play that role, and then every rename yields a
   * second page with the same content — both citable, and from the answer you
   * cannot tell which one is the real one. That fallback does still exist in
   * the store, for rows from before this requirement; new items have to send
   * it along.
   */
  id: string;
}

/**
 * Schemes a browser can execute as code or embed as content.
 * The `url` of an item becomes an `href` in the citation list, and that text
 * comes from outside — so this is a denylist and not a matter of taste.
 *
 * Deliberately a denylist and not an allowlist of http/https: a second brain
 * (Obsidian, Notion, Logseq) addresses its notes with its own scheme
 * (`obsidian://open?vault=…`), and that is a perfectly good link. Only
 * "absolute" remains the requirement: a relative path sends the reader to
 * SiteMind itself.
 */
const DANGEROUS_SCHEMES = new Set(['javascript:', 'data:', 'vbscript:', 'blob:']);

/**
 * One rejected item, with the reason.
 *
 * The reasons travel over the HTTP wire to `scripts/upload.js`, which is an
 * open-source tool that is distributed separately. They are therefore part of
 * that contract and not free text. The boundary lies at the protocol: what the
 * app itself says in the terminal or the UI is a separate matter.
 *
 * Never a `throw`: see `readItems`.
 */
export interface UploadError {
  index: number;
  id?: string;
  url?: string;
  reason: string;
}

function escape(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * A real HTML tag, and not just any `<`. The name has to come from the list,
 * otherwise `replace <yourname> with…` reads as HTML and that text disappears
 * during stripping — silently, because a readable sentence remains.
 *
 * Split into block and inline, and that distinction is the whole point. You do
 * not write block tags in markdown by accident, so those decide immediately.
 * Inline does occur in markdown: `<br>` in a table cell is the common trick
 * for a line break, and an inline link in a Jira comment is normal. One shared
 * list made `## Heading … | Done<br>Tested |` read as `html` — measured —
 * after which the headings disappeared, `heading` stayed empty and the chunker
 * cut on length instead of on section.
 *
 * `[^<>]*` and not `[^>]*`: with the latter every unclosed `<b` scanned on to
 * the end of the body, so `'<b '` × 20,000 took 2.5 s — on the main thread,
 * inside `readItems`, before a single item was answered. A tag never contains
 * a bare `<`, so the scan may stop there.
 */
const HTML_BLOCK =
  /<(p|div|h[1-6]|ul|ol|li|table|thead|tbody|tr|td|th|pre|blockquote|section|article|figure|dl|dt|dd|hr)\b[^<>]*>/i;
const HTML_INLINE = /<(br|strong|em|b|i|a|code)\b[^<>]*>/i;

/**
 * Markdown signals at the start of a line: heading, list, code block, table.
 *
 * Indentation and the gap after a marker are `[ \t]`, never `\s`. With `/m`
 * a `\s*` after `^` runs across line breaks, so every line start scanned all
 * the blank lines that followed it: `'a' + '\n'` × 20,000 + `'b'` took 5.1 s
 * and × 80,000 took 80 s. Markdown itself only indents with spaces and tabs,
 * and a marker followed by a line break (`#` alone, `2024.` at the end of a
 * sentence) is not markdown — so the narrower class guesses better as well.
 */
const MARKDOWN_MARKERS = [
  /^#{1,6}[ \t]+\S/m,
  /^[ \t]*[-*+][ \t]+\S/m,
  /^[ \t]*\d+\.[ \t]+\S/m,
  /^[ \t]*```/m,
  /^[ \t]*\|.*\|[ \t]*$/m,
  /^[ \t]*>[ \t]+\S/m,
];

/**
 * Guesses the shape of `body` when `format` is missing.
 *
 * The guessing is asymmetric and therefore conservative: reading something as
 * `html` by mistake silently costs you content (the tags get stripped), while
 * the other way around is visible — then `<p>` appears literally in the answer.
 * So when in doubt, `text`.
 *
 * What has been guessed goes back along in the API's response, so that a wrong
 * guess does not stay silent.
 */
export function detectFormat(body: string): UploadItem['format'] {
  // Code out of the way first: on a documentation site writing *about* HTML is
  // normal, and `` `<div>` `` in a markdown paragraph is not an HTML document.
  // For real HTML this is harmless — those tags do not sit between backticks.
  const withoutCode = body.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\n]*`/g, ' ');
  if (HTML_BLOCK.test(withoutCode)) return 'html';
  // Markdown before inline HTML: a `<br>` or an `<a>` does not turn a document
  // with headings and tables into an HTML document.
  if (MARKDOWN_MARKERS.some((re) => re.test(body))) return 'markdown';
  if (HTML_INLINE.test(withoutCode)) return 'html';
  return 'text';
}

/**
 * A heading with an explicit anchor: `## Comment — De Vries {#comment-88530}`.
 *
 * Markdown has no way to put an id on a heading, and that is exactly what
 * turns a citation from "somewhere in this ticket" into "this comment":
 * `extractPage` uses the id for the `#anchor` behind the source URL. The
 * `{#…}` notation comes from kramdown and pandoc; `renderMarkdown` escapes it
 * into ordinary text, so we take it back out afterwards.
 *
 * The content may contain inline markup. With `[^<]` the match stopped at the
 * first inline tag, and then two things happened at once — measured with
 * `## Comment — **De Vries** {#comment-88531}`: the heading got no `id`, so the
 * citation landed on the top of the page instead of on this comment, and
 * `{#comment-88531}` stayed literally in the heading text and thus ended up in
 * `chunks.heading`, in the FTS column and in the embedding.
 *
 * The warning from CLAUDE.md still applies: do not use `[\s\S]`, because then
 * the match runs over the next heading. Hence the negative lookahead for a
 * heading boundary instead of for every `<`.
 *
 * The regex only finds the heading; the `{#…}` at its end is taken apart in
 * code. The whole pattern in one regex (`…*?\s*\{#…\}\s*<\/\1>`) tried the
 * `\s*` at every position of the heading, which is quadratic in a run of
 * whitespace: `## h` + 20,000 spaces + `q` took 0.9 s, 20,000 em spaces 2.4 s.
 */
const HEADING_ELEMENT = /<(h[1-6])>((?:(?!<\/?h[1-6][\s>])[\s\S])*?)<\/\1>/g;
const ANCHOR_ID = /^[A-Za-z0-9_:.-]+$/;

/**
 * Splits `Heading {#anchor}` into the text and the id, or `null` when the
 * heading does not end in an anchor. Whitespace around the anchor goes, the
 * same `\s` set as the regex used before.
 */
export function splitHeadingAnchor(content: string): { text: string; id: string } | null {
  const trimmed = content.trimEnd();
  if (!trimmed.endsWith('}')) return null;
  const open = trimmed.lastIndexOf('{#');
  if (open === -1) return null;
  const id = trimmed.slice(open + 2, -1);
  if (!ANCHOR_ID.test(id)) return null;
  return { text: trimmed.slice(0, open).trimEnd(), id };
}

/**
 * `## Heading {#anchor}` becomes `<h2 id="anchor">Heading</h2>`, the kramdown
 * notation.
 *
 * Markdown has no id on a heading, and that is precisely what turns a citation
 * from "somewhere in this ticket" into a link to this comment.
 */
export function applyHeadingAnchors(html: string): string {
  return html.replace(HEADING_ELEMENT, (whole: string, tag: string, content: string) => {
    const anchored = splitHeadingAnchor(content);
    return anchored ? `<${tag} id="${anchored.id}">${anchored.text}</${tag}>` : whole;
  });
}

export function markdownAsHtml(text: string): string {
  // `upload`: real heading levels, `\|` in table cells, inline HTML and
  // entities kept — see `render` in `public/markdown.js`. The UI's rendering
  // of model output does not pass it and stays as it was.
  return applyHeadingAnchors(renderMarkdown(text, 0, { upload: true }));
}

/**
 * Plain text to HTML: blank lines separate blocks, single line breaks become
 * `<br>`.
 *
 * Without that split `Key: PHOPSPAC-123` sticks to `Summary: …` — cheerio's
 * `.text()` knows no block boundaries, and then the BM25 token `PHOPSPAC-123`
 * no longer exists. The same bug as with `<li><div>a</div><div>b</div></li>`.
 */
export function textAsHtml(text: string): string {
  return text
    .split(/\n[ \t]*\n+/)
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => `<p>${escape(block).replace(/\n/g, '<br>')}</p>`)
    .join('\n');
}

/**
 * The item as a complete document, ready for `extractPage`.
 *
 * The title goes into `<title>`: it is often not present as a heading in the
 * content itself, and `extractPage` looks at `<title>` before it falls back to
 * the URL. Without a title we do nothing — then the first `<h1>` wins, and that
 * is the intention.
 */
export function itemAsDocument(item: UploadItem): string {
  const content =
    item.format === 'html'
      ? item.body
      : item.format === 'markdown'
        ? markdownAsHtml(item.body)
        : textAsHtml(item.body);
  if (!item.title?.trim()) {
    return `<!doctype html><html><body><main>${content}</main></body></html>`;
  }
  return (
    `<!doctype html><html><head><meta charset="utf-8"><title>${escape(item.title)}</title></head>` +
    `<body><main>${content}</main></body></html>`
  );
}

/**
 * The fingerprint of this item: SHA-256 over precisely that which determines
 * the result — the complete document as `extractPage` receives it.
 *
 * It is taken over `itemAsDocument()` and not over `body` alone, so that a
 * changed `title` or a converted `format` counts as a change too: those change
 * the chunks, and therefore the vectors.
 *
 * This is the basis under resuming and replacing. A hash is a fact; the
 * `lastUpdated` of the source is a claim, and not every export keeps it up to
 * date.
 */
export function itemHash(item: UploadItem, document = itemAsDocument(item)): string {
  return createHash('sha256').update(document).digest('hex');
}

/** Version 1 of the transport fingerprint; also computed by the standalone script. */
export function inputHash(item: UploadItem): string {
  return createHash('sha256').update(JSON.stringify([
    1, item.title ?? null, item.detectedFormat ? null : item.format, item.body,
  ])).digest('hex');
}

/**
 * How far ahead of the server's clock a `lastUpdated` may lie. A day covers
 * any clock skew and time zone slip; beyond that the date is wrong, and a
 * future date keeps the maximum recency boost for as long as it stays in the
 * future — for a typo like 2062 instead of 2026, for decades.
 */
export const MAX_FUTURE_MS = 24 * 60 * 60 * 1000;

/**
 * ISO-8601 as exports write it: a date, or a date with a time, optional
 * seconds and fraction, and an optional zone (`Z`, `+02:00`, `+0200`, `+02`).
 * Four-digit years only.
 *
 * `new Date(string)` accepted far more, and every extra was a wrong date that
 * looked right: `"1"` became 2000-12-31, `"12345"` the year 12345, `"Sep 7"`
 * 2001, `"+275000-01-01"` was fine. Each of those is finite, so it passed the
 * "not a readable date" check and landed somewhere in the recency weighting.
 */
const ISO_DATE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[Tt ](\d{2}):(\d{2})(?::(\d{2})(?:[.,](\d{1,9}))?)?(Z|z|[+-]\d{2}(?::?\d{2})?)?)?$/;

/**
 * An ISO-8601 string in ms since the epoch, or `null` when it is not one.
 *
 * Without a zone the time is UTC — the rule `scripts/upload.js` follows as
 * well. `Date.parse` would read it as local time, so the same export would
 * give different dates on a server in another zone, and the uploader and the
 * app would disagree about whether the date changed.
 */
export function parseIsoDate(text: string): number | null {
  const m = ISO_DATE.exec(text);
  if (!m) return null;
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map((v) => Number(v ?? 0)) as
    [number, number, number, number, number, number];
  // Date.UTC maps years 0–99 onto 1900–1999, so "0026-09-07" became 1926; no
  // export means a year before 1000.
  if (year < 1000) return null;
  if (month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59 || second > 59) return null;
  // Truncated, not rounded: .9996 rounded to 1000 ms, which rolled 23:59:59
  // over into the next day and failed the calendar-day check below.
  const ms = Math.floor(Number(`0.${m[7] ?? '0'}`) * 1000);
  const utc = Date.UTC(year, month - 1, day, hour, minute, second, ms);
  // Date.UTC rolls 31 February over into March; the calendar day has to survive.
  if (new Date(utc).getUTCDate() !== day) return null;
  const zone = m[8];
  if (!zone || zone === 'Z' || zone === 'z') return utc;
  const sign = zone[0] === '-' ? -1 : 1;
  const digits = zone.slice(1).replace(':', '');
  const offsetHours = Number(digits.slice(0, 2));
  const offsetMinutes = Number(digits.slice(2) || '0');
  if (offsetHours > 23 || offsetMinutes > 59) return null;
  return utc - sign * (offsetHours * 60 + offsetMinutes) * 60_000;
}

// `String.prototype.isWellFormed` is ES2024, beyond the `lib` of the typecheck; the
// same test as a regex. Lookarounds of one code unit, so it stays linear.
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/**
 * Which of these fields holds a lone surrogate, if any.
 *
 * A string cut in the middle of an emoji — a truncating export does that — is
 * not valid Unicode. JSON carries it (`"\ud83d"`), but SQLite stores U+FFFD
 * in its place, so what is stored never equals what was sent and the item
 * counts as changed on every run. Refused rather than repaired: for `id` and
 * `url` a repair would make two different identities equal (`a\ud800` and
 * `a\ud801` both become `a\ufffd`), and for `body` and `title` it would
 * make the server's fingerprint differ from the uploader's, so the uploader
 * would send the item again on every run. The fix belongs in the export:
 * `String.prototype.toWellFormed()` there.
 */
export function malformedField(fields: Record<string, unknown>): string | null {
  for (const [name, value] of Object.entries(fields)) {
    if (typeof value === 'string' && LONE_SURROGATE.test(value)) return name;
  }
  return null;
}

/** Reads one item and returns the reason when it is not sound. */
export function readItem(value: unknown, index: number, now = Date.now()): UploadItem | UploadError {
  const fail = (reason: string, extra: Partial<UploadError> = {}): UploadError => ({
    index,
    reason,
    ...extra,
  });

  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return fail(`item is not an object (got: ${Array.isArray(value) ? 'an array' : typeof value})`);
  }
  const obj = value as Record<string, unknown>;
  const id = typeof obj.id === 'string' ? normalizeItemId(obj.id) : undefined;

  if (typeof obj.url !== 'string' || !obj.url.trim()) return fail('field "url" is missing', { id });
  let url: URL;
  try {
    url = new URL(obj.url);
  } catch {
    return fail(
      `"url" is not absolute: ${JSON.stringify(obj.url)} — include the scheme (https://…, ` +
        `obsidian://…), otherwise the citation link points at SiteMind itself`,
      { id },
    );
  }
  if (DANGEROUS_SCHEMES.has(url.protocol)) {
    return fail(`"url" has scheme ${url.protocol}, which a browser would execute`, { id });
  }

  // After the url check: an item without url and without id should report the
  // url, because that is the more fundamental error.
  //
  // A number is not a missing id. "field id is missing" on `"id": 10001` sent
  // people looking for a field that is plainly there; the id has to be a string
  // because the same number written as 10001 and 1.0001e4 would be one id.
  if (obj.id !== undefined && obj.id !== null && typeof obj.id !== 'string') {
    return fail(`field "id" must be a string (got: ${typeof obj.id}) — send ${JSON.stringify(String(obj.id))}`, {
      url: obj.url,
    });
  }
  if (!id) {
    return fail(
      'field "id" is missing — it is the identity of this item within the source, so a ' +
        'renamed page updates instead of appearing twice',
      { url: obj.url },
    );
  }

  // Naming the old field explicitly. "field body is missing" would send you
  // hunting for a typo in a file that is simply from before this change.
  if (obj.html !== undefined && obj.body === undefined) {
    return fail('field "html" no longer exists; use "body" with "format": "html"', {
      id,
      url: obj.url,
    });
  }
  if (typeof obj.body !== 'string') return fail('field "body" is missing', { id, url: obj.url });
  if (!obj.body.trim()) return fail('field "body" is empty', { id, url: obj.url });

  let format: UploadItem['format'];
  let guessed = false;
  if (obj.format === undefined) {
    format = detectFormat(obj.body);
    guessed = true;
  } else if (obj.format !== 'text' && obj.format !== 'markdown' && obj.format !== 'html') {
    return fail(
      `"format" must be "text", "markdown" or "html" (got: ${JSON.stringify(obj.format)})`,
      { id, url: obj.url },
    );
  } else {
    format = obj.format;
  }

  if (obj.title !== undefined && typeof obj.title !== 'string') {
    return fail('field "title" must be a string', { id, url: obj.url });
  }

  const malformed = malformedField({ id, url: obj.url, title: obj.title, body: obj.body });
  if (malformed) {
    return fail(
      `field "${malformed}" contains a lone surrogate (a character cut in half, e.g. a truncated emoji) — ` +
        'repair it in the export, for example with String.prototype.toWellFormed()',
      { id: malformed === 'id' ? undefined : id, url: malformed === 'url' ? undefined : obj.url },
    );
  }

  // Do not silently set to zero: that is not "unknown" but 1 January 1970, and
  // then the recency weighting pushes the item as far down as it can go.
  let lastUpdated: number | null = null;
  if (obj.lastUpdated !== undefined && obj.lastUpdated !== null) {
    if (typeof obj.lastUpdated !== 'string' && typeof obj.lastUpdated !== 'number') {
      return fail('"lastUpdated" must be an ISO-8601 string', { id, url: obj.url });
    }
    const ms = typeof obj.lastUpdated === 'number' ? obj.lastUpdated : parseIsoDate(obj.lastUpdated.trim());
    if (ms === null || !Number.isFinite(ms)) {
      return fail(
        `"lastUpdated" is not a readable date: ${JSON.stringify(obj.lastUpdated)} — expected ISO-8601, ` +
          `a date (2026-09-07) or a date and time (2026-09-07T10:03:00Z; without a zone it is UTC)`,
        { id, url: obj.url },
      );
    }
    // A number is milliseconds. Seconds-since-epoch is the common mistake (many
    // export APIs give that) and lands in 1970: finite, so not an error, but
    // the item sinks permanently to the bottom of the recency weighting and
    // shows 1970 in the statistics. That is exactly what the rule above
    // forbids, only through another door. Anything before 1973 is not a real
    // date here.
    if (typeof obj.lastUpdated === 'number' && Math.abs(ms) < 1e11) {
      return fail(
        `"lastUpdated" looks like seconds since the epoch (${obj.lastUpdated}); it must be ` +
          `milliseconds, or an ISO-8601 string (2026-09-07T10:03:00Z)`,
        { id, url: obj.url },
      );
    }
    if (ms > now + MAX_FUTURE_MS) {
      return fail(
        `"lastUpdated" lies in the future: ${JSON.stringify(obj.lastUpdated)} — a future date would keep the ` +
          'highest recency weight until it arrives; send the real modification date',
        { id, url: obj.url },
      );
    }
    lastUpdated = ms;
  }

  return {
    // `new URL()` above trims, the stored value did not: a url with a stray
    // newline gave deep links with the whitespace in them. Not `url.href`,
    // which would rewrite a scheme of the source's own (obsidian://).
    url: obj.url.trim(),
    body: obj.body,
    format,
    detectedFormat: guessed,
    title: typeof obj.title === 'string' ? obj.title : undefined,
    lastUpdated,
    id,
  };
}

/**
 * Reads an object or an array of objects. One broken item is one error and not
 * an aborted request: the provider sends thousands of items and has to know
 * which ones fell out, not that "it" failed.
 */
export function readItems(body: unknown, now = Date.now()): { items: UploadItem[]; errors: UploadError[] } {
  const raw = Array.isArray(body) ? body : [body];
  const items: UploadItem[] = [];
  const errors: UploadError[] = [];
  const ids = new Map<string, number>();

  raw.forEach((value, i) => {
    const result = readItem(value, i, now);
    if ('reason' in result) {
      errors.push(result);
      return;
    }
    const duplicateIndex = ids.get(result.id);
    if (duplicateIndex !== undefined) {
      errors.push({ index: i, id: result.id, url: result.url,
        reason: `duplicate id, already seen in item ${duplicateIndex} of this request` });
      return;
    }
    ids.set(result.id, i);
    items.push(result);
  });

  return { items, errors };
}
