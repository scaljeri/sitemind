import * as cheerio from 'cheerio';
import { Text, type AnyNode, type Element } from 'domhandler';

export interface Block {
  /** Full heading path up to this block, e.g. ['Installation', 'Requirements']. */
  headingPath: string[];
  /** Nearest heading id, for a deeplink to #anchor. */
  anchor: string | null;
  text: string;
  /** Code keeps all whitespace, also when it is spread across chunks. */
  code?: boolean;
}

export interface ExtractedPage {
  url: string;
  title: string;
  description: string;
  language: string | null;
  blocks: Block[];
}

/** Never content: scripts, styling and decoration. */
const NOISE = [
  'script', 'style', 'noscript', 'template', 'svg', 'iframe', 'form',
  // Head elements that a body can carry as well. Parsed inside `<body>` a
  // `<title>` stays an element in place, so `<title>Inner Title</title>` in an
  // uploaded fragment landed in the chunk text — and, read document-wide, was
  // glued onto the declared title too. See `headTitle`.
  'title', 'meta', 'link', 'base',
  '[aria-hidden="true"]', '.skip-link', '.cookie', '.cookie-banner', '.advertisement',
].join(',');

/**
 * Site-wide framing. Only thrown away outside `article`/`main`: a `<header>`
 * inside an article contains exactly the title and the intro.
 */
/**
 * Site furniture that may always go, also inside `<main>`. That distinction is
 * not cosmetic: if the left-hand menu sits inside `main` — and `main` is then
 * the root — the old filter removed nothing, and every page got a chunk that
 * consisted only of menu labels. On a site with "Plugins" in the menu that
 * yields sixty chunks containing the word without saying anything about it;
 * in the top-K those crowd out the one chunk that has the answer.
 */
const CHROME_ALWAYS = [
  'nav', 'footer',
  '[role="navigation"]', '[role="contentinfo"]', '[role="search"]',
  '.sidebar', '.toc', '.breadcrumb', '.breadcrumbs',
].join(',');

/**
 * These two are ambiguous: outside the content it is furniture, inside the
 * content it is often text instead — an `<aside>` on documentation sites is a
 * warning or a tip, and that belongs in the index.
 */
const CHROME_OUTSIDE_CONTENT = ['header', 'aside', '[role="banner"]'].join(',');

/**
 * A content container that sits *inside* the root marks "deeper than the
 * content root", and that is what makes a `<header>` or an `<aside>` text
 * instead of furniture.
 *
 * The old test was `parents('article,main').length === 0`, and on the upload
 * path that is never true: `itemAsDocument` wraps every body in `<main>`, and
 * that same `<main>` becomes the root. So `header`, `aside` and
 * `[role="banner"]` were never removed while uploading is the only way content
 * enters this app. Measured with one Jira-shaped item (a `<div role="banner">`
 * menu bar plus an `<aside class="related">` link list above the real section):
 * three chunks, two of them pure furniture.
 */
const CONTENT_CONTAINERS = new Set(['article', 'main']);

/**
 * Which descendant of a heading may donate its id as the deeplink target.
 *
 * `$el.find('[id]')` took any descendant at all. Measured with
 * `<h2><a href="/elsewhere" id="nav-link-42">Requirements</a></h2>`: the
 * citation of that whole section pointed at the navigation link. An anchor is
 * an element that exists only to carry the id — a link with an `href` goes
 * somewhere and is therefore not one. Confluence's `<span id="…">` around the
 * heading text is, and has to keep working.
 */
const HEADING_ANCHOR_SHAPED = 'a[id]:not([href]), span[id]';

/** Inside a heading no link is rewritten; see the explanation at the rewriting. */
const HEADINGS = 'h1,h2,h3,h4,h5,h6';

const MAIN_CANDIDATES = ['main', 'article', '[role="main"]', '#content', '.content', '.markdown-body'];

