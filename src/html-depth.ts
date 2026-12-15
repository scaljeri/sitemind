/**
 * Bounding the nesting depth of an uploaded HTML body before parse5 sees it.
 *
 * parse5's tree builder answers "is there a `<p>` in button scope?" for every
 * block start tag, and "is there an `<li>` to close?" for every list item, by
 * walking its stack of open elements from the top down to a scope boundary. A
 * `<div>` is no boundary, so 20,000 nested `<div>`s are 20,000 walks of up to
 * 20,000 steps: ~12 s on a Raspberry Pi 5, and 4,000 nested list items already 7 s. The
 * upload decides that depth, so one item could occupy an extraction worker for
 * minutes.
 *
 * A hard limit that rejects the item was tried and rejected: an estimate made
 * before parsing counted the thousand unclosed `<p>`s of an old page as a
 * thousand levels, while the parser closes each one at the next. So this is a
 * small model of the tree builder instead — the rules that decide whether a
 * start tag nests or closes something (`p` in button scope, `li`/`dd`/`dt`,
 * headings, table sections and cells, `option`, `select`, `form`, `a`, `nobr`,
 * `button`, void and raw-text elements, foreign content) — and it acts only
 * when that model sees more than `TRIGGER_DEPTH` open elements. Every normal
 * document is returned as the same string, untouched.
 *
 * Past the trigger, the start tags that would open an element at
 * `KEEP_DEPTH` or deeper are taken out, together with the end tags that close
 * them: the text stays, the meaningless nesting goes. A block element leaves a
 * line break behind so that its lines do not run together; an inline one leaves
 * nothing, so that a word is not split. Browsers do something of the same kind
 * (Blink attaches elements past depth 512 to the element at that depth). What
 * is lost there is structure only a machine writes: a heading, a table or a
 * `<pre>` deeper than `KEEP_DEPTH` becomes plain lines (a heading's text then
 * counts as body text), a link keeps its text but not its URL, and a
 * `<template>`, `<svg>` or `aria-hidden` element that deep no longer hides its
 * text.
 *
 * The model errs towards closing: where a rule is simplified it counts fewer
 * levels than parse5 builds (a table cell without `<tr>` gets no implied
 * parents here), which still bounds the parse. It is not exact the other way
 * either — template modes and the corners of the adoption agency are
 * approximate — but measured against parse5's own stack on 9,184 generated
 * documents (random tag soup, structured pages, crafted edge cases) it never
 * counted more than 3.0 times as deep, and on every document the suite
 * extracts it counted no deeper at all; no realistic document gets near the
 * trigger without nesting that deep for real.
 *
 * Depth is not parse5's only cost that the upload decides. Its list of active
 * formatting elements is rebuilt ("reconstructed") inside every block that
 * follows one that closed them: `<p><b id=0>…<b id=899>a</p>` and then six
 * hundred `<p>x</p>` made parse5 create 540,000 `<b>`s — 13.9 KB of body,
 * 2.7 s and 1.3 GB — at a depth of 900, below the trigger. Its "Noah's Ark"
 * keeps at most three entries with the same tag and attributes, so unique
 * attributes defeat it, and even without them fourteen formatting tags times
 * three is a factor of forty-two per paragraph. So the model keeps that list
 * as well (`Formatting`) and counts what parse5 would reconstruct. Past a
 * budget that grows with the number of start tags (`reconstructionBudget`),
 * an entry that would be reconstructed once more has its start tag — and the
 * end tag that closes it — taken out of the document instead, text kept in
 * place. A formatting tag carries no line break, so the extracted text stays
 * the same; what is lost is the formatting element itself (a link's URL, the
 * `<code>` around a link, a class or `aria-hidden` on it). Below the budget
 * the document is returned untouched.
 */

/** Past this many open elements the document is treated as pathological. */
export const TRIGGER_DEPTH = 1000;
/** How deep a flattened document still nests. parse5's cost per tag grows with it. */
export const KEEP_DEPTH = 128;

/**
 * How many formatting elements parse5 may reconstruct before the model takes
 * any out: a fixed floor plus two per start tag, so a long page with one
 * `<b>` left open in every paragraph never comes near it, and parse5 builds
 * at most about three times the elements the document spells out.
 */
export function reconstructionBudget(startTags: number): number {
  return 50_000 + 2 * startTags;
}

type Ns = 'h' | 's' | 'm';

