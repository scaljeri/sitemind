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
  return escaped
    .replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[\s(])([*_])(?=\S)([^*_]*?\S)\2/g, '$1<em>$3</em>');
}

/** Formatting + citations on a piece of plain text. */
function styleText(raw, sourceCount) {
  return citations(emphasis(escapeHtml(raw)), sourceCount);
}

const LINK = /(!?)\[([^\]]*)\]\((https?:\/\/[^)\s]+)(?:\s+"[^"]*")?\)/g;

/**
 * Processes plain text, but keeps link URLs out of the formatting and citation
 * phases. Otherwise a `[1]` or `__` inside a URL cuts straight through the
 * href attribute we have just built.
 */
function renderText(raw, sourceCount) {
  const out = [];
  let last = 0;
  LINK.lastIndex = 0;
  for (let m = LINK.exec(raw); m !== null; m = LINK.exec(raw)) {
    out.push(styleText(raw.slice(last, m.index), sourceCount));
    const label = styleText(m[2], sourceCount);
    out.push(
      m[1] === '!'
        ? `<em>${label}</em>`
        : `<a href="${escapeHtml(m[3])}" target="_blank" rel="noopener">${label}</a>`,
    );
    last = m.index + m[0].length;
  }
  out.push(styleText(raw.slice(last), sourceCount));
  return out.join('');
}

/**
 * Splits on inline code spans first and processes each segment separately: that
 * way we need no placeholders and asterisks inside code stay untouched.
 */
function inline(text, sourceCount) {
  return String(text)
    .split(/(`[^`]+`)/g)
    .map((part) => {
      if (part.length > 2 && part.startsWith('`') && part.endsWith('`')) {
        return `<code>${escapeHtml(part.slice(1, -1))}</code>`;
      }
      return renderText(part, sourceCount);
    })
    .join('');
}

function tableRow(line) {
  return line
    .trim()
    .replace(/^\||\|$/g, '')
    .split('|')
    .map((c) => c.trim());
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

export function renderMarkdown(markdown, sourceCount = 0, depth = 0) {
  const lines = String(markdown ?? '').replace(/\r\n?/g, '\n').split('\n');
  const html = [];
  let i = 0;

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
    if (/^\s*```/.test(line)) {
      let end = i + 1;
      while (end < lines.length && !/^\s*```\s*$/.test(lines[end])) end += 1;
      if (end < lines.length) {
        html.push(`<pre><code>${escapeHtml(lines.slice(i + 1, end).join('\n'))}</code></pre>`);
        i = end + 1;
        continue;
      }
      html.push(`<p>${inline(line.trim(), sourceCount)}</p>`);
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
      const level = Math.min(6, Math.max(2, heading[1].length + 1));
      html.push(`<h${level}>${inline(heading[2], sourceCount)}</h${level}>`);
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
          : `<blockquote>${renderMarkdown(content, sourceCount, depth + 1)}</blockquote>`,
      );
      continue;
    }

    // Table: header row + separator row + rows. The separator row must itself
    // contain a `|` as well, otherwise a `---` under an ordinary paragraph with
    // a pipe in it reads as a table instead of as a horizontal rule.
    const separator = lines[i + 1] ?? '';
    if (line.includes('|') && separator.includes('|') && /^\s*\|?[\s:|-]*-[\s:|-]*$/.test(separator)) {
      const head = tableRow(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].includes('|')) rows.push(tableRow(lines[i++]));
      const th = head.map((c) => `<th>${inline(c, sourceCount)}</th>`).join('');
      const body = rows
        .map((r) => `<tr>${r.map((c) => `<td>${inline(c, sourceCount)}</td>`).join('')}</tr>`)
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
        items.push(`<li>${inline(item, sourceCount)}</li>`);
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
      const level = underline.trim()[0] === '=' ? 2 : 3;
      html.push(`<h${level}>${inline(line.trim(), sourceCount)}</h${level}>`);
      i += 2;
      continue;
    }

    const paragraph = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^\s*(```|#{1,6}\s|>|[-*+]\s|\d+[.)]\s)/.test(lines[i]) &&
      !SETEXT.test(lines[i])
    ) {
      paragraph.push(lines[i++]);
    }
    // Safety net: if no branch takes this line, `i` still has to advance.
    // Otherwise a single line that falls through all the patterns is enough to
    // freeze the page — and that happens during streaming, so halfway through a
    // heading the model is still typing.
    if (paragraph.length === 0) paragraph.push(lines[i++]);
    html.push(`<p>${inline(paragraph.join('\n'), sourceCount).replace(/\n/g, '<br />')}</p>`);
  }

  return html.join('\n');
}