/**
 * Elements where a line break belongs; see the explanation in `extractPage`.
 *
 * `th` and `td` are deliberately included. Without those two the cell text of
 * a table inside an `li` or `blockquote` stuck together into "NameStatus" —
 * the same bug as with cheerio's `.text()` on block children, and with that
 * the BM25 tokens of those cells no longer existed.
 */
const BLOCK_ELEMENTS =
  'p,div,li,tr,th,td,dd,dt,h1,h2,h3,h4,h5,h6,pre,blockquote,figcaption,summary,section,article';

/** Containers whose text we take as a whole; not their children a second time. */
const CONTAINERS = 'pre,table,blockquote,dd,dt,figcaption';

export class ExtractionError extends Error {}

// Limits apply before the expanding/padding: a small HTML body could otherwise
// produce many gigabytes of output via colspan. No silently truncated document.
const MAX_TABLE_COLUMNS = 256;
const MAX_TABLE_ROWS = 10_000;
const MAX_TABLE_CELLS = 100_000;
const MAX_TABLE_CHARS = 2_000_000;
const MAX_EXTRACTED_CHARS = 8_000_000;

/**
 * A whitespace run that contains a line break becomes that one line break.
 *
 * Written as `\s+` plus a check rather than the regex `\s*\n\s*`: that tried the
 * leading `\s*` from every position of a run without a line break, which is
 * quadratic — 20,000 em spaces in one paragraph took 4 s. `[ \t]+` has already
 * been folded by then, so only the other `\s` characters could still form such
 * a run, and those come straight from the uploaded body.
 */
function squash(text: string): string {
  // `\u00A0` as an escape, not the literal character: the literal was once
  // normalised into a plain space by an edit, after which this replace did
  // nothing and `&nbsp;` survived into chunks, FTS and the embedding.
  return text.replace(/\u00A0/g, ' ').replace(/[ \t]+/g, ' ')
    .replace(/\s+/g, (run) => (run.includes('\n') ? '\n' : run)).trim();
}

/**
 * The longest fence we are willing to write.
 *
 * The fence is not free: `splitOversized` subtracts it twice from the chunk
 * limit to work out how much code fits in a piece. Measured with a run of 700
 * backticks (a Jira comment in which someone held the key down) at
 * `targetChars: 1400`: the fence became 701 long, `size` fell back to its floor
 * of 2, and one page produced 25,351 pieces and 200 chunks. A run that long is
 * not code anyway, so it gets shortened instead of fenced around.
 */
const MAX_FENCE_CHARS = 16;
/** Built from the constant, so the two cannot drift apart. */
const OVERLONG_RUN = new RegExp('`{' + MAX_FENCE_CHARS + ',}', 'g');

/** A fence that also safely encloses code with literal backticks in it. */
export function fenceCode(text: string): string {
  let longest = 2;
  for (const match of text.matchAll(/`+/g)) longest = Math.max(longest, match[0].length);
  if (longest >= MAX_FENCE_CHARS) {
    text = text.replace(OVERLONG_RUN, '`'.repeat(MAX_FENCE_CHARS - 1));
    longest = MAX_FENCE_CHARS - 1;
  }
  const fence = '`'.repeat(longest + 1);
  return `${fence}\n${text}\n${fence}`;
}

const isTag = (node: AnyNode, name: string): node is Element => node.type === 'tag' && node.tagName === name;

/**
 * What cheerio's `.text()` returns, without its recursion.
 *
 * `.text()` is domutils' `textContent`, which calls itself once per level of
 * nesting. An upload decides that depth: `'<b>'.repeat(3000)` in a 9 KB body
 * threw `RangeError: Maximum call stack size exceeded`, and that surfaced as an
 * internal error instead of as a reason. Whether it threw depended on the stack
 * of the thread it ran on, so the same item failed inline and succeeded in the
 * extraction worker. An explicit stack has no depth limit and gives the same
 * string: text nodes in document order, comments skipped, everything else
 * descended into.
 *
 * `skip` leaves out a descendant element with everything below it — what
 * `clone().find(sel).remove().end().text()` did, without the clone, which
 * recursed as well.
 */
export function textOf(nodes: AnyNode | readonly AnyNode[], skip?: (el: Element) => boolean): string {
  const out: string[] = [];
  const stack: AnyNode[] = Array.isArray(nodes) ? [...nodes].reverse() : [nodes as AnyNode];
  while (stack.length) {
    const node = stack.pop()!;
    if (node.type === 'text') { out.push(node.data); continue; }
    if (node.type === 'comment' || !('children' in node)) continue;
    if (skip && node.type === 'tag' && skip(node)) continue;
    for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]!);
  }
  return out.join('');
}

