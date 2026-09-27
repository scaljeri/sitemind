import type { AppConfig } from './config.js';
import { fenceCode, type Block, type ExtractedPage } from './extract.js';

export interface Chunk {
  url: string;
  /** Deeplink to the heading this chunk sits under. */
  anchorUrl: string;
  pageTitle: string;
  /** Heading path, used as context prefix when embedding. */
  heading: string;
  ordinal: number;
  text: string;
}

const headingLabel = (path: string[]) => path.filter(Boolean).join(' › ');

/**
 * The deeplink to a heading: the page URL with the heading's id as fragment.
 *
 * Two things went wrong with plain `${url}#${anchor}`. A URL that already has
 * a fragment — `https://x.test/p#top`, or a single-page app's `#/route` —
 * became `…#top#req`, which points at an id called `top#req` that does not
 * exist; the fragment is replaced instead. And a heading id from HTML is raw
 * text: `<h2 id='a b"<x>'>` was stored as `#a b"<x>`, a link with a space and
 * markup in it. Percent-encoding is what a browser decodes again before it
 * looks for the id, so the link still lands on it; the characters a fragment
 * may carry as they are stay readable.
 */
export function anchorUrl(url: string, anchor: string | null): string {
  if (!anchor) return url;
  const hash = url.indexOf('#');
  const base = hash === -1 ? url : url.slice(0, hash);
  const fragment = encodeURIComponent(anchor).replace(/%(?:21|24|26|2B|2C|2F|3A|3B|3D|3F|40)/g, decodeURIComponent);
  return `${base}#${fragment}`;
}

/** Shorter than this cannot contain an answer; it is site furniture. */
const NOISE_FLOOR_CHARS = 40;

/**
 * One text block can be larger than a whole chunk all by itself — think of a
 * long code block or a big table. Unsplit, such a block eats half the context
 * budget and the embedding gets truncated, so we cut on line and otherwise on
 * sentence boundaries.
 */
