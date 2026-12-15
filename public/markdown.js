/**
 * Small Markdown renderer. Deliberately minimal and without dependencies: the
 * LLM produces only paragraphs, lists, code, tables and [n] citations.
 * Everything is escaped first and only then formatted — never HTML from the
 * model.
 */

const escapeHtml = (s) =>
  String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** [1] or [2][3] becomes a clickable chip that jumps to the source card. */
function citations(html, sourceCount) {
  if (!sourceCount) return html;
  return html.replace(/\[(\d{1,2})\]/g, (match, num) => {
    const n = Number(num);
    if (n < 1 || n > sourceCount) return match;
    return `<a class="cite" href="#source-${n}" data-cite="${n}">${n}</a>`;
  });
}

/**
 * Strong emphasis on `**` only, deliberately not on `__`.
 *
 * `__init__` is indistinguishable from `__bold__` — CommonMark reads both as
 * strong — and `renderMarkdown('Call __init__ on the object.')` therefore gave
 * `<strong>init</strong>`, after which the BM25 token `__init__` no longer
 * existed in the index. A word boundary does not help: the identifier is
 * surrounded by spaces just like the emphasis is. So the cheaper of the two
 * goes: the model writes `**`, and an export writes identifiers.
 */
function emphasis(escaped) {
  return strong(escaped).replace(/(^|[\s(])([*_])(?=\S)([^*_]*?\S)\2/g, '$1<em>$3</em>');
}

const isNonSpace = (ch) => ch !== undefined && /\S/.test(ch);

/**
 * `**text**` becomes `<strong>text</strong>`: exactly what
 * `/\*\*(?=\S)([\s\S]*?\S)\*\*` / g did, without its cost.
 *
 * That regex was quadratic on an unclosed `**`: every opener scanned to the end
 * of the text looking for a closer, and then the next opener did it again.
 * Measured: 4000 openers took 87 ms, four times as long per doubling — and the
 * upload path runs this renderer on content from outside. The observation that
 * makes it linear: an opener without a closer after it means no later opener
 * has one either, so the search stops there instead of starting over.
 */
function strong(text) {
  let out = '';
  let copied = 0;
  let from = 0;
  for (;;) {
    const open = text.indexOf('**', from);
    if (open === -1) break;
    if (!isNonSpace(text[open + 2])) {
      from = open + 1;
      continue;
    }
    // A closer is `**` right after a non-space, with at least one character of
    // content between it and the opener.
    let close = text.indexOf('**', open + 3);
    while (close !== -1 && !isNonSpace(text[close - 1])) close = text.indexOf('**', close + 1);
    if (close === -1) break;
    out += `${text.slice(copied, open)}<strong>${text.slice(open + 2, close)}</strong>`;
    copied = from = close + 2;
  }
  return out + text.slice(copied);
}

/**
 * An entity reference that the upload path leaves alone: `&amp;`, `&#169;`,
 * `&#x1F600;`. Bounded lengths, so the lookahead costs a constant per `&`.
 */
const ENTITY = /&(?!#\d{1,7};|#[xX][\da-fA-F]{1,6};|[A-Za-z][A-Za-z\d]{1,31};)/g;

/**
 * Inline tags that a markdown export carries as HTML. CommonMark passes raw
 * HTML through; this renderer escapes it, which is right for model output and
 * wrong for an upload: `<br>` in a table cell — the common trick for a line
 * break — and `&amp;` stood literally in the chunk, in FTS and in the
 * embedding. Only inline tags, so a stray `<div>` cannot restructure the
 * document; block tags stay text.
 */
const INLINE_TAG =
  /<(\/?)(a|abbr|b|br|cite|code|del|em|i|ins|kbd|mark|q|s|small|span|strike|strong|sub|sup|u|wbr)\b([^<>]*)>/gi;

const escapeUploadText = (text) =>
  text.replace(ENTITY, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/**
 * The same escaping, for the upload path. The HTML goes to `extractPage` and
 * nowhere else: it is never put into a page, so there is no reader to protect —
 * what matters is that the text that comes out is the text that was meant.
 *
 * The tags are found in the source, before escaping. Matched on the escaped
 * text, an entity the source wrote on purpose — "use &lt;br&gt; for breaks" —
 * was kept as `&lt;`, then read as a tag, and the sentence lost its `<br>`.
 *
 * Linear: `ENTITY` looks ahead a bounded distance, and `INLINE_TAG` can only
 * scan from one `<` to the next `<` or `>`, which is where the next attempt
 * starts.
 */
function escapeUpload(raw) {
  const text = String(raw);
  let out = '';
  let last = 0;
  for (const m of text.matchAll(INLINE_TAG)) {
    out += `${escapeUploadText(text.slice(last, m.index))}<${m[1]}${m[2]}${m[3].replace(ENTITY, '&amp;')}>`;
    last = m.index + m[0].length;
  }
  return out + escapeUploadText(text.slice(last));
}

/** Formatting + citations on a piece of plain text. */
function styleText(raw, sourceCount, upload = false) {
  return citations(emphasis(upload ? escapeUpload(raw) : escapeHtml(raw)), sourceCount);
}

const isSpace = (ch) => ch !== undefined && /\s/.test(ch);

/**
 * Where `(?:\s+"[^"]*")?\)` ends when tried at `at`, or -1. Deterministic:
 * whitespace cannot be a `"` and a title runs to the first `"`, so there is
 * nothing to backtrack into.
 */
function linkTail(raw, at, memo) {
  let end = memo.tails.get(at);
  if (end !== undefined) return end;
  end = -1;
  if (raw[at] === ')') end = at + 1;
  else if (isSpace(raw[at])) {
    let p = at;
    while (isSpace(raw[p])) p += 1;
    if (raw[p] === '"') {
      const quote = raw.indexOf('"', p + 1);
      if (quote !== -1 && raw[quote + 1] === ')') end = quote + 2;
    }
  }
  memo.tails.set(at, end);
  return end;
}

/**
 * The `(url "title")` half of a link, tried right after the `]`: what
 * `/\((https?:\/\/(?:[^()\s]|\([^()\s]*\))+|https?:\/\/[^)\s]+)(?:\s+"[^"]*")?\)/y`
 * matches, as a scanner.
 *
 * The first form lets the url hold one level of balanced parentheses —
 * `https://en.wikipedia.org/wiki/Foo_(bar)` was cut at the inner `)`. The
 * second is the old `[^)\s]+`, for an unbalanced `(` in a url. The old regex
 * was quadratic on `[](http://a` repeated: every `]` scanned the same stretch
 * to the end again (20,000 repetitions, 4 s). The first form's runs cannot
 * overlap, because every attempt starts at a `(` and a `(` ends a run; the
 * second form's end is shared by every start before it, so it is kept.
 */
function linkTarget(raw, at, memo) {
  if (raw[at] !== '(') return null;
  const scheme = raw.startsWith('https://', at + 1) ? 8 : raw.startsWith('http://', at + 1) ? 7 : 0;
  if (!scheme) return null;
  const start = at + 1 + scheme;

  let p = start;
  while (p < raw.length) {
    const ch = raw[p];
    if (ch === '(') {
      let q = p + 1;
      while (q < raw.length && raw[q] !== '(' && raw[q] !== ')' && !isSpace(raw[q])) q += 1;
      if (raw[q] !== ')') break;
      p = q + 1;
    } else if (ch === ')' || isSpace(ch)) break;
    else p += 1;
  }
  if (p > start) {
    const end = linkTail(raw, p, memo);
    if (end !== -1) return { url: raw.slice(at + 1, p), end };
  }

  if (!(memo.from <= start && start <= memo.stop)) {
    let q = start;
    while (q < raw.length && raw[q] !== ')' && !isSpace(raw[q])) q += 1;
    memo.from = start;
    memo.stop = q;
  }
  if (memo.stop > start) {
    const end = linkTail(raw, memo.stop, memo);
    if (end !== -1) return { url: raw.slice(at + 1, memo.stop), end };
  }
  return null;
}

const linkMemo = () => ({ tails: new Map(), from: -1, stop: -1 });

/**
 * The next `[label](url)` or `![alt](url)` from `from` on: what
 * `/(!?)\[([^\]]*)\]\((https?:\/\/[^)\s]+)(?:\s+"[^"]*")?\)/g` found (with
 * the url of `linkTarget`), without its cost.
 *
 * That regex was quadratic on brackets: every `[` scanned ahead to the next
 * `]`, and when the `(url)` was not there the next `[` scanned the same stretch
 * again — a run of `[` without a closing one is enough. Every `[` before the
 * same `]` fails the same way, so after a failure the search continues past
 * that `]`. `memo` carries what `linkTarget` already scanned across calls on
 * the same text, which only ever move forward.
 */
function nextLink(raw, from, memo = linkMemo()) {
  let open = raw.indexOf('[', from);
  while (open !== -1) {
    const close = raw.indexOf(']', open + 1);
    if (close === -1) return null;
    const target = linkTarget(raw, close + 1, memo);
    if (target) {
      const bang = open > from && raw[open - 1] === '!';
      const index = bang ? open - 1 : open;
      return {
        index,
        length: target.end - index,
        image: bang,
        label: raw.slice(open + 1, close),
        url: target.url,
      };
    }
    open = raw.indexOf('[', close + 1);
  }
  return null;
}

/**
 * Processes plain text, but keeps link URLs out of the formatting and citation
 * phases. Otherwise a `[1]` or `__` inside a URL cuts straight through the
 * href attribute we have just built.
 */
function renderText(raw, sourceCount, upload) {
  const out = [];
  let last = 0;
  const memo = linkMemo();
  for (let m = nextLink(raw, 0, memo); m !== null; m = nextLink(raw, last, memo)) {
    out.push(styleText(raw.slice(last, m.index), sourceCount, upload));
    const label = styleText(m.label, sourceCount, upload);
    out.push(
      m.image
        ? `<em>${label}</em>`
        : `<a href="${escapeHtml(m.url)}" target="_blank" rel="noopener">${label}</a>`,
    );
    last = m.index + m.length;
  }
  out.push(styleText(raw.slice(last), sourceCount, upload));
  return out.join('');
}

/**
 * Splits on inline code spans first and processes each segment separately: that
 * way we need no placeholders and asterisks inside code stay untouched.
 */
function inline(text, sourceCount, upload = false) {
  return String(text)
    .split(/(`[^`]+`)/g)
    .map((part) => {
      if (part.length > 2 && part.startsWith('`') && part.endsWith('`')) {
        return `<code>${escapeHtml(part.slice(1, -1))}</code>`;
      }
      return renderText(part, sourceCount, upload);
    })
    .join('');
}

function tableRow(line, upload = false) {
  if (upload) return uploadTableRow(line);
  return line
    .trim()
    .replace(/^\||\|$/g, '')
    .split('|')
    .map((c) => c.trim());
}

/**
 * A table row as GFM reads it: `\|` is a pipe inside a cell, not a border.
 * Splitting on every `|` cut `a \| b` into two cells and shifted every column
 * after it, so the model saw values under the wrong header. Upload path only;
 * the UI keeps the old split for model output.
 */
function uploadTableRow(line) {
  const text = line.trim();
  const cells = [];
  let cell = '';
  let bordered = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '\\' && text[i + 1] === '|') {
      cell += '|';
      i += 1;
      bordered = false;
    } else if (ch === '|') {
      cells.push(cell);
      cell = '';
      bordered = i === text.length - 1;
    } else {
      cell += ch;
      bordered = false;
    }
  }
  if (!bordered) cells.push(cell);
  // A leading border leaves an empty first cell behind.
  if (text.startsWith('|')) cells.shift();
  return cells.map((c) => c.trim());
}

/**
 * How many `>` levels we still render as a blockquote.
 *
 * Every level is a recursive call. Measured: 8000 nested `>` throws
 * `RangeError: Maximum call stack size exceeded` (500 and 2000 are fine). A
 * small model that spits out `>>>>…` in a repetition loop is exactly that case,
 * and that error wrecked the entire post-processing in `finish()`. Beyond this
 * depth the content renders as ordinary text.
 */
const MAX_QUOTE_DEPTH = 50;

/** The underline of a setext heading: `Installation` with `---` or `===` below it. */
const SETEXT = /^\s*(=+|-{2,})\s*$/;

/** A line that opens a code block: three or more backticks or tildes. */
const FENCE_OPEN = /^\s*(`{3,}|~{3,})/;

/** A line that closes a code block: only the fence, nothing after it. */
const FENCE_CLOSE = /^\s*(`{3,}|~{3,})\s*$/;

/**
 * Every closing fence, found once, per fence character. Searching for a closer
 * from each opening fence was quadratic on a text full of unclosed ones: each
 * scanned to the end.
 *
 * A closer has to use the opener's character and be at least as long: a
 * ```` fence around an example that contains ``` was closed by the inner one.
 * `next[k]` is the next closer longer than closer `k`, so the walk to the
 * first one long enough only ever steps to a longer fence — at most as many
 * steps as the opening fence has characters.
 */
function fenceClosers(lines) {
  const byChar = { '`': { at: [], length: [], next: [], ptr: 0 }, '~': { at: [], length: [], next: [], ptr: 0 } };
  for (let n = 0; n < lines.length; n += 1) {
    const m = FENCE_CLOSE.exec(lines[n]);
    if (!m) continue;
    const list = byChar[m[1][0]];
    list.at.push(n);
    list.length.push(m[1].length);
  }
  for (const list of Object.values(byChar)) {
    const stack = [];
    list.next = new Array(list.at.length).fill(list.at.length);
    for (let k = 0; k < list.at.length; k += 1) {
      while (stack.length && list.length[stack.at(-1)] < list.length[k]) list.next[stack.pop()] = k;
      stack.push(k);
    }
  }
  // The render loop only moves forward, so each list keeps its own pointer.
  return (line, fence) => {
    const list = byChar[fence[0]];
    while (list.ptr < list.at.length && list.at[list.ptr] <= line) list.ptr += 1;
    let k = list.ptr;
    while (k < list.at.length && list.length[k] < fence.length) k = list.next[k];
    return k < list.at.length ? list.at[k] : lines.length;
  };
}

/** A header row plus a separator row. */
function startsTable(line, separator) {
  // Two tests instead of `/^\s*\|?[\s:|-]*-[\s:|-]*$/`, which means the same —
  // only pipes, colons, dashes and spaces, at least one dash — but backtracked
  // quadratically on a long run of dashes followed by anything else.
  return line.includes('|') && separator.includes('|') && separator.includes('-') && /^[\s:|-]*$/.test(separator);
}

/**
 * `streaming` is for a text that is still arriving, and only the UI's renders
 * in between pass it. There, an opening ``` without a closing one yet is the
 * normal state of a code block being typed: rendered as literal text, its
 * contents became markdown for a moment — `# comment` a heading, `[2]` a
 * citation chip — and then jumped into a `<pre>` as soon as the fence closed.
 * With `streaming` the open block runs to the end of the text. The final render
 * and the upload path leave it out: for a finished text the literal rule below
 * is the right one.
 */
export function renderMarkdown(markdown, sourceCount = 0, { streaming = false, upload = false } = {}) {
  return render(markdown, sourceCount, { streaming, upload }, 0);
}

/**
 * `upload` is the upload path: a markdown export turned into HTML for
 * `extractPage`, never shown to anyone. Three things differ there, and none of
 * them may change what the UI renders for model output:
 *
 * - `#` is `<h1>` and every level keeps its own number. The UI shifts by one
 *   (an answer's `#` is not the page title) and clamps at `h6`; on upload
 *   that made an item without a `title` never get its `# Title` as the page
 *   title, and `#####` and `######` became the same level, so a level-6
 *   heading replaced its level-5 parent in the heading path.
 * - `\|` inside a table row is a pipe in the cell, see `uploadTableRow`.
 * - inline HTML and entity references pass through, see `escapeUpload`.
 */
function render(markdown, sourceCount, options, depth) {
  const { streaming, upload } = options;
  const lines = String(markdown ?? '').replace(/\r\n?/g, '\n').split('\n');
  const html = [];
  let i = 0;
  const closerFor = fenceClosers(lines);

  while (i < lines.length) {
    const line = lines[i];

    if (!line.trim()) {
      i += 1;
      continue;
    }

    // Code block. The closing fence has to be found: without that check the
    // loop ran to the end of the input, and one stray ``` in a Jira comment
    // swallowed every section below it — heading, deeplink and all, silently,
    // because the text itself was still visible inside the <pre>. An opening
    // fence with nothing to close it is therefore read as literal text and the
    // rest of the document is scanned again as normal.
    const fence = FENCE_OPEN.exec(line);
    if (fence) {
      const end = closerFor(i, fence[1]);
      if (end < lines.length || streaming) {
        const code = lines.slice(i + 1, end);
        // The line the model has only just begun is not code yet.
        if (end === lines.length && code.at(-1) === '') code.pop();
        html.push(`<pre><code>${escapeHtml(code.join('\n'))}</code></pre>`);
        i = end + 1;
        continue;
      }
      html.push(`<p>${inline(line.trim(), sourceCount, upload)}</p>`);
      i += 1;
      continue;
    }

    // `\s*` has to be here because the paragraph loop below also excludes
    // headings with `\s*`. Without it "  ## Kop" is neither a heading nor a
    // paragraph: `i` does not advance and the renderer hangs on the main thread.
    // `[\s\S]` instead of `.` because U+2028 is a line break for `.` but not for
    // split('\n').
    const heading = line.match(/^\s*(#{1,6})\s+([\s\S]*)$/);
    if (heading) {
      const level = upload ? heading[1].length : Math.min(6, Math.max(2, heading[1].length + 1));
      html.push(`<h${level}>${inline(heading[2], sourceCount, upload)}</h${level}>`);
      i += 1;
      continue;
    }

    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      html.push('<hr />');
      i += 1;
      continue;
    }

    if (/^\s*>/.test(line)) {
      const body = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) body.push(lines[i++].replace(/^\s*>\s?/, ''));
      const content = body.join('\n');
      html.push(
        depth >= MAX_QUOTE_DEPTH
          ? `<blockquote><p>${escapeHtml(content)}</p></blockquote>`
          : `<blockquote>${render(content, sourceCount, options, depth + 1)}</blockquote>`,
      );
      continue;
    }

    // Table: header row + separator row + rows. The separator row must itself
    // contain a `|` as well, otherwise a `---` under an ordinary paragraph with
    // a pipe in it reads as a table instead of as a horizontal rule.
    if (startsTable(line, lines[i + 1] ?? '')) {
      const head = tableRow(line, upload);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].includes('|')) rows.push(tableRow(lines[i++], upload));
      const th = head.map((c) => `<th>${inline(c, sourceCount, upload)}</th>`).join('');
      const body = rows
        .map((r) => `<tr>${r.map((c) => `<td>${inline(c, sourceCount, upload)}</td>`).join('')}</tr>`)
        .join('');
      html.push(`<table><thead><tr>${th}</tr></thead><tbody>${body}</tbody></table>`);
      continue;
    }

    const bullet = /^\s*([-*+]|\d+[.)])\s+/;
    if (bullet.test(line)) {
      const ordered = /^\s*\d/.test(line);
      const items = [];
      // If the bullet marker changes kind, a new list begins.
      while (i < lines.length && bullet.test(lines[i]) && /^\s*\d/.test(lines[i]) === ordered) {
        let item = lines[i++].replace(bullet, '');
        // Continuation lines that belong to the same list item.
        while (i < lines.length && lines[i].trim() && !bullet.test(lines[i]) && /^\s{2,}/.test(lines[i])) {
          item += ` ${lines[i++].trim()}`;
        }
        items.push(`<li>${inline(item, sourceCount, upload)}</li>`);
      }
      const tag = ordered ? 'ol' : 'ul';
      html.push(`<${tag}>${items.join('')}</${tag}>`);
      continue;
    }

    // Setext heading: `Installation` with `---` or `===` underneath it. Without
    // this rule the underline landed in the paragraph as literal text
    // (`<p>Installation<br />---<br />…</p>`) and the chunker lost the section
    // boundary — and with it the heading and the deeplink of everything below.
    // It sits here, after the list, table and quote branches, so that `- item`
    // followed by `---` stays a list and a table separator row stays a table.
    // `---` maps to h3 and `===` to h2, the same levels `##` and `#` get.
    const underline = lines[i + 1] ?? '';
    if (SETEXT.test(underline)) {
      // On upload the levels are the real ones: `===` is h1, `---` is h2.
      const level = (underline.trim()[0] === '=' ? 2 : 3) - (upload ? 1 : 0);
      html.push(`<h${level}>${inline(line.trim(), sourceCount, upload)}</h${level}>`);
      i += 2;
      continue;
    }

    const paragraph = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^\s*(```|~~~|#{1,6}\s|>|[-*+]\s|\d+[.)]\s)/.test(lines[i]) &&
      !SETEXT.test(lines[i]) &&
      // A table right under a paragraph line starts there, as in GFM: without
      // this, "Intro:" followed by a table became one paragraph with the rows
      // as literal text joined by <br />.
      !(paragraph.length && startsTable(lines[i], lines[i + 1] ?? ''))
    ) {
      paragraph.push(lines[i++]);
    }
    // Safety net: if no branch takes this line, `i` still has to advance.
    // Otherwise a single line that falls through all the patterns is enough to
    // freeze the page — and that happens during streaming, so halfway through a
    // heading the model is still typing.
    if (paragraph.length === 0) paragraph.push(lines[i++]);
    html.push(`<p>${inline(paragraph.join('\n'), sourceCount, upload).replace(/\n/g, '<br />')}</p>`);
  }

  return html.join('\n');
}