/**
 * Every element at or below a `<pre>`: its whitespace is content there.
 *
 * One pass, instead of a walk to the root per block element: with the nesting
 * depth decided by the upload, that walk was quadratic — 20,000 nested `<div>`s
 * are 20,000 walks of up to 20,000 steps.
 */
function elementsWithinPre($: cheerio.CheerioAPI): Set<AnyNode> {
  const within = new Set<AnyNode>();
  // Document order puts an outer `<pre>` first, so a nested one is already in
  // the set and is not walked a second time.
  for (const pre of $('pre').toArray()) {
    if (within.has(pre)) continue;
    for (const node of descendants(pre)) within.add(node);
  }
  return within;
}

/**
 * The rows of this table and not of a table nested in one of its cells, in
 * document order.
 *
 * A walk of our own instead of `$(table).find('tr')` plus a `closest('table')`
 * per row: `find()` with a context sorts its result with
 * `compareDocumentPosition`, and a `<tbody>` with 4000 rows is exactly the
 * thousands-of-direct-siblings case where that turns quadratic. Not descending
 * into a nested `<table>` is the same filter that `closest` was.
 */
function ownRows(table: Element): Element[] {
  const rows: Element[] = [];
  const stack: AnyNode[] = [...table.children].reverse();
  while (stack.length) {
    const node = stack.pop()!;
    if (node.type !== 'tag' || node.tagName === 'table') continue;
    if (node.tagName === 'tr') { rows.push(node); continue; }
    for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]!);
  }
  return rows;
}

/** Converts a <table> to Markdown so the LLM can still see the column relations. */
function tableToMarkdown($: cheerio.CheerioAPI, table: Element): string {
  const rows: string[][] = [];
  const sourceRows = ownRows(table);
  if (sourceRows.length > MAX_TABLE_ROWS) throw new ExtractionError('Table exceeds 10000 rows. Split the item into smaller documents.');
  const groups: (AnyNode | undefined)[] = sourceRows.map(tr => tr.parent ?? undefined);
  const groupEnd = new Map<AnyNode | undefined, number>();
  groups.forEach((group, i) => groupEnd.set(group, i));
  const carried = new Map<number, { until: number; text: string }>();
  let width = 0;
  let textChars = 0;
  const countText = (text: string) => {
    textChars += text.length;
    if (textChars > MAX_TABLE_CHARS) throw new ExtractionError('Table text exceeds 2000000 characters. Split the item into smaller documents.');
  };
  sourceRows.forEach((tr, rowIndex) => {
    const cells: string[] = [];
    for (const [column, cell] of carried) {
      if (cell.until < rowIndex) { carried.delete(column); continue; }
      cells[column] = cell.text;
      countText(cell.text);
    }
    let column = 0;
    // A plain filter instead of `$(tr).children('th,td')`: that runs the
    // selector engine and builds a Cheerio object for every row.
    for (const cell of tr.children) {
      if (!isTag(cell, 'th') && !isTag(cell, 'td')) continue;
      while (cells[column] !== undefined) column++;
      const span = Number($(cell).attr('colspan') ?? '1');
      const rawRows = Number($(cell).attr('rowspan') ?? '1');
      if (!Number.isSafeInteger(span) || span < 1 || column + span > MAX_TABLE_COLUMNS) {
        throw new ExtractionError('Invalid colspan or table exceeds 256 columns. Split or simplify the table.');
      }
      if (!Number.isSafeInteger(rawRows) || rawRows < 0 || rawRows > MAX_TABLE_ROWS) {
        throw new ExtractionError('Invalid rowspan or table exceeds 10000 rows. Split or simplify the table.');
      }
      // rowspan=0 applies until the end of the row group, never across tbody/thead.
      const remaining = groupEnd.get(groups[rowIndex])! - rowIndex + 1;
      const rowSpan = rawRows === 0 ? remaining : Math.min(rawRows, remaining);
      const text = squash(textOf(cell)).replace(/\|/g, '\\|').replace(/\n/g, ' ');
      for (let offset = 0; offset < span; offset++) {
        const at = column + offset;
        if (cells[at] !== undefined) throw new ExtractionError('Overlapping table spans. Simplify the table.');
        const value = offset === 0 ? text : '';
        cells[at] = value;
        countText(value);
        if (rowSpan > 1) carried.set(at, { until: rowIndex + rowSpan - 1, text: value });
      }
      column += span;
    }
    width = Math.max(width, cells.length);
    const expandedCells = width * (rows.length + 2);
    if (expandedCells > MAX_TABLE_CELLS || textChars + expandedCells * 6 > MAX_TABLE_CHARS) {
      throw new ExtractionError('Expanded table is too large. Split the item into smaller documents.');
    }
    rows.push(Array.from({ length: cells.length }, (_, i) => cells[i] ?? ''));
  });
  if (!rows.length) return '';

  const pad = (cells: string[]) => [...cells, ...Array(width - cells.length).fill('')];
  const [head, ...body] = rows as [string[], ...string[][]];
  const line = (cells: string[]) => `| ${pad(cells).join(' | ')} |`;
  return [line(head), `| ${Array(width).fill('---').join(' | ')} |`, ...body.map(line)].join('\n');
}