export function splitOversized(block: Block, limit: number): Block[] {
  if (block.text.length <= limit) return [block];
  if (block.code) {
    const match = /^(`+)\n([\s\S]*)\n\1$/.exec(block.text)!;
    const raw = match[2]!;
    const size = Math.max(2, limit - match[1]!.length * 2 - 2);
    const parts: Block[] = [];
    let start = 0;
    while (start < raw.length) {
      let end = Math.min(raw.length, start + size);
      if (end < raw.length) {
        const newline = raw.lastIndexOf('\n', end - 1);
        if (newline >= start) end = newline + 1;
        else if (/[\uD800-\uDBFF]/.test(raw[end - 1]!)) end--;
      }
      parts.push({ ...block, text: fenceCode(raw.slice(start, end)) });
      start = end;
    }
    return parts;
  }

  // A table that does not fit in one chunk loses its header row in every
  // piece except the first: the lines after it are then no longer a table and
  // the model cannot see what column 3 means. With Confluence exports a table
  // of dozens of rows is the normal shape, not the exception. So: split off
  // the header row plus the separator row and repeat it before every
  // following piece, the same pattern as `fenceCode` per piece for code.
  const lines = block.text.split('\n');
  const isTable = lines.length > 2 && /^\s*\|.*\|\s*$/.test(lines[0]!) &&
    /^\s*\|[\s|:-]+\|\s*$/.test(lines[1]!);
  const tableHeader = isTable ? `${lines[0]}\n${lines[1]}\n` : '';
  const body = isTable ? lines.slice(2).join('\n') : block.text;
  const room = Math.max(40, limit - tableHeader.length);

  const pieces: string[] = [];
  let current = '';
  const units = body.split(/(?<=\n)|(?<=\. )/);
  for (const unit of units) {
    if (current && current.length + unit.length > room) {
      pieces.push(current);
      current = '';
    }
    // A single line that is itself already too long: truncate. Not bluntly at
    // `limit`, because that splits a surrogate pair (emoji then become loose
    // half characters and the chunk is no longer valid UTF-16) and cuts words
    // in half, which makes the keyword that BM25 has to match on disappear.
    if (unit.length > room) {
      let i = 0;
      while (i < unit.length) {
        let end = Math.min(i + room, unit.length);
        if (end < unit.length) {
          // Do not cut between a high and a low surrogate.
          const code = unit.charCodeAt(end - 1);
          if (code >= 0xd800 && code <= 0xdbff) end -= 1;
          // Preferably at the last space, as long as that does not cost half the piece.
          const space = unit.lastIndexOf(' ', end);
          if (space > i + room / 2) end = space;
        }
        pieces.push(unit.slice(i, end));
        i = end;
      }
      continue;
    }
    current += unit;
  }
  if (current) pieces.push(current);

  // The ternary had two identical branches — the first piece was never treated
  // differently — and the `.trim()` on top of it ate the newline that every unit
  // ends with, so the pieces no longer concatenated back to the input. That was
  // benign only by coincidence: `flush()` happens to rejoin the blocks with
  // '\n'. Any other consumer of `splitOversized` would silently lose the line
  // break. The filter keeps looking at the trimmed length, so a piece that holds
  // nothing but whitespace (or nothing but the repeated table header) still goes.
  return pieces
    .map((text) => ({ ...block, text: tableHeader + text }))
    .filter((piece) => piece.text.trim().length > tableHeader.trim().length);
}

/**
 * Groups blocks into chunks of ~targetChars, with overlap so that an answer
 * that falls across a boundary is not halved. Blocks with a different heading
 * path start a new chunk: that keeps the context clean.
 */
export function chunkPage(page: ExtractedPage, cfg: Pick<AppConfig, 'chunk'>): Chunk[] {
  const { targetChars, overlapChars, minChars } = cfg.chunk;
  const chunks: Chunk[] = [];

  let buffer: Block[] = [];
  const size = (blocks: Block[]) => blocks.reduce((n, b) => n + b.text.length + 1, 0);
  /** How many blocks at the front of the buffer were already in a previous chunk. */
  let carried = 0;
  let currentHeading: string | null = null;
  let currentAnchor: string | null = null;

  const flush = () => {
    // If the buffer only holds the overlap tail of the previous chunk, this
    // chunk would be a literal duplicate.
    if (buffer.length === 0 || buffer.length === carried) return;

    const text = buffer.map((b) => b.text).join('\n');
    chunks.push({
      url: page.url,
      anchorUrl: anchorUrl(page.url, currentAnchor),
      pageTitle: page.title,
      heading: currentHeading ?? '',
      ordinal: chunks.length,
      text,
    });

    // Overlap: carry the tail blocks along as the opening of the next chunk.
    const tail: Block[] = [];
    let size = 0;
    for (let i = buffer.length - 1; i >= 0 && size < overlapChars; i--) {
      const block = buffer[i]!;
      // A block that is itself much larger than the desired overlap would be
      // repeated in full: measured, one block of 1300 characters produced a
      // next chunk that consisted for 176% of duplicate. Two nearly identical
      // chunks then occupy two spots in the top-K.
      if (block.code || block.text.length > overlapChars * 2) break;
      tail.unshift(block);
      size += block.text.length;
    }
    buffer = tail.length < buffer.length ? tail : [];
    carried = buffer.length;
  };

  const startSection = (block: Block, label: string) => {
    currentHeading = label;
    currentAnchor = block.anchor;
  };

  let previous: Block | null = null;
  for (const raw of page.blocks) {
    // Some sites render the same line twice (a visible and a screen-reader
    // variant); once in the index is enough. Heading and anchor belong in the
    // comparison: two sections may contain the same sentence, and then the
    // heading is precisely the distinction — comparing on the text alone made
    // the second section disappear from the index entirely.
    //
    // `prior` as its own const, because TypeScript does not narrow `previous`
    // inside the `every` callback (TS18047).
    const prior = previous;
    if (!raw.code && prior && !prior.code && raw.text === prior.text &&
      raw.anchor === prior.anchor && raw.headingPath.length === prior.headingPath.length &&
      raw.headingPath.every((heading, i) => heading === prior.headingPath[i])) continue;
    previous = raw;

    for (const block of splitOversized(raw, targetChars)) {
      const label = headingLabel(block.headingPath);
      // The anchor counts too: two sections can have the same heading.
      const sameSection = currentHeading === label && currentAnchor === block.anchor;
      if (currentHeading === null) {
        startSection(block, label);
      } else if (!sameSection) {
        flush();
        buffer = []; // new section: no overlap across the boundary
        carried = 0;
        startSection(block, label);
      }

      // Flush before adding. Afterwards every chunk ran over `targetChars` by
      // the full length of the last block — measured 2851 characters at a
      // limit of 1400 — and `chunkPage` undid the cutting work of
      // `splitOversized` again.
      if (buffer.length > carried && size(buffer) + block.text.length + 1 > targetChars) flush();
      // The carried overlap counts towards the limit as well. It is only ever
      // in front of the first new block, and `splitOversized` makes that block
      // at most `targetChars` on its own — so without dropping part of the
      // overlap, that chunk ran over by the whole overlap (measured 1604 at a
      // limit of 1400). The oldest overlap goes first: the part closest to the
      // new text is what bridges the boundary.
      while (carried > 0 && size(buffer) + block.text.length + 1 > targetChars) {
        buffer.shift();
        carried -= 1;
      }
      buffer.push(block);
      if (size(buffer) >= targetChars) flush();
    }
  }
  flush();

  return mergeTinyChunks(chunks, minChars).map((c, i) => ({ ...c, ordinal: i }));
}

/**
 * Lone headings with a single sentence produce noise; stick them onto their
 * neighbor. Only within the same section: otherwise the citation of the merged
 * chunk would deeplink to the wrong heading.
 */
export function mergeTinyChunks(chunks: Chunk[], minChars: number): Chunk[] {
  const out: Chunk[] = [];
  for (const chunk of chunks) {
    const prev = out[out.length - 1];
    const mergeable =
      prev && prev.url === chunk.url && prev.anchorUrl === chunk.anchorUrl && prev.heading === chunk.heading;
    if (mergeable && chunk.text.length < minChars) {
      prev.text = `${prev.text}\n${chunk.text}`;
    } else {
      out.push({ ...chunk });
    }
  }
  // Whatever is still below the noise floor after merging is usually a banner
  // or a button label. But a heading of its own changes that: `<h2>Plugins</h2>
  // <p>Not supported since 3.0.</p>` is 34 characters and disappeared from the
  // index here entirely — while the heading is exactly the question that is
  // being asked, and the answer may be short. A heading is the proof that this
  // is a real section; furniture has none. `minChars` deliberately stays out of
  // this: that steers the merging, not the discarding.
  //
  // The first chunk of a page is exempt as well, and that is a separate case.
  // A block above the first heading has `heading === ''` by construction, and
  // the merging above only ever merges backwards — so there was never anything
  // for it to be rescued into. For a Jira export that block is precisely the
  // metadata that opens the item: `Key: PROJ-123 / Status: Closed` is 28
  // characters and ended up in neither FTS nor any vector, while the key is the
  // very thing people search on.
  const kept = out.filter((c, i) => i === 0 || c.heading !== '' || c.text.length >= NOISE_FLOOR_CHARS);
  return kept.length ? kept : out;
}

/** What actually gets embedded: heading context helps retrieval a great deal. */
export function embeddableText(chunk: Pick<Chunk, 'pageTitle' | 'heading' | 'text'>): string {
  const context = [chunk.pageTitle, chunk.heading].filter(Boolean).join(' › ');
  return context ? `${context}\n\n${chunk.text}` : chunk.text;
}