const VOID = new Set(['area', 'base', 'basefont', 'bgsound', 'br', 'col', 'embed', 'frame', 'hr', 'image', 'img',
  'input', 'keygen', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
/** Their content is text up to the matching end tag; `plaintext` has no end. */
const RAW_TEXT = new Set(['script', 'style', 'xmp', 'iframe', 'noembed', 'noframes', 'noscript', 'textarea', 'title']);
const CLOSES_P = new Set(['address', 'article', 'aside', 'blockquote', 'center', 'details', 'dialog', 'dir', 'div',
  'dl', 'fieldset', 'figcaption', 'figure', 'footer', 'header', 'hgroup', 'main', 'menu', 'nav', 'ol', 'p', 'search',
  'section', 'summary', 'ul', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'pre', 'listing', 'form', 'plaintext', 'li', 'dd',
  'dt', 'table', 'xmp', 'hr']);
const HEADINGS = ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'];
const FORMATTING = new Set(['a', 'b', 'big', 'code', 'em', 'font', 'i', 'nobr', 's', 'small', 'strike', 'strong', 'tt', 'u']);
/** End tags that close their element when it is in scope, whatever is above it. */
const BLOCK_END = new Set(['address', 'article', 'aside', 'blockquote', 'button', 'center', 'details', 'dialog', 'dir',
  'div', 'dl', 'fieldset', 'figcaption', 'figure', 'footer', 'header', 'hgroup', 'listing', 'main', 'menu', 'nav', 'ol',
  'pre', 'search', 'section', 'summary', 'ul', 'applet', 'marquee', 'object']);
const TABLE_PARTS = new Set(['caption', 'col', 'colgroup', 'tbody', 'tfoot', 'thead', 'tr', 'td', 'th']);
/** In a select inside a table, these tags close the select. */
const SELECT_IN_TABLE_BREAKERS = new Set(['caption', 'table', 'tbody', 'tfoot', 'thead', 'tr', 'td', 'th']);
const SECTIONS = ['tbody', 'thead', 'tfoot'];
const IMPLIED_END = new Set(['dd', 'dt', 'li', 'optgroup', 'option', 'p', 'rb', 'rp', 'rt', 'rtc']);
const SPECIAL_HTML = new Set(['address', 'applet', 'area', 'article', 'aside', 'base', 'basefont', 'bgsound',
  'blockquote', 'body', 'br', 'button', 'caption', 'center', 'col', 'colgroup', 'dd', 'details', 'dir', 'div', 'dl',
  'dt', 'embed', 'fieldset', 'figcaption', 'figure', 'footer', 'form', 'frame', 'frameset', 'h1', 'h2', 'h3', 'h4',
  'h5', 'h6', 'head', 'header', 'hgroup', 'hr', 'html', 'iframe', 'img', 'input', 'keygen', 'li', 'link', 'listing',
  'main', 'marquee', 'menu', 'meta', 'nav', 'noembed', 'noframes', 'noscript', 'object', 'ol', 'p', 'param',
  'plaintext', 'pre', 'script', 'search', 'section', 'select', 'source', 'style', 'summary', 'table', 'tbody', 'td',
  'template', 'textarea', 'tfoot', 'th', 'thead', 'title', 'tr', 'track', 'ul', 'wbr', 'xmp']);
const SCOPE_HTML = new Set(['applet', 'caption', 'html', 'marquee', 'object', 'table', 'td', 'template', 'th']);
const INTEGRATION_SVG = new Set(['foreignobject', 'desc', 'title']);
const INTEGRATION_MATH = new Set(['mi', 'mo', 'mn', 'ms', 'mtext', 'annotation-xml']);
const MARKERS = new Set(['applet', 'object', 'marquee', 'td', 'th', 'caption', 'template']);
/** Start tags that leave foreign content. */
const BREAKOUT = new Set(['b', 'big', 'blockquote', 'body', 'br', 'center', 'code', 'dd', 'div', 'dl', 'dt', 'em',
  'embed', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'head', 'hr', 'i', 'img', 'li', 'listing', 'menu', 'meta', 'nobr', 'ol',
  'p', 'pre', 'ruby', 's', 'small', 'span', 'strong', 'strike', 'sub', 'sup', 'table', 'tt', 'u', 'ul', 'var']);
/** Removed elements that separate lines leave a line break; see the top of the file. */
const BLOCKISH = new Set([...CLOSES_P, ...TABLE_PARTS, 'table', 'li', 'dd', 'dt', 'br', 'option', 'optgroup', 'select',
  'template', 'svg', 'math', 'button', 'object', 'applet', 'marquee', 'frameset']);

/**
 * Start tags before which parse5 does not reconstruct the active formatting
 * elements: blocks (but `xmp`), table parts, head and raw-text elements. The
 * rest — inline elements, formatting, void inline ones, `select`, `svg` —
 * reconstruct first, and so does text.
 */
const NO_RECONSTRUCT = new Set([...CLOSES_P, 'table', 'caption', 'col', 'colgroup', 'tbody', 'td', 'tfoot', 'th',
  'thead', 'tr', 'html', 'body', 'head', 'frameset', 'frame', 'textarea', 'iframe', 'noembed', 'noframes', 'noscript',
  'title', 'script', 'style', 'meta', 'link', 'base', 'basefont', 'bgsound', 'template', 'plaintext']);
NO_RECONSTRUCT.delete('xmp');
/** Whitespace-only text there is inserted in place, not after a reconstruction. */
const TABLE_CONTEXT = new Set(['table', 'tbody', 'thead', 'tfoot', 'tr']);

/** Start tags after which a `<frameset>` no longer replaces the body. */
const FRAMESET_SPOILERS = new Set(['applet', 'area', 'br', 'embed', 'img', 'keygen', 'wbr', 'input', 'hr', 'li', 'dd',
  'dt', 'listing', 'pre', 'button', 'marquee', 'object', 'table', 'textarea', 'xmp', 'iframe', 'select']);

interface Entry { name: string; ns: Ns; alive: boolean; tabular?: boolean }

const isSpecial = (e: Entry): boolean =>
  e.ns === 'h' ? SPECIAL_HTML.has(e.name) : e.ns === 's' ? INTEGRATION_SVG.has(e.name) : INTEGRATION_MATH.has(e.name);

/** The kinds of boundary an element can be, as bits; see `kindsOf`. */
const KIND = {
  scope: 1, list: 2, button: 4, table: 8, html: 16, special: 32, specialLi: 64, specialDd: 128, marker: 256,
  integration: 512,
} as const;
type Kind = keyof typeof KIND;
const KIND_NAMES = Object.keys(KIND) as Kind[];
const KIND_INDEX = Object.fromEntries(KIND_NAMES.map((k, i) => [k, i])) as Record<Kind, number>;

const kindCache: Record<Ns, Map<string, number>> = { h: new Map(), s: new Map(), m: new Map() };

/** Which boundary stacks an element goes on; computed once per name. */
function kindsOf(name: string, ns: Ns): number {
  const cached = kindCache[ns].get(name);
  if (cached !== undefined) return cached;
  const html = ns === 'h';
  const integration = ns === 's' ? INTEGRATION_SVG.has(name) : ns === 'm' && INTEGRATION_MATH.has(name);
  const scoping = html ? SCOPE_HTML.has(name) : integration && name !== 'annotation-xml';
  const special = html ? SPECIAL_HTML.has(name) : integration;
  let bits = 0;
  if (scoping) bits |= KIND.scope;
  if (scoping || (html && (name === 'ol' || name === 'ul'))) bits |= KIND.list;
  if (scoping || (html && name === 'button')) bits |= KIND.button;
  if (html && (name === 'html' || name === 'table' || name === 'template')) bits |= KIND.table;
  if (html) bits |= KIND.html;
  if (special) {
    bits |= KIND.special;
    if (!html || !['address', 'div', 'p', 'li'].includes(name)) bits |= KIND.specialLi;
    if (!html || !['address', 'div', 'p', 'dd', 'dt'].includes(name)) bits |= KIND.specialDd;
  }
  if (html && MARKERS.has(name)) bits |= KIND.marker;
  if (integration) bits |= KIND.integration;
  kindCache[ns].set(name, bits);
  return bits;
}

/**
 * The stack of open elements, with every scope question answered in constant
 * time: per name, and per kind of boundary, a stack of the positions where one
 * is open. A position is only ever removed from the top (a pop) or marked dead
 * (`</form>` and the adoption agency take elements out of the middle); dead
 * ones are skipped lazily, so the whole run stays linear.
 *
 * The top entry is always alive: a dead one there is popped at once. Without
 * that, `current()` walked down over every dead entry for every tag, and
 * `'<form></form>'.repeat(80000)` — a 1 MB body — took 89 s in the model
 * alone, 3.4 s at 20,000.
 */
class Model {
  readonly entries: Entry[] = [];
  depth = 0;
  private readonly byName: Record<Ns, Map<string, number[]>> = { h: new Map(), s: new Map(), m: new Map() };
  private readonly bounds: number[][] = KIND_NAMES.map(() => []);
  /**
   * Skip pointers over dead runs in the middle, for `nextAlive`: from a dead
   * position, a later position with only dead ones in between, valid while
   * the entry just below the target has not been popped and pushed again
   * since (`born` against `skipAt`, on one clock).
   */
  private readonly skip: number[] = [];
  private readonly skipAt: number[] = [];
  private readonly born: number[] = [];
  private clock = 0;
  formOpen = false;
  /** parse5's "frameset-ok": until text or one of `FRAMESET_SPOILERS`, a `<frameset>` replaces the body. */
  framesetOk = true;
  /** A frameset document: only nested framesets open anything. */
  frameset = false;

  private top(list: number[] | undefined): number {
    if (!list) return -1;
    while (list.length && !this.entries[list[list.length - 1]!]!.alive) list.pop();
    return list.length ? list[list.length - 1]! : -1;
  }

  private topKind(kind: Kind): number { return this.top(this.bounds[KIND_INDEX[kind]]); }

  topOf(name: string, ns: Ns = 'h'): number { return this.top(this.byName[ns].get(name)); }

  /** The top is always alive; see the class comment. */
  current(): Entry | undefined {
    return this.entries[this.entries.length - 1];
  }

  isCurrent(name: string, ns: Ns = 'h'): boolean {
    const c = this.current();
    return c !== undefined && c.name === name && c.ns === ns;
  }

  push(name: string, ns: Ns): void {
    const at = this.entries.length;
    this.entries.push({ name, ns, alive: true });
    this.born[at] = ++this.clock;
    this.skip[at] = -1;
    this.depth++;
    let list = this.byName[ns].get(name);
    if (!list) this.byName[ns].set(name, (list = []));
    list.push(at);
    const bits = kindsOf(name, ns);
    for (let k = 0; k < this.bounds.length; k++) if (bits & (1 << k)) this.bounds[k]!.push(at);
  }

  /** Pops until the element at `index` is gone, and any dead ones it uncovers. */
  popTo(index: number): void {
    while (this.entries.length > index || (this.entries.length && !this.entries[this.entries.length - 1]!.alive)) {
      const at = this.entries.length - 1;
      const e = this.entries.pop()!;
      if (e.alive) this.depth--;
      // Positions only grow up a list, so a popped one is its list's last —
      // unless `top` already dropped it as dead.
      const list = this.byName[e.ns].get(e.name)!;
      if (list[list.length - 1] === at) list.pop();
    }
    const length = this.entries.length;
    for (const list of this.bounds) while (list.length && list[list.length - 1]! >= length) list.pop();
  }

  pop(): void {
    if (this.entries.length) this.popTo(this.entries.length - 1);
  }

  /** Takes one element out of the middle (`</form>`, the adoption agency). */
  remove(index: number): void {
    const e = this.entries[index];
    if (!e || !e.alive) return;
    e.alive = false;
    this.depth--;
    this.skip[index] = index + 1;
    this.skipAt[index] = this.clock;
    if (index === this.entries.length - 1) this.popTo(index);
  }

  /**
   * The first live position above `index`, or the stack's length. Dead runs
   * are jumped over with path compression, so walking the same removed
   * stretch again (every `</b>` of a nested `<b><b><b>…` does) costs nothing.
   */
  nextAlive(index: number): number {
    const path: number[] = [];
    let j = index + 1;
    while (j < this.entries.length && !this.entries[j]!.alive) {
      path.push(j);
      const k = this.skip[j]!;
      const valid = k > j + 1 && k - 1 < this.entries.length && this.born[k - 1]! <= this.skipAt[j]!;
      j = valid ? k : j + 1;
    }
    for (const p of path) { this.skip[p] = j; this.skipAt[p] = this.clock; }
    return j;
  }

  inScope(name: string, kind: 'scope' | 'list' | 'button' | 'table' = 'scope'): number {
    const at = this.topOf(name);
    // The element may be a boundary itself: its own test comes first.
    return at >= 0 && at >= this.topKind(kind) ? at : -1;
  }

  /** The current node is foreign and not a point where HTML comes back. */
  inForeign(): boolean {
    const c = this.current();
    if (!c || c.ns === 'h') return false;
    return !(c.ns === 's' ? INTEGRATION_SVG.has(c.name) : INTEGRATION_MATH.has(c.name));
  }

  topHtml(): number { return this.topKind('html'); }
  topSpecial(kind: 'special' | 'specialLi' | 'specialDd' = 'special'): number { return this.topKind(kind); }
  topMarker(): number { return this.topKind('marker'); }

  /** No scope boundary above position `at`, so what sits there is in scope. */
  inScopeAt(at: number): boolean { return at >= this.topKind('scope'); }
}

/**
 * An entry of parse5's list of active formatting elements. `anchor` decides
 * whether it is open: a formatting element the model pushed is its own anchor;
 * one parse5 would reconstruct or clone does not exist in the model (the depth
 * count stays what it was), so it is anchored to the element that was on top
 * when it was made, and closes when that one does. `origin` is the start tag
 * it came from, which is what goes when it is dropped.
 */
interface Afe { origin: number; name: string; key: string; anchor: Entry | null; at: number; marker: boolean; gone: boolean }

/**
 * parse5's list of active formatting elements, as far as its cost goes; see
 * the top of the file. Entries are deleted lazily (`gone`) and the list is
 * compacted when they are the majority, so every operation stays amortised
 * constant except a reconstruction, which costs what parse5's does.
 */
class Formatting {
  private list: Afe[] = [];
  private readonly segments: { marker: Afe | null; byKey: Map<string, Afe[]>; byName: Map<string, Afe[]> }[] =
    [{ marker: null, byKey: new Map(), byName: new Map() }];
  private goneCount = 0;
  private cost = 0;
  /** Start tags to take out: their entries would have been reconstructed past the budget. */
  readonly dropAt = new Set<number>();

  constructor(private readonly model: Model, private readonly budget: number) {}

  private isOpen(e: Afe): boolean {
    const a = e.anchor;
    return a === null || (this.model.entries[e.at] === a && a.alive);
  }

  private forget(e: Afe): void {
    if (e.gone) return;
    e.gone = true;
    this.goneCount++;
  }

  /** A marker whose element has closed takes everything after it along. */
  private settle(): void {
    for (;;) {
      const segment = this.segments[this.segments.length - 1]!;
      if (!segment.marker || this.isOpen(segment.marker)) return;
      for (;;) {
        const e = this.list.pop()!;
        if (e.gone) this.goneCount--;
        if (e === segment.marker) break;
      }
      this.segments.pop();
    }
  }

  private segment() {
    this.settle();
    return this.segments[this.segments.length - 1]!;
  }

  marker(entry: Entry, at: number): void {
    this.settle();
    const marker: Afe = { origin: -1, name: '', key: '', anchor: entry, at, marker: true, gone: false };
    this.list.push(marker);
    this.segments.push({ marker, byKey: new Map(), byName: new Map() });
  }

  /** A formatting element was pushed; parse5's Noah's Ark keeps three alike. */
  add(origin: number, name: string, key: string, entry: Entry, at: number): void {
    const segment = this.segment();
    let alike = segment.byKey.get(key);
    if (!alike) segment.byKey.set(key, (alike = []));
    for (let k = alike.length - 1; k >= 0; k--) if (alike[k]!.gone) alike.splice(k, 1);
    if (alike.length >= 3) this.forget(alike.shift()!);
    const e: Afe = { origin, name, key, anchor: entry, at, marker: false, gone: false };
    alike.push(e);
    let named = segment.byName.get(name);
    if (!named) segment.byName.set(name, (named = []));
    named.push(e);
    this.list.push(e);
  }

  /** The last entry with this tag name after the last marker. */
  private lastNamed(name: string): Afe | undefined {
    const named = this.segment().byName.get(name);
    while (named?.length && named[named.length - 1]!.gone) named.pop();
    return named?.[named.length - 1];
  }

  /** `<a>` and `<nobr>` close an earlier one first, and it leaves the list. */
  drop(name: string): void {
    const e = this.lastNamed(name);
    if (e) this.forget(e);
  }

  /**
   * An end tag ran the adoption agency. With a furthest block, parse5 keeps a
   * clone in the list, inside that block; otherwise the entry leaves.
   */
  closed(name: string, block: number | false): void {
    const e = this.lastNamed(name);
    if (!e) return;
    // Open but behind a scope boundary (`<b><table></b>`): parse5 ignores the
    // end tag, and the entry is reconstructed after the table as before.
    if (this.isOpen(e) && !this.model.inScopeAt(e.at)) return;
    if (block !== false) { e.anchor = this.model.entries[block] ?? null; e.at = block; }
    else this.forget(e);
  }

  /** What parse5 does before text and inline start tags. */
  reconstruct(): void {
    this.settle();
    const pending: Afe[] = [];
    for (let j = this.list.length - 1; j >= 0; j--) {
      const e = this.list[j]!;
      if (e.gone) continue;
      if (e.marker || this.isOpen(e)) break;
      // Taken out of the middle of the stack (the adoption agency): parse5
      // takes it out of this list as well.
      if (e.anchor && !e.anchor.alive) { this.forget(e); continue; }
      pending.push(e);
    }
    if (pending.length) {
      const at = this.model.entries.length - 1;
      const anchor = this.model.entries[at] ?? null;
      for (let k = pending.length - 1; k >= 0; k--) {
        const e = pending[k]!;
        if (++this.cost > this.budget) {
          this.dropAt.add(e.origin);
          this.forget(e);
        } else {
          e.anchor = anchor;
          e.at = at;
        }
      }
    }
    if (this.goneCount > 32 && this.goneCount * 2 > this.list.length) {
      this.list = this.list.filter((e) => !e.gone);
      this.goneCount = 0;
    }
  }
}

const isAlpha = (c: number) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
const isSpace = (c: number) => c === 32 || c === 9 || c === 10 || c === 12 || c === 13;

/** ASCII-only lowercase, so that positions in the copy match the original. */
const lowerAscii = (s: string) => s.replace(/[A-Z]+/g, (m) => m.toLowerCase());

interface Tag {
  end: boolean; name: string; start: number; stop: number; selfClosing: boolean; fontBreaks: boolean;
  /** Name and attributes as parse5's Noah's Ark compares them; only when asked for. */
  key?: string;
}

/**
 * Reads the tag at `lt` (which holds a `<` followed by a letter, or `</` and a
 * letter). Returns null when the input ends inside the tag: parse5 then drops
 * it, and nothing after it is markup. Attribute values are skipped with their
 * quotes, because a quoted `>` does not end a tag.
 */
function readTag(html: string, lower: string, lt: number, end: boolean, keyed = false): Tag | null {
  let j = lt + (end ? 2 : 1);
  const nameStart = j;
  while (j < html.length) {
    const c = html.charCodeAt(j);
    if (isSpace(c) || c === 47 /* / */ || c === 62 /* > */) break;
    j++;
  }
  const name = lower.slice(nameStart, j);
  let selfClosing = false;
  let fontBreaks = false;
  // A duplicate attribute is dropped by the tokenizer; the first one counts.
  const attrs = keyed && !end && FORMATTING.has(name) ? new Map<string, string>() : null;
  for (;;) {
    while (j < html.length && isSpace(html.charCodeAt(j))) j++;
    if (j >= html.length) return null;
    const c = html.charCodeAt(j);
    if (c === 62) {
      const key = attrs ? `${name} ${[...attrs].map(([k, v]) => `${k}=${v}`).sort().join('\0')}` : undefined;
      return { end, name, start: lt, stop: j + 1, selfClosing, fontBreaks, key };
    }
    if (c === 47) {
      j++;
      if (html.charCodeAt(j) === 62) { selfClosing = true; continue; }
      selfClosing = false;
      continue;
    }
    selfClosing = false;
    // Attribute name: the first character may be anything but space, / and >.
    const attrStart = j;
    j++;
    while (j < html.length) {
      const d = html.charCodeAt(j);
      if (isSpace(d) || d === 47 || d === 62 || d === 61 /* = */) break;
      j++;
    }
    const attr = lower.slice(attrStart, j);
    if (attr === 'color' || attr === 'face' || attr === 'size') fontBreaks = true;
    while (j < html.length && isSpace(html.charCodeAt(j))) j++;
    if (html.charCodeAt(j) !== 61) { if (attrs && !attrs.has(attr)) attrs.set(attr, ''); continue; }
    j++;
    while (j < html.length && isSpace(html.charCodeAt(j))) j++;
    if (j >= html.length) return null;
    const q = html.charCodeAt(j);
    const valueStart = j;
    if (q === 34 || q === 39) {
      const close = html.indexOf(q === 34 ? '"' : "'", j + 1);
      if (close < 0) return null;
      j = close + 1;
      if (attrs && !attrs.has(attr)) attrs.set(attr, html.slice(valueStart + 1, close));
    } else {
      while (j < html.length) {
        const d = html.charCodeAt(j);
        if (isSpace(d) || d === 62) break;
        j++;
      }
      if (attrs && !attrs.has(attr)) attrs.set(attr, html.slice(valueStart, j));
    }
  }
}

/**
 * `indexOf` that remembers its last answer per needle. A needle that is not
 * there any more would otherwise be searched for to the end of the input
 * again at every occurrence of its opener.
 */
function finder(haystack: string) {
  const memo = new Map<string, number>();
  return (needle: string, from: number): number => {
    const known = memo.get(needle);
    if (known !== undefined && (known === -1 || known >= from)) return known;
    const at = haystack.indexOf(needle, from);
    memo.set(needle, at);
    return at;
  };
}

/** The end of a raw-text element's content: `</name` followed by space, / or >. */
function rawTextEnd(lower: string, find: (n: string, f: number) => number, name: string, from: number): number {
  let at = from;
  for (;;) {
    at = find(`</${name}`, at);
    if (at < 0) return -1;
    const c = lower.charCodeAt(at + name.length + 2);
    if (Number.isNaN(c) || isSpace(c) || c === 47 || c === 62) return at;
    at++;
  }
}

interface Scan { maxDepth: number; html: string; dropAt: Set<number> | null }

/**
 * Walks the tags of `html` through the model. With `keep` finite it also
 * removes what would open at or below `keep`, and returns the rewritten
 * string; with `stopAt` it gives up as soon as the depth reaches that. With
 * a `budget` it keeps the list of active formatting elements and returns the
 * start tags (by offset) that would be reconstructed past it; with `dropAt`
 * it takes exactly those start tags out.
 */
function scan(html: string, keep: number, stopAt: number, budget: number | null = null,
  dropAt: Set<number> | null = null): Scan {
  const lower = lowerAscii(html);
  const find = finder(lower);
  const model = new Model();
  const formatting = budget === null ? null : new Formatting(model, budget);
  const result = (maxDepth: number, html: string): Scan => ({ maxDepth, html, dropAt: formatting?.dropAt ?? null });
  /** The first start of the adoption agency's furthest block, or -1 without one. */
  let furthest = -1;
  let maxDepth = 0;
  const out: string[] = [];
  let copied = 0;
  /** Removed elements still open, innermost last; `under` is the depth they sat on. */
  const removed: { name: string; under: number }[] = [];
  /** Per name, the positions in `removed`: an end tag finds its own in constant time. */
  const removedByName = new Map<string, number[]>();
  const popRemoved = () => {
    const r = removed.pop()!;
    removedByName.get(r.name)!.pop();
  };
  const cut = (tag: Tag, replacement: string) => {
    out.push(html.slice(copied, tag.start), replacement);
    copied = tag.stop;
  };
  // A line break as text, not a `<br>`: extraction squashes a whitespace run with a
  // line break in it to that line break, so it reads the same, and it adds no element.
  const separator = (name: string) => (BLOCKISH.has(name) ? '\n' : '');
  /** Takes a start tag out; one that opens an element waits for its end tag. */
  const drop = (tag: Tag, name: string, opens: boolean) => {
    cut(tag, separator(name));
    if (!opens) return;
    let positions = removedByName.get(name);
    if (!positions) removedByName.set(name, (positions = []));
    positions.push(removed.length);
    removed.push({ name, under: model.depth });
  };
  // A removed element whose parent has closed is closed too.
  const forgetStale = () => {
    while (removed.length && removed[removed.length - 1]!.under > model.depth) popRemoved();
  };

  const closeP = () => {
    const p = model.inScope('p', 'button');
    if (p >= 0) model.popTo(p);
  };

  /**
   * The adoption agency, as far as the stack goes. Without a block above the
   * formatting element it pops to it. With one (the "furthest block": the
   * lowest special element above it), the formatting element and what lies
   * between the two leave the stack — all but the formatting elements among
   * the three just below the block, which parse5 recreates — a copy goes in
   * just above the block, and the next round treats that copy the same way,
   * which pops everything above the block unless another block sits there.
   * parse5 runs at most eight rounds.
   *
   * Modelled because `<b><div></b>`, repeated, nests one `<div>` deeper each
   * time: counting it as a plain pop would let exactly that input past the
   * trigger. It used to scan at most 64 entries for the block and, past that,
   * only mark the formatting element dead: `<b>` + 65 `<span>`s + `x</b>`,
   * twenty times, counted 1301 levels where parse5 builds 68, and the page
   * lost its headings, links and tables to the flattening. "Is there a block
   * at all" is now the top of the special-element stack, and the walk to it
   * removes (or, three at most, keeps) everything it passes, so no stretch is
   * walked twice and the whole run stays linear.
   */
  const closeFormatting = (name: string): boolean => {
    const at = model.topOf(name);
    if (at < 0 || at < model.topMarker()) return false;
    let from = at;
    for (let round = 0; round < 8; round++) {
      if (model.topSpecial() <= from) {
        model.popTo(round === 0 ? at : from + 1);
        return true;
      }
      const between: number[] = [];
      let block = model.nextAlive(from);
      while (!isSpecial(model.entries[block]!)) { between.push(block); block = model.nextAlive(block); }
      if (round === 0) furthest = block;
      between.forEach((m, index) => {
        const e = model.entries[m]!;
        const nearBlock = between.length - index <= 3;
        if (!(nearBlock && e.ns === 'h' && FORMATTING.has(e.name))) model.remove(m);
      });
      if (round === 0) model.remove(at);
      from = block;
    }
    return true;
  };

  /** A select above the nearest template: a template's content starts afresh. */
  const selectOpen = () => model.topOf('select') > model.topOf('template');

  const selectInTable = () => {
    const table = model.topOf('table');
    // A template whose content is tabular counts as the table.
    const template = model.topOf('template');
    const context = template > table ? (model.entries[template]!.tabular ? template : -1) : table;
    return context >= 0 && context < model.topOf('select');
  };

  /**
   * Text reconstructs, but not in foreign content or a select, and not when
   * it is only whitespace straight inside a table, which stays where it is.
   */
  const reconstructForText = (from: number, to: number) => {
    if (model.frameset || model.inForeign() || selectOpen()) return;
    const c = model.current();
    if (c && c.ns === 'h' && TABLE_CONTEXT.has(c.name) && !/[^\t\n\f\r ]/.test(html.slice(from, to))) return;
    formatting!.reconstruct();
  };

  const anyOtherEnd = (name: string) => {
    const at = model.topOf(name);
    if (at >= 0 && at >= model.topSpecial()) model.popTo(at);
  };

  const endTag = (name: string) => {
    if (model.frameset) { if (name === 'frameset' && model.isCurrent('frameset')) model.pop(); return; }
    // End tags go by the foreign rules even at an integration point.
    const c = model.current();
    if (c && c.ns !== 'h') {
      const at = model.topOf(name, c.ns);
      if (at >= 0 && at > model.topHtml()) { model.popTo(at); return; }
    }
    if (selectOpen()) {
      // Inside a select only these end tags do anything; a table tag closes
      // the select first ("in select in table").
      if (SELECT_IN_TABLE_BREAKERS.has(name) && selectInTable() && model.inScope(name, 'table') >= 0) model.popTo(model.topOf('select'));
      else if (name !== 'option' && name !== 'optgroup' && name !== 'select' && name !== 'template') return;
    }
    if (name === 'template') { const at = model.topOf('template'); if (at >= 0) model.popTo(at); return; }
    if (name === 'body' || name === 'html' || name === 'br') return;
    if (name === 'p') { const at = model.inScope('p', 'button'); if (at >= 0) model.popTo(at); return; }
    if (name === 'li') { const at = model.inScope('li', 'list'); if (at >= 0) model.popTo(at); return; }
    if (name === 'dd' || name === 'dt') { const at = model.inScope(name); if (at >= 0) model.popTo(at); return; }
    if (HEADINGS.includes(name)) {
      const at = Math.max(...HEADINGS.map((h) => model.inScope(h)));
      if (at >= 0) model.popTo(at);
      return;
    }
    if (name === 'form') {
      model.formOpen = false;
      const at = model.inScope('form');
      if (at >= 0) model.remove(at);
      return;
    }
    if (BLOCK_END.has(name)) { const at = model.inScope(name); if (at >= 0) model.popTo(at); return; }
    if (name === 'table' || TABLE_PARTS.has(name)) {
      const at = model.inScope(name, 'table');
      if (at >= 0) model.popTo(at);
      return;
    }
    if (name === 'select') { const at = model.topOf('select'); if (at >= 0) model.popTo(at); return; }
    // Only "in select" has rules of its own for these. In body they are any
    // other end tag, which walks past a `<span>` to its option: popping only a
    // current option counted `<option>o<span>x</option>` as two more levels
    // per repeat (1200 at 600 repeats, where parse5 builds 4).
    if ((name === 'option' || name === 'optgroup') && selectOpen()) {
      if (model.isCurrent('option')) model.pop();
      if (name === 'optgroup' && model.isCurrent('optgroup')) model.pop();
      return;
    }
    if (FORMATTING.has(name)) {
      furthest = -1;
      if (!closeFormatting(name)) anyOtherEnd(name);
      formatting?.closed(name, furthest >= 0 ? furthest : false);
      return;
    }
    anyOtherEnd(name);
  };

  /** Returns the namespace the element opens in, or null when it opens nothing. */
  const startTag = (name: string, tag: Tag): Ns | null => {
    // Once the outermost frameset has closed, only `<noframes>` is read.
    if (model.frameset) return name === 'noframes' || (name === 'frameset' && model.topOf('frameset') >= 0) ? 'h' : null;
    if (name === 'frameset') {
      if (!model.framesetOk) return null;
      model.popTo(0);
      model.frameset = true;
      return 'h';
    }
    if (FRAMESET_SPOILERS.has(name)) model.framesetOk = false;
    if (model.inForeign() && !(BREAKOUT.has(name) || (name === 'font' && tag.fontBreaks))) {
      const ns = name === 'svg' ? 's' : name === 'math' ? 'm' : model.current()!.ns;
      return tag.selfClosing ? null : ns;
    }
    while (model.inForeign()) model.pop();
    if (selectOpen()) {
      if (name === 'option') { if (model.isCurrent('option')) model.pop(); return 'h'; }
      if (name === 'optgroup') {
        if (model.isCurrent('option')) model.pop();
        if (model.isCurrent('optgroup')) model.pop();
        return 'h';
      }
      if (name === 'select') { model.popTo(model.topOf('select')); return null; }
      if (name === 'input' || name === 'keygen' || name === 'textarea' || (SELECT_IN_TABLE_BREAKERS.has(name) && selectInTable())) {
        model.popTo(model.topOf('select'));
      } else if (name === 'hr') {
        if (model.isCurrent('option')) model.pop();
        if (model.isCurrent('optgroup')) model.pop();
        return null;
      } else if (name !== 'script' && name !== 'template') return null;
    }
    if (name === 'svg' || name === 'math') {
      formatting?.reconstruct();
      return tag.selfClosing ? null : name === 'svg' ? 's' : 'm';
    }
    if (name === 'html' || name === 'body' || name === 'head' || name === 'frameset') return null;
    if (TABLE_PARTS.has(name)) {
      // A template is a table context of its own once its content is tabular:
      // its first table part decides that, as parse5's template modes do.
      const template = model.topOf('template');
      const table = Math.max(model.topOf('table'), template);
      if (table < 0) return null;
      const section = Math.max(...SECTIONS.map((s) => model.topOf(s)));
      const row = model.topOf('tr');
      if (template === table) {
        const entry = model.entries[template]!;
        if (model.isCurrent('template')) entry.tabular = true;
        else if (!entry.tabular) return null;
      }
      if (name === 'td' || name === 'th') {
        const cell = Math.max(model.inScope('td', 'table'), model.inScope('th', 'table'));
        if (cell >= 0) model.popTo(cell);
        else if (row > table) model.popTo(row + 1);
        else model.popTo(Math.max(section, table) + 1);
      } else if (name === 'tr') model.popTo(Math.max(section, table) + 1);
      else model.popTo(table + 1);
      return VOID.has(name) ? null : 'h';
    }
    if (name === 'table') {
      const table = model.topOf('table');
      const cell = Math.max(model.topOf('td'), model.topOf('th'), model.topOf('caption'));
      if (table >= 0 && table > cell) model.popTo(table);
    }
    if (CLOSES_P.has(name)) {
      if (name === 'li' || name === 'dd' || name === 'dt') {
        const own = name === 'li' ? model.topOf('li') : Math.max(model.topOf('dd'), model.topOf('dt'));
        if (own > model.topSpecial(name === 'li' ? 'specialLi' : 'specialDd')) model.popTo(own);
      }
      if (name === 'form' && model.formOpen && model.topOf('template') < 0) return null;
      closeP();
      if (HEADINGS.includes(name)) {
        const c = model.current();
        if (c && c.ns === 'h' && HEADINGS.includes(c.name)) model.pop();
      }
      if (name === 'form') model.formOpen = true;
    }
    if (name === 'a') { closeFormatting('a'); formatting?.drop('a'); }
    if (!NO_RECONSTRUCT.has(name)) formatting?.reconstruct();
    if (VOID.has(name)) return null;
    if (name === 'nobr' && model.inScope('nobr') >= 0) {
      closeFormatting('nobr');
      formatting?.drop('nobr');
      formatting?.reconstruct();
    }
    if (name === 'button') { const at = model.inScope('button'); if (at >= 0) model.popTo(at); }
    if (name === 'option' || name === 'optgroup') {
      if (model.isCurrent('option')) model.pop();
      if (name === 'optgroup' && model.isCurrent('optgroup')) model.pop();
    }
    if (name === 'rb' || name === 'rp' || name === 'rt' || name === 'rtc') {
      for (let c = model.current(); c && c.ns === 'h' && IMPLIED_END.has(c.name) && !(name !== 'rb' && name !== 'rtc' && c.name === 'rtc'); c = model.current()) model.pop();
    }
    return 'h';
  };

  let i = 0;
  const n = html.length;
  while (i < n) {
    const lt = lower.indexOf('<', i);
    if (lt < 0) break;
    if (model.framesetOk && lt > i && /[^\t\n\f\r ]/.test(html.slice(i, lt))) model.framesetOk = false;
    if (formatting && lt > i) reconstructForText(i, lt);
    const c1 = lower.charCodeAt(lt + 1);
    if (c1 === 33 /* ! */) {
      if (lower.startsWith('<!--', lt)) {
        if (lower.startsWith('<!-->', lt)) { i = lt + 5; continue; }
        if (lower.startsWith('<!--->', lt)) { i = lt + 6; continue; }
        const a = find('-->', lt + 4);
        const b = find('--!>', lt + 4);
        const close = a < 0 ? b : b < 0 ? a : Math.min(a, b);
        if (close < 0) break;
        i = close + (close === a ? 3 : 4);
        continue;
      }
      if (lower.startsWith('<![cdata[', lt) && model.inForeign()) {
        const close = find(']]>', lt + 9);
        if (close < 0) break;
        i = close + 3;
        continue;
      }
      const close = find('>', lt + 2);
      if (close < 0) break;
      i = close + 1;
      continue;
    }
    if (c1 === 63 /* ? */) {
      const close = find('>', lt + 2);
      if (close < 0) break;
      i = close + 1;
      continue;
    }
    const isEnd = c1 === 47;
    if (isEnd ? !isAlpha(lower.charCodeAt(lt + 2)) : !isAlpha(c1)) {
      if (isEnd && lower.charCodeAt(lt + 2) === 62) { i = lt + 3; continue; }
      if (isEnd) {
        const close = find('>', lt + 2);
        if (close < 0) break;
        i = close + 1;
        continue;
      }
      model.framesetOk = false;
      i = lt + 1;
      continue;
    }
    const tag = readTag(html, lower, lt, isEnd, formatting !== null);
    if (!tag) break;
    i = tag.stop;
    const name = tag.name;

    if (isEnd) {
      forgetStale();
      // A removed element is deeper than anything still open, so an end tag
      // with its name belongs to it.
      const positions = removedByName.get(name);
      if (positions?.length) {
        const own = positions[positions.length - 1]!;
        while (removed.length > own) popRemoved();
        cut(tag, separator(name));
        continue;
      }
      endTag(name);
      forgetStale();
      continue;
    }

    forgetStale();
    // Nothing waits for its end tag: parse5 ignores one it has no element for.
    if (dropAt?.has(tag.start)) { cut(tag, ''); continue; }
    // The rows and cells of a removed table go with it. Left in, they found
    // the nearest table that was kept and became thousands of its rows.
    if (TABLE_PARTS.has(name) && removedByName.get('table')?.length) {
      drop(tag, name, !VOID.has(name));
      continue;
    }
    const ns = startTag(name, tag);
    const raw = ns === 'h' && RAW_TEXT.has(name);
    if (ns === 'h' && name === 'plaintext') break;
    if (ns !== null && !raw) {
      // A table needs room for its section, row and cell: kept at the last
      // level with those removed, every word inside it is foster-parented out
      // of the table, and parse5's adapter finds each insertion point with an
      // `indexOf` over the siblings — quadratic again (2.6 s for 20,000 levels).
      if (model.depth >= (name === 'table' ? keep - 4 : keep)) {
        drop(tag, name, true);
      } else {
        model.push(name, ns);
        if (formatting && ns === 'h') {
          const at = model.entries.length - 1;
          if (FORMATTING.has(name)) formatting.add(tag.start, name, tag.key!, model.entries[at]!, at);
          else if (MARKERS.has(name)) formatting.marker(model.entries[at]!, at);
        }
        if (model.depth > maxDepth) maxDepth = model.depth;
        if (maxDepth >= stopAt) return result(maxDepth, html);
      }
    }
    if (raw) {
      const close = rawTextEnd(lower, find, name, tag.stop);
      if (close < 0) break;
      i = close;
    }
  }
  if (!out.length) return result(maxDepth, html);
  out.push(html.slice(copied));
  return result(maxDepth, out.join(''));
}

/** Places where a start tag could begin, and where any tag could. */
function tagCounts(html: string): { starts: number; all: number } {
  let starts = 0;
  let all = 0;
  for (let at = html.indexOf('<'); at >= 0; at = html.indexOf('<', at + 1)) {
    all++;
    if (isAlpha(html.charCodeAt(at + 1))) starts++;
  }
  return { starts, all };
}

/** How deep the model says `html` nests; exported for the tests. */
export function modelDepth(html: string): number {
  return scan(html, Infinity, Infinity).maxDepth;
}

/**
 * `html` itself when it nests less than `TRIGGER_DEPTH` deep, which is every
 * normal document; otherwise the same text with the nesting past `KEEP_DEPTH`
 * taken out. See the top of this file.
 */
export function flattenDeepNesting(html: string, trigger = TRIGGER_DEPTH, keep = KEEP_DEPTH): string {
  const { starts, all } = tagCounts(html);
  // Every level needs a start tag of at least three characters. Fewer start
  // tags than that, and most items (a ticket, a short page) skip the model.
  const mayNest = html.length >= trigger * 3 && starts >= trigger;
  // Every formatting element is a start tag, and a reconstruction happens
  // before a start tag or a run of text — of which there is one per tag at most.
  const budget = reconstructionBudget(starts);
  const mayReconstruct = starts * (starts + all + 1) > budget;
  if (!mayNest && !mayReconstruct) return html;
  const first = scan(html, Infinity, mayReconstruct ? Infinity : trigger, mayReconstruct ? budget : null);
  const deep = mayNest && first.maxDepth >= trigger;
  if (!deep && !first.dropAt?.size) return html;
  return scan(html, deep ? keep : Infinity, Infinity, null, first.dropAt).html;
}