export interface HeadingState {
  /** Updated in place; the heading context is a path, not a copy. */
  headingPath: string[];
  anchor: string | null;
  anchorLevel: number;
}

/**
 * Processing one heading: where are we in the document, and where does a
 * citation point to?
 *
 * The heading path is truncated to `level - 1` and padded with empty levels, so
 * that a jump from h2 to h4 does not take over a heading from another branch.
 *
 * The anchor is the subtle half. Without an id of its own we keep the one of
 * the enclosing section: that brings the reader closer to the right spot than
 * the bare URL. But only from an enclosing section — a heading at the same or
 * a higher level starts something new, and used to inherit the anchor of its
 * sibling: a "Contact" chunk then linked to `#faq`.
 */
export function applyHeading(state: HeadingState, level: number, text: string, ownId: string | undefined): HeadingState {
  const { headingPath } = state;
  headingPath.length = Math.min(headingPath.length, level - 1);
  while (headingPath.length < level - 1) headingPath.push('');
  headingPath[level - 1] = text;
  if (ownId) return { headingPath, anchor: ownId, anchorLevel: level };
  if (level <= state.anchorLevel) return { headingPath, anchor: null, anchorLevel: 0 };
  return state;
}

/**
 * The members of the set that do not contain another member.
 *
 * `itemAsDocument` wraps every body in a `<main>`, so an html body that brings
 * its own `<main>` gives two, nested. `el.length === 1` then failed for `main`,
 * a lone `<article>` inside became the root instead, and every section next to
 * it — the Comments of a scraped page — was dropped without a word. The inner
 * one is the body's own statement of where its content is; the wrapper around
 * it adds nothing.
 */
export function innermost<T extends AnyNode>(set: cheerio.Cheerio<T>): cheerio.Cheerio<T> {
  if (set.length < 2) return set;
  const members = new Set<AnyNode>(set.toArray());
  const outer = new Set<AnyNode>();
  for (const el of members) {
    for (let n = el.parent; n; n = n.parent) {
      if (!members.has(n)) continue;
      // Everything above this one is outer as well, and marked by its own walk.
      outer.add(n);
      break;
    }
  }
  return set.filter((_, el) => !outer.has(el));
}

