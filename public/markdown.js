/**
 * Kleine Markdown-renderer. Bewust minimaal en zonder dependencies: de LLM
 * produceert alleen alinea's, lijsten, code, tabellen en [n]-bronverwijzingen.
 * Alles wordt eerst ge-escaped, daarna pas opgemaakt — nooit HTML uit het model.
 */

const escapeHtml = (s) =>
  String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** [1] of [2][3] wordt een klikbaar chipje dat naar de bronkaart springt. */
function citations(html, sourceCount) {
  if (!sourceCount) return html;
  return html.replace(/\[(\d{1,2})\]/g, (match, num) => {
    const n = Number(num);
    if (n < 1 || n > sourceCount) return match;
    return `<a class="cite" href="#bron-${n}" data-cite="${n}">${n}</a>`;
  });
}

function emphasis(escaped) {
  return escaped
    .replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, '<strong>$2</strong>')
    .replace(/(^|[\s(])([*_])(?=\S)([^*_]*?\S)\2/g, '$1<em>$3</em>');
}

/** Opmaak + bronverwijzingen op een stuk platte tekst. */
function styleText(raw, sourceCount) {
  return citations(emphasis(escapeHtml(raw)), sourceCount);
}

const LINK = /(!?)\[([^\]]*)\]\((https?:\/\/[^)\s]+)(?:\s+"[^"]*")?\)/g;

/**
 * Verwerkt platte tekst, maar houdt link-URL's buiten de opmaak- en
 * citatiefases. Anders knipt een `[1]` of `__` binnen een URL dwars door het
 * href-attribuut dat we net gebouwd hebben.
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
 * Splitst eerst op inline-codespans en verwerkt elk segment apart: zo hoeven we
 * geen placeholders te gebruiken en blijven sterretjes binnen code onaangeroerd.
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
 * Hoeveel `>`-niveaus we nog als blockquote renderen.
 *
 * Elk niveau is een recursieve aanroep. Gemeten: 8000 geneste `>` gooit
 * `RangeError: Maximum call stack size exceeded` (500 en 2000 gaan goed). Een
 * klein model dat in een herhaallus `>>>>…` uitspuugt is precies dat geval, en
 * die fout sloopte in `finish()` de hele nabewerking. Voorbij deze diepte
 * rendert de inhoud als gewone tekst.
 */
const MAX_QUOTE_DIEPTE = 50;

export function renderMarkdown(markdown, sourceCount = 0, diepte = 0) {
  const lines = String(markdown ?? '').replace(/\r\n?/g, '\n').split('\n');
  const html = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (!line.trim()) {
      i += 1;
      continue;
    }

    // Codeblok — ook een nog niet afgesloten blok tijdens het streamen.
    if (/^\s*```/.test(line)) {
      const body = [];
      i += 1;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) body.push(lines[i++]);
      i += 1;
      html.push(`<pre><code>${escapeHtml(body.join('\n'))}</code></pre>`);
      continue;
    }

    // `\s*` moet hier staan omdat de alinea-lus hieronder koppen óók met `\s*`
    // uitsluit. Zonder dat is "  ## Kop" geen kop én geen alinea: `i` schuift
    // niet op en de renderer draait vast op de hoofdthread. `[\s\S]` in plaats
    // van `.` omdat U+2028 een regeleinde is voor `.` maar niet voor split('\n').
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
      const inhoud = body.join('\n');
      html.push(
        diepte >= MAX_QUOTE_DIEPTE
          ? `<blockquote><p>${escapeHtml(inhoud)}</p></blockquote>`
          : `<blockquote>${renderMarkdown(inhoud, sourceCount, diepte + 1)}</blockquote>`,
      );
      continue;
    }

    // Tabel: kopregel + scheidingsregel + rijen. De scheidingsregel moet zelf
    // ook een `|` bevatten, anders leest een `---` onder een gewone alinea met
    // een pijp erin als tabel in plaats van als scheidingslijn.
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
      // Wisselt het opsommingsteken van soort, dan begint een nieuwe lijst.
      while (i < lines.length && bullet.test(lines[i]) && /^\s*\d/.test(lines[i]) === ordered) {
        let item = lines[i++].replace(bullet, '');
        // Doorlopende regels die bij hetzelfde opsommingsitem horen.
        while (i < lines.length && lines[i].trim() && !bullet.test(lines[i]) && /^\s{2,}/.test(lines[i])) {
          item += ` ${lines[i++].trim()}`;
        }
        items.push(`<li>${inline(item, sourceCount)}</li>`);
      }
      const tag = ordered ? 'ol' : 'ul';
      html.push(`<${tag}>${items.join('')}</${tag}>`);
      continue;
    }

    const paragraph = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^\s*(```|#{1,6}\s|>|[-*+]\s|\d+[.)]\s)/.test(lines[i])
    ) {
      paragraph.push(lines[i++]);
    }
    // Vangnet: pakt geen enkele tak deze regel, dan moet `i` alsnog opschuiven.
    // Anders is één regel die door alle patronen valt genoeg om de pagina te
    // laten bevriezen — en dat gebeurt tijdens het streamen, dus halverwege een
    // kop die het model nog aan het typen is.
    if (paragraph.length === 0) paragraph.push(lines[i++]);
    html.push(`<p>${inline(paragraph.join('\n'), sourceCount).replace(/\n/g, '<br />')}</p>`);
  }

  return html.join('\n');
}