/** The node and everything below it, without recursion. */
function descendants(node: AnyNode): Set<AnyNode> {
  const seen = new Set<AnyNode>();
  const stack: AnyNode[] = [node];
  while (stack.length) {
    const next = stack.pop()!;
    seen.add(next);
    if ('children' in next) for (const child of next.children) stack.push(child);
  }
  return seen;
}

export interface ExtractOptions {
  /** See `chunk.stripTopLevelChrome` in the config; on unless said otherwise. */
  stripTopLevelChrome?: boolean;
}

export function extractPage(url: string, html: string, options: ExtractOptions = {}): ExtractedPage {
  const $ = cheerio.load(html);
  const language = $('html').attr('lang')?.split('-')[0] ?? null;
  // Only what sits in `<head>`. On the upload path that is exactly the
  // declared title, because `itemAsDocument` puts nothing else there; a
  // `<title>` or `<meta property="og:title">` inside the body is content of
  // the upload, and document-wide it beat the declaration — or, for
  // `<title>`, got glued onto it ("DeclaredInner Title").
  const metaTitle = squash($('head > meta[property="og:title"]').attr('content') ?? '');
  const headTitle = squash(textOf($('head > title').first().toArray()));
  const description = squash(
    $('head > meta[name="description"]').attr('content') ??
      $('head > meta[property="og:description"]').attr('content') ??
      '',
  );

  // First choose the main container, only then strip: on some sites the
  // content sits in an element that would otherwise already have been thrown
  // away. With several candidates (e.g. an overview with ten <article>s)
  // <body> is safer. Choose the candidate on content, not only on "there is
  // exactly one". An `<article class="teaser">` at the bottom of a page is
  // also one article: it hijacked the root, and then all that was left of a
  // whole manual was "See also: newsletter". Half of the body text is the
  // lower bound.
  const bodyLength = squash(textOf($('body').toArray())).length;
  const root =
    // Only `main` is narrowed: nested `<article>`s (a post with comment
    // articles inside it) still mean "no single article", as before.
    MAIN_CANDIDATES.map((sel) => (sel === 'main' ? innermost($(sel)) : $(sel))).find(
      (el) => el.length === 1 && (bodyLength === 0 || squash(textOf(el.toArray())).length >= bodyLength / 2),
    ) ?? $('body');

  /**
   * `find()` with a context sorts the result with `compareDocumentPosition`,
   * and that looks up, per node, its index in the parent's child list:
   * quadratic as soon as one element has thousands of direct children. Measured
   * on a flat page with 8000 paragraphs: 542 ms for `extractPage`, against
   * 77 ms with the same text in `<section>` groups. Isolated per call it was
   * 67 ms against 1 ms — also for a selector with zero matches, because the
   * cost sits in the sorting and not in the matching. This function did that
   * six times per page.
   *
   * `$(sel)` searches document-wide and does not sort; the filter keeps only
   * what falls inside the root.
   *
   * Membership is one set, filled in one pass, and not a walk to the root per
   * match: the nesting depth comes from the upload, and 20,000 nested `<div>`s
   * made that walk quadratic. No element is created after this point — the
   * rewriting below only adds text nodes — so the set stays valid.
   */
  const rootEl = root[0];
  const inRoot = rootEl ? descendants(rootEl) : null;
  const scopedFind = (sel: string): cheerio.Cheerio<Element> =>
    (inRoot ? $(sel).filter((_, el) => inRoot.has(el)) : root.find(sel)) as cheerio.Cheerio<Element>;

  scopedFind(NOISE).remove();
  scopedFind(CHROME_ALWAYS).remove();
  // The root *is* the content root; only a content container below it means
  // "inside the content". See the explanation at CONTENT_CONTAINERS for why the
  // old `parents('article,main')` test was dead on the upload path.
  const insideContent = (el: Element): boolean => {
    for (let n: AnyNode | null = el.parent; n && n !== rootEl; n = n.parent) {
      if (n.type !== 'tag') continue;
      if (CONTENT_CONTAINERS.has(n.tagName.toLowerCase()) || n.attribs?.role === 'main') return true;
    }
    return false;
  };
  if (options.stripTopLevelChrome !== false) {
    scopedFind(CHROME_OUTSIDE_CONTENT).filter((_, el) => !insideContent(el)).remove();
  }

  // Mark block boundaries as line breaks before walking. Cheerio's `.text()`
  // sticks block children together: `<li><div>Plugins</div><div>Manage the
  // plugins</div></li>` became "PluginsManage the plugins", and the keyword
  // that BM25 has to match on no longer existed. `squash` cleans the extra
  // line breaks up again, and `tableToMarkdown` turns them into spaces in cells.
  scopedFind('br').replaceWith('\n');
  //
  // Text nodes and a parent walk rather than `prepend('\n')` and
  // `parents('pre')`: a string argument runs the HTML fragment parser, twice per
  // block element, and `parents()` builds and sorts a Cheerio set. Together that
  // was a third of the extraction time on a 4000-row table.
  const preformatted = elementsWithinPre($);
  scopedFind(BLOCK_ELEMENTS).each((_, el) => {
    if (!preformatted.has(el)) $(el).prepend(new Text('\n')).append(new Text('\n'));
  });

  // `<title>` before the body's own `<h1>`. `itemAsDocument` puts the declared
  // title of the item there, and a declaration beats a guess: with the `<h1>`
  // first, a Jira export whose body opens with `<h1>Description</h1>` gave every
  // single ticket the page title "Description" — in the citation list, in the
  // FTS title column and in the embedding prefix. Without a declared title the
  // `<h1>` still wins, because then `<title>` is empty.
  const title = metaTitle || headTitle || squash(textOf(root.find('h1').first().toArray())) || url;

  // Keep the destination before `.text()` strips the HTML, so that the model
  // can carry the link over. The download script already makes relative hrefs
  // absolute; `new URL(..., url)` is a safety net here for providers that do
  // not. Absolute URLs are left untouched in substance.
  scopedFind('a[href]').each((_, el) => {
    const link = $(el);
    // Headings too, and not only code. The heading text is taken with
    // `squash($el.text())` *after* this rewriting, so
    // `<h2><a href="/elsewhere">Requirements</a></h2>` became the heading
    // "[Requirements](https://x.test/elsewhere)": the URL tokens landed in the
    // FTS heading column at weight 2.0 and in the embedding prefix, and the
    // citation showed them to the reader.
    if (link.parents(`pre,code,${HEADINGS}`).length) return;
    // The block markers have already been set above, so `link.text()` can
    // contain line breaks. A markdown link must not run across lines; then the
    // bracket notation appears literally in the answer. Happens with
    // Confluence "card" links and teaser blocks.
    const label = squash(textOf(el)).replace(/\s+/g, ' ');
    if (!label) return;
    const rawHref = link.attr('href')!;
    // A bare fragment link points at an anchor on the same page; for the
    // content that adds no external destination.
    if (rawHref.startsWith('#')) return;
    let target: URL;
    try { target = new URL(rawHref, url); } catch { return; }
    if (target.protocol !== 'http:' && target.protocol !== 'https:') return;
    // Parentheses must not close the Markdown link prematurely. Pipes
    // must also stay part of the URL inside a table.
    const href = (/^[a-z][a-z\d+.-]*:/i.test(rawHref) ? rawHref : target.href)
      .replace(/[()|]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
    link.text(`[${label.replace(/[\\[\]]/g, '\\$&')}](${href})`);
  });

  const blocks: Block[] = [];
  const headingPath: string[] = [];
  let anchor: string | null = null;
  /** At which heading level `anchor` was set; see the explanation at the headings. */
  let anchorLevel = 0;
  let extractedChars = 0;

  const push = (text: string, code = false) => {
    const clean = code ? text : squash(text);
    extractedChars += clean.length;
    if (extractedChars > MAX_EXTRACTED_CHARS) throw new ExtractionError('Extracted text exceeds 8000000 characters. Split the item into smaller documents.');
    if (clean) blocks.push({ headingPath: [...headingPath], anchor, text: clean, ...(code ? { code: true } : {}) });
  };

  // Walk in document order, including root text and inline elements.
  // A text buffer connects inline siblings without losing words or heading
  // context. The explicit stack prevents recursion on deeply nested exports.
  const boundaries = new Set((BLOCK_ELEMENTS + ',main,body,aside,header,ul,ol,dl,figure').split(','));
  const atomic = new Set((CONTAINERS + ',p,li').split(','));
  const stack: (AnyNode | null)[] = [...root.contents().toArray()].reverse();
  let inline = '';
  const flushInline = () => { push(inline); inline = ''; };
  while (stack.length) {
    const node = stack.pop();
    if (!node) { flushInline(); continue; }
    if (node.type === 'text') { inline += node.data; continue; }
    if (node.type !== 'tag') continue;
    const el = node;
    const tag = el.tagName.toLowerCase();
    const $el = $(el);
    if (boundaries.has(tag) || atomic.has(tag)) flushInline();

    if (/^h[1-6]$/.test(tag)) {
      const level = Number(tag[1]);
      const text = squash(textOf(el));
      if (!text) continue;
      const ownId = $el.attr('id') ?? $el.find(HEADING_ANCHOR_SHAPED).first().attr('id');
      const next = applyHeading({ headingPath, anchor, anchorLevel }, level, text, ownId);
      anchor = next.anchor;
      anchorLevel = next.anchorLevel;
      continue;
    }

    // A quote or list item with code, a table or a heading must not be
    // collapsed into one ordinary text: visit the children separately.
    //
    // Only `pre` used to be here. A table inside an `li` or `blockquote`
    // therefore went through `$el.text()` instead of through
    // `tableToMarkdown`: cells stuck together and the column relation
    // disappeared. And a heading inside such a container never reached
    // `headingPath`, because the heading handling above never got a chance —
    // Confluence panels regularly render as `blockquote`, so then the chunk
    // missed its heading context and its deeplink, and the heading exception
    // to the noise floor did not apply.
    if (tag !== 'table' && tag !== 'pre' && atomic.has(tag) && hasStructure(el)) {
      stack.push(null);
      for (let i = el.children.length - 1; i >= 0; i--) stack.push(el.children[i]!);
      continue;
    }
    if (tag === 'table') push(tableToMarkdown($, el));
    else if (tag === 'pre') {
      // An empty `<pre>` gave ```\n\n``` — seven characters that passed both
      // the `if (clean)` check and the length filter and thus ended up in the
      // chunk, the prompt and the embedding.
      const raw = textOf(el);
      if (raw.trim()) push(fenceCode(raw), true);
    }
    // Nested lists come by as their own <li>; here only the element's own text.
    else if (tag === 'li') {
      push(`- ${squash(textOf(el, (inner) => inner.tagName === 'ul' || inner.tagName === 'ol'))}`);
      const nested = $el.find('ul,ol').filter((_, list) => $(list).parents('li').first()[0] === el).toArray();
      stack.push(...nested.reverse());
    } else if (atomic.has(tag)) push(textOf(el));
    else {
      if (boundaries.has(tag)) stack.push(null);
      for (let i = el.children.length - 1; i >= 0; i--) stack.push(el.children[i]!);
    }
  }
  flushInline();

  return { url, title, description, language, blocks: blocks.filter((b) => b.text.length > 1) };
}

const STRUCTURE = new Set(['pre', 'table', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6']);

/**
 * Does this container hold code, a table or a heading somewhere below it? The
 * same question as `$el.find('pre,table,h1,…').length`, without the selector
 * engine and the document-order sort of a result that is only counted.
 */
function hasStructure(el: Element): boolean {
  const stack: AnyNode[] = [...el.children];
  while (stack.length) {
    const node = stack.pop()!;
    if (node.type !== 'tag') continue;
    if (STRUCTURE.has(node.tagName)) return true;
    // A loop and not a spread: a spread of a very wide element runs into the
    // argument limit of `push`.
    for (const child of node.children) stack.push(child);
  }
  return false;
}
