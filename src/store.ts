import { DatabaseSync } from 'node:sqlite';
import { hash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { Chunk } from './chunk.js';
import { embeddableText } from './chunk.js';
import { ArenaBlock, SCORE_ROWS, createArena, scratchArenaFor, type VectorArena } from './vector-kernel.js';

export interface StoredChunk {
  id: number;
  pageId?: number;
  url: string;
  anchorUrl: string;
  pageTitle: string;
  heading: string;
  text: string;
  /** The `id` of the source this chunk comes from. */
  source: string;
  /** The label of that source; falls back to the id. For the citation list. */
  sourceTitle: string;
  /**
   * When the source says this page last changed, or `null`.
   * Feeds the recency weighting in `search.ts`; `null` is neutral there and not
   * "old", because a crawled page never carries a date.
   */
  sourceUpdated: number | null;
}

/**
 * What fusion needs to know about a candidate, without its text.
 *
 * Search fetches its candidate lists once, at the ceiling of the candidate
 * budget, and runs the widening rounds on prefixes of them. At the ceiling that
 * is up to 2 × 4096 candidates; shipping the full text of each across the
 * worker boundary to throw nearly all of it away is what this avoids. The
 * `digest` stands in for the text in the dedup key (identical text within the
 * same page and section), and lets the final fetch prove that a chunk id still
 * holds the text it was ranked for — SQLite reuses the highest rowids after a
 * delete, so between two round trips an id can come to mean another passage.
 */
export interface PassageRef {
  pageId: number;
  source: string;
  heading: string;
  digest: string;
  sourceUpdated: number | null;
}

/** The dedup identity of a passage's text; trimmed, as `passageKey` compares it. */
export function passageDigest(text: string): string {
  return hash('sha256', text.trim(), 'base64url');
}

/** One row on the statistics page. */
export interface SourceStats {
  id: string;
  title: string;
  /**
   * `false` for a source that does have rows but is no longer in `sources[]`.
   * That is not an error but it is something to see: at the next start
   * it gets cleaned up.
   */
  inConfig: boolean;
  pages: number;
  chunks: number;
  chunksPerPage: number;
  /** Oldest and newest `lastUpdated` this source supplied. */
  oldestUpdate: number | null;
  newestUpdate: number | null;
  /** Pages without a date; those are neutral in the recency weighting. */
  withoutDate: number;
  /** When this source was last uploaded to. */
  lastUpload: number | null;
}

export interface IndexStats {
  pages: number;
  chunks: number;
  /**
   * Every source from the config, even when nothing is in it yet. Deliberately
   * not `SELECT DISTINCT source FROM pages`: that misses exactly the empty
   * source you want to push to first, and it then appears neither in the
   * source picker of the UI nor in the list `GET /api/upload` returns.
   */
  sources: { id: string; title: string; pages: number }[];
  lastIndexedAt: number | null;
  embedModel: string | null;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS pages (
  id          INTEGER PRIMARY KEY,
  url         TEXT NOT NULL,
  source      TEXT NOT NULL,
  title       TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  language    TEXT,
  fetched_at  INTEGER NOT NULL,
  -- What the source itself says about the last change (lastUpdated in an
  -- upload item), in ms since epoch. NULL when the source sends no date.
  -- Two users: the recency weighting in search, and the skipping of an
  -- unchanged item when pushing — without that last one a nightly run
  -- embeds everything again for a handful of changes.
  source_updated INTEGER,
  -- SHA-256 over exactly what determines the result: the content, the
  -- format and the title. This makes "has this already been done?" a fact
  -- instead of a claim by the source. That is what lets an aborted upload
  -- resume without embedding everything again, and what recognizes a real
  -- change even when the source does not update its lastUpdated.
  content_hash TEXT,
  input_hash TEXT,
  -- The id the source gives this item, unique within that source. It is the
  -- identity, not the URL: renaming a Confluence page changes the URL (the
  -- title is in it), and comparing on the URL then gave a second page with the
  -- same content while the old one stayed — both citable. NULL when the
  -- source sends no id; the comparison then falls back to the URL.
  external_id TEXT,
  -- Which model the vectors of this page were made with. Without this field a
  -- half model switch (run aborted, then a different embed model) could leave
  -- old and new vectors mixed together: with an equal dimension they were
  -- simply compared with each other, with a different dimension loadVectors
  -- silently dropped the minority. Both times without any notice.
  embed_model TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS chunks (
  id         INTEGER PRIMARY KEY,
  page_id    INTEGER NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  ordinal    INTEGER NOT NULL,
  heading    TEXT NOT NULL DEFAULT '',
  anchor_url TEXT NOT NULL,
  text       TEXT NOT NULL,
  embedding  BLOB
);
CREATE INDEX IF NOT EXISTS chunks_page_idx ON chunks(page_id);
-- stats() groups by source and is requested every 15 seconds by every open
-- tab. Without this index that is a full scan: on 800,000 pages 95 ms per
-- call, and that for every visitor.
CREATE INDEX IF NOT EXISTS pages_source_idx ON pages(source);
CREATE INDEX IF NOT EXISTS pages_source_url_idx ON pages(source, url);
CREATE INDEX IF NOT EXISTS pages_model_source_idx ON pages(embed_model, source);
CREATE INDEX IF NOT EXISTS pages_fetched_idx ON pages(fetched_at);
CREATE TABLE IF NOT EXISTS vector_changes (
  page_id INTEGER PRIMARY KEY,
  revision INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS vector_changes_revision_idx ON vector_changes(revision);
`;

/**
 * The BM25 half of search. Not every Node build has FTS5 in its built-in
 * SQLite; that is why this is a separate step that is allowed to fail.
 *
 * Contentless where SQLite allows it. Nothing reads a text column back out of
 * `chunks_fts` — search wants the rowid and `bm25()`, and the text itself comes
 * from `chunks` — so storing it a second time only cost disk and page cache:
 * measured 51.6 MB against 10.3 MB for the keyword index on 20,000 chunks.
 * `contentless_delete=1` is what keeps deleting by rowid possible, and that
 * option only exists from SQLite 3.43 onwards; an older build keeps the old
 * table. Never add `highlight()` or `snippet()` on this table: on a contentless
 * table they return NULL, without an error.
 */
export function ftsSchema(sqliteVersion: string): { sql: string; contentless: boolean } {
  const [major = 0, minor = 0] = sqliteVersion.split('.').map(Number);
  const contentless = major > 3 || (major === 3 && minor >= 43);
  const options = contentless ? ", content='', contentless_delete=1" : '';
  return {
    sql: `CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(text, heading, title, tokenize='unicode61'${options});`,
    contentless,
  };
}

/**
 * Does the existing keyword table have to be dropped and recreated?
 *
 * `CREATE ... IF NOT EXISTS` does nothing to a table that is already there, so
 * an index from before the contentless schema would keep its 5x larger copy of
 * the text forever. Dropping is safe: the table is derived from `chunks`, and
 * the open path rebuilds it (`repairFtsIfStale`).
 */
export function ftsNeedsRecreate(existingSql: string | null, contentless: boolean): boolean {
  if (!existingSql) return false;
  return /content\s*=\s*''/i.test(existingSql) !== contentless;
}

/**
 * Words BM25 has no use for. On a docs site "ik", "wil" and "weten" are in
 * fact rare, and therefore IDF-heavy: on the question "Ik wil iets weten over
 * plugins" an FAQ chunk ("Ik wil meer weten over…") won with 10.83 against the
 * plugins chunks at 3.70. The question words crowded out the subject.
 */
const STOPWORDS = new Set([
  'de', 'het', 'een', 'ik', 'je', 'jij', 'we', 'wij', 'u', 'me', 'mij', 'mijn', 'zijn', 'is', 'was',
  'wil', 'wilt', 'kan', 'kun', 'kunt', 'moet', 'mag', 'heb', 'hebt', 'heeft', 'doe', 'doet',
  'iets', 'wat', 'hoe', 'waar', 'wanneer', 'waarom', 'welke', 'wie', 'weten', 'over', 'van', 'voor',
  'met', 'op', 'in', 'aan', 'te', 'en', 'of', 'dat', 'die', 'dit', 'deze', 'er', 'niet', 'ook',
  'the', 'a', 'an', 'i', 'you', 'we', 'is', 'are', 'was', 'want', 'can', 'how', 'what', 'where',
  'about', 'of', 'for', 'with', 'on', 'in', 'to', 'and', 'or', 'that', 'this', 'know', 'tell', 'me',
]);

/** The words of a question that go into the keyword query; see `toFtsQuery`. */
export function ftsTerms(question: string): string[] {
  // Single-character terms stay: unicode61 tokenizes "C#", "C++" and "R" to
  // one letter, and those exact-term questions are exactly what BM25 is for.
  // Only characters without a letter or digit may go.
  const allTerms = question
    .toLowerCase()
    .split(/[^\p{L}\p{N}_-]+/u)
    .filter((t) => /[\p{L}\p{N}]/u.test(t));

  // Drop stopwords only when something substantive remains afterwards;
  // on "wat is dit" a weak query is better than no query at all.
  const content = allTerms.filter((t) => !STOPWORDS.has(t));
  return (content.length ? content : allTerms).slice(0, 24);
}

/** Terms as an OR query. No escaping needed: `ftsTerms` splits on every quotation mark. */
export function ftsQuery(terms: string[]): string {
  return terms.map((t) => `"${t}"`).join(' OR ');
}

/** Break words loose and offer them as an OR query: recall counts for more than precision in phase 1. */
export function toFtsQuery(question: string): string {
  return ftsQuery(ftsTerms(question));
}

/**
 * Below this many indexed chunks the keyword query is never pruned: the scan
 * is cheap there, and the full query is the exact one.
 */
export const FTS_PRUNE_MIN_DOCS = 5000;

/**
 * The terms worth scanning, given how many chunks contain each of them.
 *
 * FTS5's BM25 computes IDF as `log((N - df + 0.5) / (df + 0.5))` and clamps it
 * to 1e-6 once that is no longer positive, which happens exactly at df >= N/2.
 * Such a term adds nothing to any score, yet an OR query still walks its whole
 * posting list: measured 186 ms against 0.28 ms with an identical top-60. So it
 * is left out — but never *all* terms: when every one is that common, the
 * rarest stays, because an empty query finds nothing at all. Pruning can lose
 * rows that match *only* common terms; `keywordSearch` therefore reruns the
 * full query whenever the pruned one comes back short of its limit.
 *
 * What it does change is the order among passages that tie exactly on the
 * kept terms: the dropped terms added ~1e-6 per occurrence, and that was the
 * tie-break. Measured on 100,000 synthetic chunks of equal length, where ties
 * are everywhere, 128 ms became 0.6 ms with a different pick among the tied
 * rows. That tie-break is noise from a term BM25 itself calls worthless, not a
 * relevance signal worth 128 ms per question.
 */
export function pruneCommonTerms(terms: string[], docFreq: number[], total: number): string[] {
  const kept = terms.filter((_, i) => (docFreq[i] ?? 0) * 2 < total);
  if (kept.length || !terms.length) return kept;
  let rarest = 0;
  docFreq.forEach((df, i) => { if (df < docFreq[rarest]!) rarest = i; });
  return [terms[rarest]!];
}

/**
 * Blob to vector and back.
 *
 * The `byteOffset` slice is not a detail: a `Float32Array` can be a view on a
 * larger buffer, and forgetting it that one time silently yields the wrong
 * dimension. It was written out verbatim three times — twice one way, once
 * back — so that trap was in there three times as well.
 */
const toVector = (blob: Uint8Array): Float32Array =>
  new Float32Array(blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength));

const toBlob = (vec: Float32Array): Uint8Array =>
  new Uint8Array(vec.buffer.slice(vec.byteOffset, vec.byteOffset + vec.byteLength));

/**
 * What a page is found back by. `externalId` wins when it is there; that is
 * what the source means as the identity and the only thing that survives a
 * rename. Without an id the URL is the identity, as it used to be.
 */
export interface PageKey {
  source: string;
  url?: string;
  externalId?: string | null;
}

export type VectorBlock = { ids: Float64Array; matrix: Float32Array; dim: number };
type CachedVectors = { blocks: VectorBlock[]; bytes: number };

/**
 * How many pages `removeSource` deletes per transaction.
 *
 * Large enough that the per-transaction overhead disappears, small enough that
 * the WAL and the time the write lock is held stay bounded. Measured against
 * the one unbounded transaction it replaces, on pages of 4 chunks with 1024
 * dimensions (peak WAL sampled every 2 ms from a second thread):
 *
 *   pages    one transaction        256 per transaction
 *    5,000   154 ms, 14.5 MiB WAL   142 ms, 4.7 MiB WAL
 *   10,000   305 ms, 26.7 MiB WAL   273 ms, 5.2 MiB WAL
 *   20,000  1413 ms, 54.0 MiB WAL   605 ms, 5.4 MiB WAL
 *
 * The WAL of the single transaction is linear in the size of the source (2.7
 * KiB per page) because nothing can be checkpointed before the commit; batched
 * it stays flat. See `removeSource`.
 */
export const PAGES_PER_REMOVE_BATCH = 256;

/**
 * Does the keyword index have to be rebuilt?
 *
 * Two independent reasons. The `ftsDirty` flag is there when *we* stopped
 * halfway through a write. The count difference catches the other side: a
 * writer outside this app. The old version looked only at the counts and
 * thereby missed every divergence with an equal number of rows.
 */
export function needsFtsRebuild(dirty: boolean, chunks: number, indexed: number): boolean {
  return dirty || chunks !== indexed;
}

/**
 * Which stored chunk rows survive a re-index of their page.
 *
 * Replacing a page used to delete and reinsert every chunk plus its FTS row,
 * even when one paragraph of forty had changed. A row whose heading, text and
 * anchor are all unchanged is the same passage: it keeps its id (and thereby
 * its FTS row), and at most its ordinal moves. Duplicates are matched one to
 * one, so two identical passages on one page stay two rows.
 */
export function planChunkRewrite(
  existing: { id: number; ordinal: number; heading: string; text: string; anchorUrl: string }[],
  next: { heading: string; text: string; anchorUrl: string; ordinal: number }[],
): { keep: { index: number; id: number; ordinalChanged: boolean }[]; insert: number[]; remove: number[] } {
  const key = (c: { heading: string; text: string; anchorUrl: string }) => JSON.stringify([c.heading, c.text, c.anchorUrl]);
  const pool = new Map<string, { id: number; ordinal: number }[]>();
  for (const row of existing) {
    const list = pool.get(key(row));
    if (list) list.push(row); else pool.set(key(row), [row]);
  }
  const keep: { index: number; id: number; ordinalChanged: boolean }[] = [];
  const insert: number[] = [];
  next.forEach((chunk, index) => {
    const row = pool.get(key(chunk))?.shift();
    if (row) keep.push({ index, id: row.id, ordinalChanged: row.ordinal !== chunk.ordinal });
    else insert.push(index);
  });
  const remove = [...pool.values()].flat().map((row) => row.id);
  return { keep, insert, remove };
}

/**
 * What `updatePageMetadata` has to write, decided before any lock is taken.
 *
 * The skip path of a resumed run lands here for every unchanged item, and used
 * to open `BEGIN IMMEDIATE` each time only to find nothing to do — thousands of
 * write-lock round trips that each held up an upload in progress.
 */
export function metadataWrite(
  row: { url: string; source_updated: number | null; external_id: string | null; input_hash: string | null },
  url: string,
  updated: number | null,
  externalId: string | null | undefined,
  inputHash?: string,
): 'none' | 'hash' | 'full' {
  if (row.url !== url || row.source_updated !== updated || row.external_id !== externalId) return 'full';
  return inputHash && row.input_hash !== inputHash ? 'hash' : 'none';
}

/** How long `stats()` may serve a result that a commit has since outdated. */
export const STATS_TTL_MS = 2000;

/**
 * May `stats()` answer from its cache?
 *
 * Every commit used to throw the cache away, so during a bulk upload every
 * `/api/status` poll of every open tab recomputed five queries. Now a result
 * may be up to `STATS_TTL_MS` behind — except while it says the index is
 * empty: the ask route refuses a question on `chunks === 0`, and the first
 * upload must not be refused for two seconds after it landed.
 */
export function statsCacheUsable(
  cache: { version: number; at: number; stale: boolean; chunks: number } | null,
  version: number,
  now: number,
  ttlMs = STATS_TTL_MS,
): boolean {
  if (!cache) return false;
  if (!cache.stale && cache.version === version) return true;
  return cache.chunks > 0 && now - cache.at < ttlMs;
}

/**
 * What to do with the stored content hashes when the chunking changed.
 *
 * `content_hash` and `input_hash` cover the document, not what the app makes of
 * it: with a different `chunk.targetChars` or a new extractor every item still
 * hashes the same and is skipped forever, chunked the old way. `reset` clears
 * both hashes so the next push re-chunks every page (reusing the vectors of the
 * chunks that did not change). An index without a recorded fingerprint is taken
 * to match: it was built before this existed, and re-chunking everything on
 * the strength of "unknown" would cost a full re-extraction for nothing.
 */
export function indexFingerprintAction(stored: string | null, current: string): 'keep' | 'record' | 'reset' {
  if (stored === current) return 'keep';
  return stored === null ? 'record' : 'reset';
}

/**
 * What should happen to the vector cache when a search opens.
 *
 * `reset` is for everything that makes the cache unusable: a different embed
 * model, a revision that went backwards (a rebuilt database), or a writer
 * outside this app — because then we do not know what changed.
 *
 * `invalidate` is the normal route: our own writes raise the revision and name
 * in `vector_changes` which pages it concerns, so only that has to go. A write
 * that touches only metadata should therefore use `bumpRevision` and not
 * `recordChange` — when it did not, every question during a resumed run read
 * the complete cache from disk again.
 *
 * A foreign writer is recognized in two places, and the second one was missing.
 *
 * The first is `data_version` moving while `vectorRevision` stands still: that
 * is a commit nobody accounted for. But it only fires when our own revision did
 * not move, and that turned out to be the weaker half of the test: measured,
 * `PRAGMA data_version` does not count commits, it counts *observations* of a
 * change — 20 commits by another connection with no read in between move it by
 * 1, not by 20. So a foreign write that lands in the same window as one of our
 * own is indistinguishable there, and the old predicate then said `invalidate`
 * — which evicts only what `vector_changes` names, and a foreign writer names
 * nothing. Those pages kept their stale vectors for as long as the process ran.
 *
 * Hence `foreignWrites`, the second place: a *writing* connection sees its own
 * `data_version` stand still for its own commits (measured: 20 of our own
 * commits, delta 0) and move for somebody else's, so it can count strangers
 * where a reader cannot tell them apart. `Store.noteForeignWrites` publishes
 * that count and a reader resets as soon as it moves.
 *
 * That closes the window as far as it can be closed: a foreign write that lands
 * *after* our last write is caught by the first test only if our revision stood
 * still, and otherwise not until the next write of our own marks it. The cache
 * is then stale for one write cycle instead of indefinitely.
 */
export type CacheDecision = 'reset' | 'invalidate' | 'reuse';
export function cacheDecision(
  cache: { model: string; revision: number; dataVersion: number; foreignWrites?: number } | null,
  model: string,
  revision: number,
  dataVersion: number,
  foreignWrites = 0,
): CacheDecision {
  if (!cache || cache.model !== model || revision < cache.revision) return 'reset';
  if ((cache.foreignWrites ?? 0) !== foreignWrites) return 'reset';
  if (cache.dataVersion !== dataVersion && cache.revision === revision) return 'reset';
  return revision === cache.revision ? 'reuse' : 'invalidate';
}

/**
 * Does this page still fit? Full is full: nothing is evicted to make room.
 * See the explanation at `loadVectors` — under a sequential scan LRU throws
 * away exactly what is due again shortly.
 */
export function mayCache(used: number, pageBytes: number, maxBytes: number): boolean {
  return pageBytes > 0 && used + pageBytes <= maxBytes;
}

/**
 * The anchor URL of a chunk after the page has moved.
 *
 * If the stored anchor does not start with the old URL, there is no `#fragment`
 * to carry over and the citation points at the top of the page from now on.
 * That is the honest answer: gluing a fragment onto a different URL would give
 * a link that goes nowhere.
 */
export function rewriteAnchor(oldUrl: string, newUrl: string, anchorUrl: string): string {
  const suffix = anchorUrl.startsWith(oldUrl) ? anchorUrl.slice(oldUrl.length) : '';
  return newUrl + suffix;
}

/** The columns `findPage` needs; one list, two queries. */
const PAGE_COLUMNS = 'id, url, title, source_updated, content_hash, input_hash, embed_model, external_id';

/**
 * The queries a page is looked up with, in order of authority.
 *
 * First on `(source, external_id)`: that *is* the identity. Only when that
 * gives nothing, on `(source, url)` — and then with `external_id IS NULL` as
 * soon as the key itself carries an id, because only a legacy row without an
 * id may trade in its URL identity. Without that addition one item hijacks the
 * row of the other: two items with the same URL find each other, and the first
 * one wins.
 */
export function pageQueries(key: PageKey): { sql: string; params: (string | number)[] }[] {
  const out: { sql: string; params: (string | number)[] }[] = [];
  if (key.externalId) {
    out.push({
      sql: `SELECT ${PAGE_COLUMNS} FROM pages WHERE source = ? AND external_id = ?`,
      params: [key.source, key.externalId],
    });
  }
  if (key.url) {
    const legacy = key.externalId ? ' AND external_id IS NULL' : '';
    out.push({
      sql: `SELECT ${PAGE_COLUMNS} FROM pages WHERE source = ? AND url = ?${legacy} ORDER BY id LIMIT 1`,
      params: [key.source, key.url],
    });
  }
  return out;
}

/**
 * A Map with an upper bound, which moves an entry on read.
 *
 * Real LRU then, and not FIFO: without that move the bound throws away exactly
 * the statements of the startup path, and those are the hottest. The SQL
 * variation used to be unbounded because `IN` lists carried their placeholders
 * in the string — up to 8192 variants with the doubling candidate budget, at
 * 0.8 ms of compiling each. The read paths now pass a list as one JSON
 * parameter (`IN (SELECT value FROM json_each(?))`); the bound stays as the
 * guard against the next string that varies.
 */
export class LruMap<K, V> {
  private readonly items = new Map<K, V>();
  constructor(private readonly max: number) {}
  get size(): number { return this.items.size; }
  keys(): Iterable<K> { return this.items.keys(); }
  clear(): void { this.items.clear(); }
  get(key: K): V | undefined {
    const value = this.items.get(key);
    if (value === undefined) return undefined;
    this.items.delete(key);
    this.items.set(key, value);
    return value;
  }
  set(key: K, value: V): void {
    this.items.delete(key);
    if (this.items.size >= this.max) this.items.delete(this.items.keys().next().value!);
    this.items.set(key, value);
  }
}

/**
 * The highest scoring `limit` vectors out of a series of blocks.
 *
 * No full sort: creating and sorting 800,000 objects to keep 60 of them cost
 * more than the cosine itself. Two flat arrays with an insertion sort instead.
 *
 * There used to be a Cauchy-Schwarz bound in front of it as well: every vector
 * of a block lies within `radius` of a centre, so a whole block could be
 * skipped when `centreDot + radius * |q|` did not reach the K-th score. It is
 * gone, because a block here is a *page* and the chunks of a page do not sit
 * anywhere near each other. Measured on 20,000 blocks of 5 rows at 512
 * dimensions, K = 60, five queries, share of blocks pruned and time per query:
 *
 *   mean cosine within a block   centre = first row      centre = centroid
 *   0.00 .. 0.83 (real pages)    0.0% pruned, 39.4 ms    0.0% pruned, 40.5 ms
 *   0.95                         0.0% pruned, 38.8 ms    5.0% pruned, 38.6 ms
 *   0.99                        23.8% pruned, 46.7 ms   71.4% pruned, 25.5 ms
 *   no bound at all                            33.4 ms
 *
 * So at every spread a real page has, both centres prune nothing and cost 18%
 * (first row) or 21% (centroid); the same holds at K = 8, 500 and 4096. It only
 * starts paying when the chunks of a page are near-duplicates of each other,
 * which is the case in which the page should not have been cut up at all. On
 * top of that the radius cost a second full pass over every vector at load
 * time: 31.8 ms per cold load of 100,000 rows.
 *
 * On this function itself, 100,000 vectors at 1024 dimensions: 78.3 ms with the
 * bound against 65.8 ms without at K = 60, and an identical top-K at K = 8, 60,
 * 500 and 4096 — which is what `tests/audit-store.mts` keeps checking against a
 * full sort, because a bound that comes out too low drops correct hits without
 * any error: just a worse answer.
 *
 * The dot product itself runs in a wasm SIMD kernel (`vector-kernel.ts`):
 * 259 ms in JS against 34 ms per 100,000 × 1024 on a Raspberry Pi 5. Cached
 * blocks live in the store's arena and are scored in place; any other block is
 * copied into scratch first (still about 2.7× faster than JS, measured under
 * load). The kernel sums in f32, so near-ties can order differently than the
 * JS loop — the tests compare with a tolerance for exactly that.
 */
export function topKFromBlocks(
  query: Float32Array,
  blocks: Iterable<VectorBlock>,
  limit: number,
  check: () => void = () => {},
  // `undefined` takes the shared scratch arena; `null` forces the JS loop (the
  // fallback when this build has no WebAssembly SIMD, and the reference the
  // tests compare the kernel against).
  arena: VectorArena | null | undefined = undefined,
): { id: number; score: number }[] {
  if (limit <= 0) return [];
  const ids = new Float64Array(limit);
  const scores = new Float64Array(limit).fill(-Infinity);
  let filled = 0;
  const insert = (dot: number, id: number) => {
    if (filled === limit && dot <= scores[filled - 1]!) return;
    let pos = Math.min(filled, limit - 1);
    while (pos > 0 && scores[pos - 1]! < dot) {
      scores[pos] = scores[pos - 1]!;
      ids[pos] = ids[pos - 1]!;
      pos--;
    }
    scores[pos] = dot;
    ids[pos] = id;
    if (filled < limit) filled++;
  };
  const kernel = arena === undefined ? scratchArenaFor() : arena;
  const simd = kernel !== null && kernel.setQuery(query);
  for (const page of blocks) {
    check();
    // A block from a different embed model has a different dimension; comparing
    // those would give a number that means nothing.
    if (page.dim !== query.length) continue;
    const rows = page.ids.length;
    if (simd) {
      // Scored in place when the block already lives in this arena (the cached
      // path); copied into scratch otherwise. Views on wasm memory are taken
      // fresh per call: the arena may have grown since the last block.
      const inPlace = page instanceof ArenaBlock && page.arena === kernel;
      const step = inPlace ? SCORE_ROWS : kernel.copyRows(page.dim);
      const matrix = inPlace ? null : page.matrix;
      for (let from = 0; from < rows; from += step) {
        const n = Math.min(step, rows - from);
        const out = inPlace
          ? kernel.scoreAt(page.slot.offset + from * page.dim * 4, n, page.dim)
          : kernel.scoreCopy(matrix!, from, n, page.dim);
        for (let i = 0; i < n; i++) insert(out[i]!, page.ids[from + i]!);
      }
      continue;
    }
    const matrix = page.matrix;
    for (let i = 0; i < rows; i++) {
      let dot = 0;
      const offset = i * page.dim;
      for (let d = 0; d < page.dim; d++) dot += matrix[offset + d]! * query[d]!;
      insert(dot, page.ids[i]!);
    }
  }
  return Array.from({ length: filled }, (_, i) => ({ id: ids[i]!, score: scores[i]! }));
}

export class Store {
  private readonly db: DatabaseSync;
  // Keep it per page: one upload replaces one matrix, even with a large index.
  private statements = new LruMap<string, ReturnType<DatabaseSync['prepare']>>(128);
  private prepare(sql: string) {
    const statement = this.statements.get(sql);
    if (statement) return statement;
    const created = this.db.prepare(sql);
    this.statements.set(sql, created);
    return created;
  }
  private vectorCache: {
    pages: Map<number, CachedVectors>; bytes: number;
    revision: number; dataVersion: number; foreignWrites: number; model: string;
    /**
     * The ordered page ids per source selection, as scanned. Without this the
     * `SELECT id FROM pages … ORDER BY id` ran on every search even with a warm
     * cache: 25 ms per 20,000 pages, a temp b-tree sort included. It is only
     * valid while nothing was written, so it lives and dies with the cache
     * decision: kept on 'reuse', cleared on 'invalidate', gone on 'reset'.
     */
    pageIds: LruMap<string, Float64Array>;
  } | null = null;
  /** Wasm memory for the cached matrices; `null` without SIMD or without a cache budget. */
  private arena: VectorArena | null | undefined;
  private readonly maxVectorCacheBytes: number;
  vectorCacheStats() {
    const arena = this.arena?.usage();
    return {
      pages: this.vectorCache?.pages.size ?? 0, bytes: this.vectorCache?.bytes ?? 0, maxBytes: this.maxVectorCacheBytes,
      pageIdLists: this.vectorCache?.pageIds.size ?? 0,
      // Matrix bytes held in wasm memory by live slots; what a leak would grow.
      arenaLiveBytes: arena ? arena.top - arena.freed : 0,
    };
  }
  private statsCache: { version: number; at: number; stale: boolean; value: IndexStats } | null = null;

  /** Whether this Node build has FTS5; if not, we search vector-only. */
  readonly hasFts: boolean;

  /**
   * Document frequencies for `pruneCommonTerms`, valid for one state of the
   * index: `key` combines `data_version` (other connections' commits) with our
   * own commit count, because `data_version` does not move for our own.
   */
  private ftsFreq: { key: string; total: number; df: Map<string, number> } | null = null;
  private ownCommits = 0;
  private readonly ftsPruneMinDocs: number;

  /** See `checkpointMs` in the constructor. */
  private checkpointTimer: ReturnType<typeof setInterval> | null = null;
  private wroteSinceCheckpoint = false;
  /** How many timed checkpoints ran; for the test, and cheap to keep. */
  checkpoints = 0;

  constructor(dbPath: string, options: {
    vectorCacheBytes?: number;
    /** Below this many chunks keyword queries are never pruned; see `pruneCommonTerms`. */
    ftsPruneMinDocs?: number;
    /** Interval of the passive WAL checkpoint; 0 turns the timer off. */
    checkpointMs?: number;
  } = {}) {
    this.maxVectorCacheBytes = options.vectorCacheBytes ?? 512 * 1024 * 1024;
    this.ftsPruneMinDocs = options.ftsPruneMinDocs ?? FTS_PRUNE_MIN_DOCS;
    if (!Number.isFinite(this.maxVectorCacheBytes) || this.maxVectorCacheBytes < 0) throw new Error('Invalid vector cache size.');
    const abs = resolve(process.cwd(), dbPath);
    mkdirSync(dirname(abs), { recursive: true });
    // Without a busy timeout a write immediately throws "database is locked"
    // as soon as the CLI and the server work on the same index at once.
    this.db = new DatabaseSync(abs, { timeout: 5000 });
    // The option above only exists since Node 24.0 (and 22.16) and is silently
    // ignored before that — so the promise held exactly not on the versions
    // where it is needed most. The PRAGMA works on every build; setting it
    // twice can do no harm.
    this.db.exec('PRAGMA busy_timeout = 5000');
    this.db.exec('PRAGMA journal_mode = WAL');
    // NORMAL instead of FULL: in WAL mode that skips the fsync per commit and
    // only syncs at a checkpoint. Measured 5-10x faster per-item commit on an SD
    // card. The price: a power cut or an OS crash can lose the last commits —
    // never corrupt the database — and the hash-based resume re-sends exactly
    // those on the next push. A crash of the process alone loses nothing.
    this.db.exec('PRAGMA synchronous = NORMAL');
    // The automatic checkpoint runs inside whichever commit crosses the
    // threshold, which put 118-130 ms spikes on the p99 of an upload. The timer
    // below does that work between commits; this higher threshold (~40 MiB at
    // 4 KiB pages) stays as the backstop for a burst faster than the timer.
    // Not 0: then a timer that falls behind lets the WAL grow without bound.
    this.db.exec('PRAGMA wal_autocheckpoint = 10000');
    this.db.exec('PRAGMA foreign_keys = ON');
    // Before `SCHEMA`, because after that `source` always exists and this can
    // no longer be seen. An index from before the conversion to sources carries
    // `pages.site`: a key that was derived from a URL or a path, and which
    // therefore cannot be mapped one-to-one onto a `sources[].id`. Guessing
    // would be the worst thing here — a wrong guess leaves the app running with
    // content under a source where it does not belong. So one clear error that
    // names the next step.
    const oldColumns = this.prepare('PRAGMA table_info(pages)').all() as { name: string }[];
    if (oldColumns.some((c) => c.name === 'site') && !oldColumns.some((c) => c.name === 'source')) {
      this.db.close();
      throw new Error(
        `The index in ${abs} predates the conversion to sources: it still has a column "site" ` +
          `with a derived key. That cannot be mapped onto a "sources[].id" automatically. ` +
          `Remove the index (index.db, index.db-wal and index.db-shm) and push the content again.`,
      );
    }
    this.db.exec(SCHEMA);
    // An existing database from before this column: adding it cannot happen in
    // SCHEMA, because CREATE TABLE IF NOT EXISTS does nothing to a table that
    // already exists.
    const columns = this.prepare('PRAGMA table_info(pages)').all() as { name: string }[];
    const has = (name: string) => columns.some((c) => c.name === name);
    if (!has('embed_model')) {
      this.db.exec("ALTER TABLE pages ADD COLUMN embed_model TEXT NOT NULL DEFAULT ''");
    }
    if (!has('source_updated')) {
      this.db.exec('ALTER TABLE pages ADD COLUMN source_updated INTEGER');
    }
    if (!has('content_hash')) {
      this.db.exec('ALTER TABLE pages ADD COLUMN content_hash TEXT');
    }
    if (!has('input_hash')) this.db.exec('ALTER TABLE pages ADD COLUMN input_hash TEXT');
    if (!has('external_id')) {
      this.db.exec('ALTER TABLE pages ADD COLUMN external_id TEXT');
    }
    this.migratePageIdentity();
    this.dedupeIdentities();
    // Unique per source, not globally: "PROJ-123" in Jira and "PROJ-123" in a
    // wiki are two things. A partial index, because NULL means "this source
    // sends no id" and that may occur as often as it likes.
    try {
      this.db.exec(
        `CREATE UNIQUE INDEX IF NOT EXISTS pages_source_extid_idx
         ON pages(source, external_id) WHERE external_id IS NOT NULL`,
      );
    } catch (err) {
      // Never let a bare SQLite line escape: this is the path an existing index
      // falls over on, and then a next step belongs with it.
      this.db.close();
      throw new Error(
        `The index in ${abs} contains two items with the same id within one source and cannot be ` +
          `converted. Remove the index (index.db, index.db-wal and index.db-shm) and push the content ` +
          `again. (${(err as Error).message})`,
      );
    }

    // A Node without FTS5 must not block the app: the semantic half of search
    // simply works, only exact terms then count for less.
    const version = (this.prepare('SELECT sqlite_version() AS v').get() as { v: string }).v;
    const fts = ftsSchema(version);
    try {
      this.db.exec(fts.sql);
      this.hasFts = true;
    } catch (err) {
      if (!/no such module: fts5/i.test((err as Error).message)) throw err;
      this.hasFts = false;
    }

    if (this.hasFts) {
      this.migrateFtsSchema(fts);
      this.repairFtsIfStale();
      // Temporary, so per connection: it writes nothing to the database file,
      // and the search worker — which runs the keyword queries — may create it
      // too. Created here and not on first use, because DDL inside the read
      // snapshot of `searchCandidates` would invalidate its statements.
      this.db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS temp.chunks_fts_vocab USING fts5vocab(main, chunks_fts, 'row')");
    }
    // The baseline for `noteForeignWrites`: from here on every movement of our
    // own `data_version` is somebody else's commit. A read, deliberately — the
    // whole point of the branch above is that opening writes nothing.
    this.lastSeenDataVersion = this.dataVersion();

    // A connection that never writes (the search worker) never checkpoints:
    // the flag is only set by our own commits.
    const every = options.checkpointMs ?? 30_000;
    if (every > 0) {
      this.checkpointTimer = setInterval(() => this.checkpointIfWritten(), every);
      this.checkpointTimer.unref();
    }
  }

  /**
   * A passive checkpoint between commits rather than inside one. Passive never
   * waits for readers and never blocks writers; whatever it cannot copy now it
   * copies next time.
   */
  private checkpointIfWritten(): void {
    if (!this.wroteSinceCheckpoint) return;
    this.wroteSinceCheckpoint = false;
    try {
      this.db.exec('PRAGMA wal_checkpoint(PASSIVE)');
      this.checkpoints++;
    } catch (err) {
      console.warn(`  ⚠️  WAL checkpoint failed: ${(err as Error).message}`);
    }
  }

  /**
   * Replaces a keyword table whose schema is not the one this SQLite should
   * have (see `ftsSchema`). Checked again under the write lock, because the
   * search worker opens the same file.
   */
  private migrateFtsSchema(fts: { sql: string; contentless: boolean }): void {
    const existing = () => (this.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='chunks_fts'")
      .get() as { sql: string } | undefined)?.sql ?? null;
    if (!ftsNeedsRecreate(existing(), fts.contentless)) return;
    this.transaction(() => {
      if (!ftsNeedsRecreate(existing(), fts.contentless)) return;
      this.db.exec('DROP TABLE chunks_fts');
      this.db.exec(fts.sql);
      // An explicit mark rather than relying on the count difference: the
      // rebuild in `repairFtsIfStale` must happen even on an empty index.
      this.setMeta('ftsDirty', '1');
    });
    this.statements.clear();
  }

  /** SQLite cannot drop the old UNIQUE(url) without rebuilding the table. */
  /**
   * Cleans up the phantom duplicate that the old `UNIQUE(url)` could create.
   *
   * Under that index a renamed page produced a second row: same `external_id`,
   * different URL. That is exactly why the identity moved to
   * `(source, external_id)` — but the unique index that enforces it then failed
   * on those duplicates. Measured: the table rebuild committed, the index
   * creation threw, and at the *next* start `migratePageIdentity` saw no
   * `UNIQUE(url)` any more, skipped, and failed identically. The database was
   * thereby permanently unstartable.
   *
   * The newest row wins: that is the version the source delivered last.
   */
  private dedupeIdentities(): void {
    const duplicates = this.prepare(
      `SELECT source, external_id FROM pages WHERE external_id IS NOT NULL
       GROUP BY source, external_id HAVING COUNT(*) > 1`,
    ).all() as { source: string; external_id: string }[];
    if (!duplicates.length) return;
    let removed = 0;
    this.transaction(() => {
      const sameId = this.prepare(
        `SELECT id FROM pages WHERE source=? AND external_id=? ORDER BY fetched_at DESC, id DESC`,
      );
      for (const row of duplicates) {
        const ids = sameId.all(row.source, row.external_id) as { id: number }[];
        for (const { id } of ids.slice(1)) { this.deletePage(id); removed++; }
      }
    });
    console.warn(
      `  ℹ️  ${removed} duplicate page(s) cleaned up: ${duplicates.length} item id(s) were in there more\n` +
        `      than once, a remnant of the old URL identity. The newest version has been kept.`,
    );
  }

  private migratePageIdentity(): void {
    const indexes = this.prepare('PRAGMA index_list(pages)').all() as { name: string; unique: number }[];
    const globalUrl = indexes.some((index) => {
      if (!index.unique) return false;
      const columns = this.prepare('SELECT name FROM pragma_index_info(?)').all(index.name) as { name: string }[];
      return columns.length === 1 && columns[0]?.name === 'url';
    });
    if (!globalUrl) return;
    this.db.exec('PRAGMA foreign_keys = OFF');
    try {
      this.transaction(() => {
        const definition = SCHEMA.slice(SCHEMA.indexOf('CREATE TABLE IF NOT EXISTS pages ('), SCHEMA.indexOf('CREATE TABLE IF NOT EXISTS chunks ('));
        this.db.exec(definition.replace('IF NOT EXISTS pages', 'pages_new'));
        this.db.exec(`INSERT INTO pages_new(id,url,source,title,description,language,fetched_at,source_updated,content_hash,input_hash,external_id,embed_model)
          SELECT id,url,source,title,description,language,fetched_at,source_updated,content_hash,input_hash,external_id,embed_model FROM pages;
          DROP TABLE pages;
          ALTER TABLE pages_new RENAME TO pages;`);
        this.db.exec(SCHEMA);
        if (this.prepare('PRAGMA foreign_key_check').all().length) {
          throw new Error('Page identity migration broke a reference; changes rolled back.');
        }
      });
    } finally {
      this.db.exec('PRAGMA foreign_keys = ON');
    }
  }

  /**
   * Something was written, but no vector changed.
   *
   * The search worker falls back to a *full* cache reset when `PRAGMA
   * data_version` moves up while `vectorRevision` stays the same — that is the
   * safety net for writers outside the app. A write on *our* side that touches
   * only metadata looked exactly like that: the branch in `updatePageMetadata`
   * that updates only `input_hash` did commit but marked nothing, after which
   * every question during a resumed run read the complete vector cache from
   * disk again. This bump says "it was me, and nothing about the vectors has
   * changed".
   */
  private bumpRevision(): number {
    const revision = Number(this.getMeta('vectorRevision') ?? 0) + 1;
    this.setMeta('vectorRevision', String(revision));
    if (this.statsCache) this.statsCache.stale = true;
    return revision;
  }

  /** One durable change marker per page; the search worker sees it too. */
  private recordChange(pageId: number): void {
    this.markChanged(pageId, this.bumpRevision());
  }

  /**
   * The marker without the bump, for a batch that shares one revision.
   *
   * The marker itself may never be skipped, not even when a whole source goes:
   * `loadVectors` evicts exactly what `vector_changes` names, so a page that is
   * gone but not named keeps its vectors in the search worker's cache — and
   * those then score in a top-K that `getChunks` can no longer resolve.
   */
  private markChanged(pageId: number, revision: number): void {
    this.prepare(`INSERT INTO vector_changes(page_id, revision) VALUES(?, ?)
      ON CONFLICT(page_id) DO UPDATE SET revision = excluded.revision`).run(pageId, revision);
  }

  /**
   * Chunks that were written by a Node without FTS5 have no keyword rows, and
   * deletions without FTS5 leave orphans behind instead. Anyone who switches
   * between Node builds would then permanently get half search results, without
   * anything reporting it. If they diverge: rebuild.
   */
  /**
   * Marking instead of counting.
   *
   * The old test compared `COUNT(chunks)` with `COUNT(chunks_fts)` and thereby
   * missed every divergence with an equal count — exactly what the documented
   * scenario produces. On a Node without FTS5 `removeChunksOfPage` leaves the
   * FTS rows standing and `upsertPage` writes no new ones: the count stays the
   * same, but `chunks.id` is never reused, so `chunks_fts` points at dead
   * rowids. BM25 then yields a phantom id that `getChunks` can do nothing with,
   * new content is permanently unfindable by keyword, and with a source filter
   * the join filters the whole BM25 half away.
   *
   * The writer that sets this flag has `hasFts === false` and therefore never
   * touches `chunks_fts`; the reader that clears it has FTS5. Exact instead of
   * heuristic — and it saves a `BEGIN IMMEDIATE` plus two counts over the full
   * table on *every* open.
   */
  private markFtsDirty(): void {
    if (!this.hasFts) this.setMeta('ftsDirty', '1');
  }

  private repairFtsIfStale(): void {
    // Two signals, because they cover different cases. The marker catches our
    // own writes on a Node without FTS5: those leave the count the same but
    // produce dead rowids, and a count does not see that. The count catches
    // what happened outside the app — another process, a manual intervention —
    // because no marker knows about that.
    //
    // Counting happens outside a transaction. It used to be inside `BEGIN
    // IMMEDIATE`, so every open grabbed the write lock, even when there was
    // nothing to repair: measured 5183 ms before the constructor gave up while
    // a bulk upload held the lock. A restart of the server or of the search
    // worker thereby fell over on something that was otherwise fine. If the
    // counts differ, they are established again inside the transaction.
    const dirty = this.getMeta('ftsDirty') === '1';
    const count = () => ({
      chunks: (this.prepare('SELECT COUNT(*) n FROM chunks').get() as { n: number }).n,
      // `_docsize` has exactly one row per indexed chunk and is a plain table;
      // counting the FTS table itself walks the index. Measured 42 ms at
      // 100,000 chunks against 1 ms (old schema; 10 ms contentless).
      indexed: (this.prepare('SELECT COUNT(*) n FROM chunks_fts_docsize').get() as { n: number }).n,
    });
    // And nothing is written on the clean path. Clearing a flag that is already
    // clear still takes the write lock, because `setMeta` runs in autocommit:
    // measured with another connection holding `BEGIN IMMEDIATE`, the
    // constructor gave up after 5233 ms with "database is locked" while a plain
    // read on the same file took 0 ms throughout. The search worker is supposed
    // to restart after an OOM, and an OOM is most likely *during* a bulk
    // upload — exactly when that lock is held.
    if (!dirty) {
      const first = count();
      if (!needsFtsRebuild(dirty, first.chunks, first.indexed)) return;
    }

    let repaired: { chunks: number; indexed: number } | null = null;
    this.transaction(() => {
      // Count again inside the lock: a concurrent index run may have committed
      // between the check above and this point, and then the server would do a
      // full rebuild on the basis of a difference that no longer exists.
      const { chunks, indexed } = count();
      this.setMeta('ftsDirty', '0');
      if (!needsFtsRebuild(dirty, chunks, indexed)) return;

      this.db.exec('DELETE FROM chunks_fts');
      this.db.exec(
        `INSERT INTO chunks_fts(rowid, text, heading, title)
         SELECT c.id, c.text, c.heading, p.title
         FROM chunks c JOIN pages p ON p.id = c.page_id`,
      );
      repaired = { chunks, indexed };
    });

    // Report outside the transaction: writing to the console while you hold the
    // write lock holds up a concurrent index run unnecessarily.
    const h = repaired as { chunks: number; indexed: number } | null;
    if (h) {
      console.warn(
        `  ℹ️  Keyword index was out of step (${h.indexed} of ${h.chunks} chunks); rebuilt.`,
      );
    }
  }

  /**
   * Counts up on every change by whatever process — the only way to notice that
   * *another* process (e.g. a concurrent push) has modified the index.
   */
  private dataVersion(): number {
    const row = this.prepare('PRAGMA data_version').get() as { data_version: number };
    return row.data_version;
  }

  /**
   * Did anyone outside this connection write since we last looked?
   *
   * Measured: `PRAGMA data_version` stands still for our *own* commits (20 of
   * them: delta 0) and moves for another connection's. On a connection that
   * writes, every movement is therefore a stranger — the search worker only
   * reads — and this is the only place in the app where one can be recognized
   * at all. A reader cannot: its own `data_version` moves for our commits too,
   * and it coalesces (20 commits with no read in between move it by 1), so a
   * foreign write that lands in the same window as one of ours is invisible
   * there. See `cacheDecision`, which resets on this count.
   *
   * Called inside the write transaction, so the count and the change it warns
   * about become visible together.
   */
  private lastSeenDataVersion: number | null = null;
  private noteForeignWrites(): void {
    const now = this.dataVersion();
    if (this.lastSeenDataVersion !== null && this.lastSeenDataVersion !== now) {
      this.setMeta('foreignWrites', String(Number(this.getMeta('foreignWrites') ?? 0) + 1));
    }
    this.lastSeenDataVersion = now;
  }

  /** Runs `work` in one transaction, so half-finished work never stays behind. */
  private transaction<T>(work: () => T): T {
    // IMMEDIATE grabs the write lock right away: otherwise SQLite only discovers
    // the conflict at the first write and upgrading is no longer possible.
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.noteForeignWrites();
      const result = work();
      this.db.exec('COMMIT');
      this.ownCommits++;
      this.wroteSinceCheckpoint = true;
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  close(): void {
    if (this.checkpointTimer) clearInterval(this.checkpointTimer);
    this.checkpointTimer = null;
    this.statements.clear();
    this.vectorCache = null;
    this.arena = null;
    this.statsCache = null;
    this.db.close();
  }

  getMeta(key: string): string | null {
    const row = this.prepare('SELECT value FROM meta WHERE key = ?').get(key) as
      | { value: string }
      | undefined;
    return row?.value ?? null;
  }

  setMeta(key: string, value: string): void {
    this
      .prepare(
        'INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      )
      .run(key, value);
  }

  /**
   * What is stored about this page, for the question "does this have to be done
   * again?". `null` = unknown page.
   *
   * `embedModel` belongs with it and not just the hash: if you switch embed
   * model, the existing vectors are unusable (`loadVectors` filters them out)
   * and the same content has to be done again after all. Without that field a
   * model switch would silently produce an index in which nothing can be found.
   */
  pageState(key: PageKey): {
    sourceUpdated: number | null;
    hash: string | null;
    inputHash: string | null;
    embedModel: string;
    url: string;
    title: string;
    externalId: string | null;
  } | null {
    const row = this.findPage(key);
    if (!row) return null;
    return {
      sourceUpdated: row.source_updated,
      hash: row.content_hash,
      inputHash: row.input_hash,
      embedModel: row.embed_model,
      url: row.url,
      title: row.title,
      externalId: row.external_id,
    };
  }

  /**
   * The row belonging to this identity. `externalId` comes first: *that* is
   * what the source means as the identity, and it is the only thing that
   * survives a rename. Without an id the URL remains.
   */
  private findPage(key: PageKey):
    | {
        id: number;
        url: string;
        title: string;
        source_updated: number | null;
        content_hash: string | null;
        input_hash: string | null;
        embed_model: string;
        external_id: string | null;
      }
    | undefined {
    for (const { sql, params } of pageQueries(key)) {
      const row = this.prepare(sql).get(...params) as never;
      if (row) return row;
    }
    return undefined;
  }

  /** Replaces a page plus all of its chunks atomically. */
  upsertPage(
    page: {
      url: string;
      source: string;
      title: string;
      description: string;
      language: string | null;
      /** Which embed model `embeddings` was made with; see the column comment. */
      embedModel?: string;
      /** What the source says about the last change; `null` when it says nothing. */
      sourceUpdated?: number | null;
      /** See the column comment: this decides resuming and replacing. */
      contentHash?: string | null;
      inputHash?: string | null;
      /** The id the source gives this item; the identity within that source. */
      externalId?: string | null;
    },
    chunks: Chunk[],
    embeddings: Float32Array[],
  ): void {
    this.transaction(() => {
      const existing = this.findPage({
        source: page.source,
        url: page.url,
        externalId: page.externalId ?? null,
      });
      const values = [page.url, page.source, page.title, page.description, page.language,
        Date.now(), page.embedModel ?? '', page.sourceUpdated ?? null,
        page.contentHash ?? null, page.externalId ?? null, page.inputHash ?? null];
      const pageId = existing?.id ?? Number(this.prepare(
        `INSERT INTO pages(url, source, title, description, language, fetched_at, embed_model, source_updated, content_hash, external_id, input_hash)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`).get(...values)!.id);
      if (existing) {
        this.prepare(`UPDATE pages SET url=?, source=?, title=?, description=?, language=?,
          fetched_at=?, embed_model=?, source_updated=?, content_hash=?, external_id=?, input_hash=? WHERE id=?`)
          .run(...values, pageId);
      }

      // Only the difference is written: a re-index used to delete and reinsert
      // every chunk and FTS row even when one paragraph of forty changed. The
      // FTS row carries the page title, though, so a new title still rewrites
      // every row of the page.
      const old = existing && existing.title === page.title
        ? (this.prepare('SELECT id, ordinal, heading, anchor_url, text, embedding FROM chunks WHERE page_id = ?')
          .all(pageId) as { id: number; ordinal: number; heading: string; anchor_url: string; text: string; embedding: Uint8Array | null }[])
        : [];
      if (existing && existing.title !== page.title) this.removeChunksOfPage(pageId);
      const plan = planChunkRewrite(old.map((r) => ({ ...r, anchorUrl: r.anchor_url })), chunks);
      const blobOf = (i: number) => {
        const vec = embeddings[i];
        // Only its own part of the buffer: a Float32Array can be a view on a
        // larger whole, and then the wrong dimension would land here.
        return vec ? toBlob(vec) : null;
      };

      const insertChunk = this.prepare(
        `INSERT INTO chunks(page_id, ordinal, heading, anchor_url, text, embedding)
         VALUES(?, ?, ?, ?, ?, ?)`,
      );
      const insertFts = this.hasFts
        ? this.prepare('INSERT INTO chunks_fts(rowid, text, heading, title) VALUES(?, ?, ?, ?)')
        : null;
      const deleteFts = this.hasFts ? this.prepare('DELETE FROM chunks_fts WHERE rowid = ?') : null;
      // Without FTS5 we write no keyword rows, so the index lags behind.
      this.markFtsDirty();

      // Whether the search worker has to drop this page's cached matrix. Rows
      // that come or go and a vector that differs count; an ordinal does not,
      // because the cache holds vectors and not their order on the page.
      let vectorsChanged = plan.insert.length > 0 || plan.remove.length > 0;
      const byId = new Map(old.map((r) => [r.id, r]));
      for (const { index, id, ordinalChanged } of plan.keep) {
        const blob = blobOf(index);
        const stored = byId.get(id)!.embedding;
        const same = blob === null ? stored === null : stored !== null && Buffer.from(blob).equals(stored);
        if (!same) {
          this.prepare('UPDATE chunks SET embedding = ?, ordinal = ? WHERE id = ?').run(blob, chunks[index]!.ordinal, id);
          vectorsChanged = true;
        } else if (ordinalChanged) {
          this.prepare('UPDATE chunks SET ordinal = ? WHERE id = ?').run(chunks[index]!.ordinal, id);
        }
      }
      const removeChunk = this.prepare('DELETE FROM chunks WHERE id = ?');
      for (const id of plan.remove) {
        deleteFts?.run(id);
        removeChunk.run(id);
      }
      for (const i of plan.insert) {
        const chunk = chunks[i]!;
        const info = insertChunk.run(pageId, chunk.ordinal, chunk.heading, chunk.anchorUrl, chunk.text, blobOf(i));
        insertFts?.run(Number(info.lastInsertRowid), chunk.text, chunk.heading, page.title);
      }
      // `recordChange` evicts this page from the search worker's cache; a page
      // whose vectors all stayed put only needs the revision to move, so the
      // worker does not mistake the commit for a foreign writer.
      if (vectorsChanged || !existing) this.recordChange(pageId);
      else this.bumpRevision();
    });
  }

  private removeChunksOfPage(pageId: number): void {
    // Without FTS5 the keyword rows stay behind and will soon point at rowids
    // that no longer exist.
    this.markFtsDirty();
    if (this.hasFts) {
      const ids = this.prepare('SELECT id FROM chunks WHERE page_id = ?').all(pageId) as {
        id: number;
      }[];
      const delFts = this.prepare('DELETE FROM chunks_fts WHERE rowid = ?');
      for (const { id } of ids) delFts.run(id);
    }
    this.prepare('DELETE FROM chunks WHERE page_id = ?').run(pageId);
  }

  /** How many pages this source has in the index. */
  countPages(source: string): number {
    return (
      this.prepare('SELECT COUNT(*) n FROM pages WHERE source = ?').get(source) as { n: number }
    ).n;
  }

  /**
   * Explicitly removes a whole source; an incomplete upload is never a delete
   * instruction.
   *
   * In batches, and that is not tidiness. It used to be one transaction over
   * every page of the source, with a `meta` rewrite per page through
   * `recordChange`. Measured on 20,000 pages / 80,000 chunks: 1413 ms with the
   * write lock held from beginning to end and 54 MiB of WAL that could not be
   * checkpointed before the commit, against 605 ms and 5.4 MiB in batches of
   * 256 — with the lock handed back 78 times, so a question or an upload waits
   * one batch and not a whole source. Both figures grow with the source; only
   * the first one does so in the WAL. See `PAGES_PER_REMOVE_BATCH`.
   *
   * The revision bump per page went with it: 20,000 `meta` rewrites became 78,
   * because the revision only has to move forward.
   *
   * The price is that removing is no longer one atomic act: a crash halfway
   * leaves the rest of the source behind. That is recoverable and invisible —
   * the next start prunes it again — whereas a write lock held for the length
   * of a whole source is neither.
   */
  removeSource(source: string): number {
    // The list is taken once, like it used to be, so the returned count is the
    // number of pages this source had when the removal started. `src/app.ts`
    // prints that per source.
    const ids = (this.prepare('SELECT id FROM pages WHERE source = ?').all(source) as { id: number }[])
      .map((row) => row.id);
    for (let from = 0; from < ids.length; from += PAGES_PER_REMOVE_BATCH) {
      const batch = ids.slice(from, from + PAGES_PER_REMOVE_BATCH);
      this.transaction(() => {
        // One bump for the whole batch: the revision only has to move forward,
        // and rewriting the `meta` row per page was the second half of the
        // cost. Every page does get its own `vector_changes` row.
        const revision = this.bumpRevision();
        for (const id of batch) {
          this.removeChunksOfPage(id);
          this.prepare('DELETE FROM pages WHERE id = ?').run(id);
          this.markChanged(id, revision);
        }
      });
    }
    return ids.length;
  }

  private deletePage(id: number): void {
    this.removeChunksOfPage(id);
    this.prepare('DELETE FROM pages WHERE id = ?').run(id);
    this.recordChange(id);
  }

  removePage(key: PageKey): boolean {
    return this.transaction(() => {
      const row = this.findPage(key);
      if (!row) return false;
      this.deletePage(row.id);
      return true;
    });
  }

  /** A move or a new date changes no embedding. */
  updatePageMetadata(key: PageKey, url: string, updated: number | null, inputHash?: string): boolean {
    // Decide without the lock first; see `metadataWrite`. Inside the
    // transaction the row is read again, because a concurrent upload may have
    // committed in between.
    const before = this.findPage(key);
    if (!before || metadataWrite(before, url, updated, key.externalId, inputHash) === 'none') return false;
    return this.transaction(() => {
      const row = this.findPage(key);
      if (!row) return false;
      const changed = metadataWrite(row, url, updated, key.externalId) === 'full';
      if (!changed) {
        if (inputHash && row.input_hash !== inputHash) {
          this.prepare('UPDATE pages SET input_hash=? WHERE id=?').run(inputHash, row.id);
          // Do mark it, even though no vector changes: without this bump
          // `data_version` moves up while `vectorRevision` stays the same, and
          // the search worker reads *that* as "a stranger wrote" — upon which it
          // throws away the whole vector cache. On a resumed run over thousands
          // of unchanged items that happens per commit.
          this.bumpRevision();
        }
        return false;
      }
      if (row.url !== url) {
        const chunks = this.prepare('SELECT id, anchor_url FROM chunks WHERE page_id=?').all(row.id) as { id: number; anchor_url: string }[];
        const update = this.prepare('UPDATE chunks SET anchor_url=? WHERE id=?');
        for (const chunk of chunks) update.run(rewriteAnchor(row.url, url, chunk.anchor_url), chunk.id);
      }
      this.prepare('UPDATE pages SET url=?, source_updated=?, external_id=?, fetched_at=? WHERE id=?')
        .run(url, updated, key.externalId ?? row.external_id, Date.now(), row.id);
      if (inputHash) this.prepare('UPDATE pages SET input_hash=? WHERE id=?').run(inputHash, row.id);
      // Only the anchor URLs of the chunks can have changed here; the vectors
      // cannot. `recordChange` would throw that page out of the cache, and that
      // is exactly what this function wants to keep cheap.
      if (row.url !== url) this.recordChange(row.id);
      else this.bumpRevision();
      return true;
    });
  }

  /** Only vectors from this item and this model; a changed title changes the key. */
  reusableEmbeddings(key: PageKey, model: string): Map<string, Float32Array> {
    const page = this.findPage(key);
    if (!page || page.embed_model !== model) return new Map();
    const rows = this.prepare('SELECT heading,text,embedding FROM chunks WHERE page_id=? AND embedding IS NOT NULL')
      .all(page.id) as { heading: string; text: string; embedding: Uint8Array }[];
    return new Map(rows.map((row) => [embeddableText({ pageTitle: page.title, heading: row.heading, text: row.text }),
      toVector(row.embedding)]));
  }

  /**
   * The sources as they are in the config, in config order. Everything that
   * shows a source name should pass through here.
   *
   * There is no layer underneath this any more: the app does not crawl, so
   * there is no "title the crawl saw" to lay over it. That whole mechanism (the
   * `meta` key `siteTitle:`, the override map, the precedence rules) has
   * disappeared along with crawling. Adjusting a title in the config therefore
   * takes effect right at the next start.
   */
  private declared: { id: string; title: string }[] = [];

  setSources(sources: { id: string; title: string }[]): void {
    this.declared = sources.map((s) => ({ ...s }));
    this.statsCache = null;
  }

  /** What the visitor reads. An unknown id falls back to the id itself. */
  sourceTitle(id: string): string {
    return this.declared.find((s) => s.id === id)?.title ?? id;
  }

  /** Which source ids actually have pages in the index. */
  sourceIds(): string[] {
    return (
      this.prepare('SELECT DISTINCT source FROM pages ORDER BY source').all() as {
        source: string;
      }[]
    ).map((r) => r.source);
  }

  /**
   * Throws away everything of sources that are no longer in the config. This is
   * the only place that erases a whole source, so it returns *what* is gone and
   * not just how much — the count alone is indistinguishable from a source you
   * just removed yourself.
   */
  pruneSourcesExcept(sources: Set<string>): { source: string; pages: number }[] {
    const unknown = this.sourceIds().filter((id) => !sources.has(id));
    return unknown.map((source) => ({ source, pages: this.removeSource(source) }));
  }

  /**
   * What is in the index, broken down per source. For the statistics page.
   *
   * Deliberately not part of `stats()`: that is requested every 15 seconds by
   * every open tab, and this count runs over the chunks. On 800,000 chunks that
   * is hundreds of milliseconds — fine when someone explicitly asks for it, not
   * as background noise.
   */
  detailedStats(): SourceStats[] {
    const rows = this
      .prepare(
        `SELECT p.source,
                COUNT(DISTINCT p.id)   AS pages,
                COUNT(c.id)            AS chunks,
                MIN(p.source_updated)  AS oldest,
                MAX(p.source_updated)  AS newest,
                COUNT(DISTINCT CASE WHEN p.source_updated IS NULL THEN p.id END) AS withoutDate,
                MAX(p.fetched_at)      AS lastUploaded
         FROM pages p LEFT JOIN chunks c ON c.page_id = p.id
         GROUP BY p.source`,
      )
      .all() as {
      source: string;
      pages: number;
      chunks: number;
      oldest: number | null;
      newest: number | null;
      withoutDate: number;
      lastUploaded: number | null;
    }[];

    const perSource = new Map(rows.map((r) => [r.source, r]));
    // From the config, so that a source that is still empty is on the page too
    // — the same reason as with `stats()`. A source that does have rows but is
    // no longer in the config would be invisible, and that is exactly the case
    // you want to see: it disappears at the next start.
    // One shape for both cases; otherwise the division was in there twice, and
    // that is exactly the kind of line that diverges at the next change.
    const toRow = (
      id: string,
      title: string,
      inConfig: boolean,
      r: (typeof rows)[number] | undefined,
    ): SourceStats => ({
      id,
      title,
      inConfig,
      pages: r?.pages ?? 0,
      chunks: r?.chunks ?? 0,
      chunksPerPage: r && r.pages ? r.chunks / r.pages : 0,
      oldestUpdate: r?.oldest ?? null,
      newestUpdate: r?.newest ?? null,
      withoutDate: r?.withoutDate ?? 0,
      lastUpload: r?.lastUploaded ?? null,
    });

    const out: SourceStats[] = this.declared.map((d) => {
      const r = perSource.get(d.id);
      perSource.delete(d.id);
      return toRow(d.id, d.title, true, r);
    });
    for (const r of perSource.values()) out.push(toRow(r.source, r.source, false, r));
    return out;
  }

  stats(): IndexStats {
    const version = this.dataVersion();
    const now = Date.now();
    const cached = this.statsCache;
    if (cached && statsCacheUsable({ ...cached, chunks: cached.value.chunks }, version, now)) return cached.value;
    const pages = (this.prepare('SELECT COUNT(*) n FROM pages').get() as { n: number }).n;
    const chunks = (this.prepare('SELECT COUNT(*) n FROM chunks').get() as { n: number }).n;
    const perSource = new Map(
      (
        this.prepare('SELECT source, COUNT(*) n FROM pages GROUP BY source').all() as {
          source: string;
          n: number;
        }[]
      ).map((r) => [r.source, r.n]),
    );
    // From the config and not from `pages`: a source with nothing in it yet must
    // be visible, because that is exactly the source you push to first. If it
    // were not in this list, you could not pick it anywhere.
    const sources = this.declared.map((s) => ({
      id: s.id,
      title: s.title,
      pages: perSource.get(s.id) ?? 0,
    }));
    const last = this.prepare('SELECT MAX(fetched_at) AS last FROM pages').get()!.last;
    const models = this.prepare("SELECT DISTINCT embed_model AS model FROM pages WHERE embed_model != ''").all() as { model: string }[];
    const value: IndexStats = {
      pages,
      chunks,
      sources,
      lastIndexedAt: last ? Number(last) : null,
      embedModel: models.length === 1 ? models[0]!.model : null,
    };
    this.statsCache = { version, at: now, stale: false, value };
    return value;
  }

  /** BM25 candidates; a lower score = a better match, so we flip the sign. */
  keywordSearch(
    question: string,
    limit: number,
    sources: Set<string> | null = null,
  ): { id: number; score: number }[] {
    if (!this.hasFts) return [];
    const terms = ftsTerms(question);
    if (!terms.length) return [];
    try {
      // The two joins are there only to be able to filter on source, and cost
      // two index lookups per hit. Without a filter they were pure overhead: on
      // 800,000 chunks one search took 6.3 seconds because of them, the vast
      // majority of which was joins that did nothing.
      //
      // The filter stays inside the query and not behind it, for the same reason
      // as with `vectorSearch`: `LIMIT` would otherwise apply to the unfiltered
      // list.
      const sql = sources
        ? `SELECT f.rowid AS id, bm25(chunks_fts, 1.0, 2.0, 1.5) AS score
           FROM chunks_fts f
           JOIN chunks c ON c.id = f.rowid
           JOIN pages p ON p.id = c.page_id
           WHERE chunks_fts MATCH ? AND p.source IN (SELECT value FROM json_each(?))
           ORDER BY score LIMIT ?`
        : `SELECT f.rowid AS id, bm25(chunks_fts, 1.0, 2.0, 1.5) AS score
           FROM chunks_fts f
           WHERE chunks_fts MATCH ? ORDER BY score LIMIT ?`;
      const run = (query: string) => (this.prepare(sql).all(query, ...(sources ? [JSON.stringify([...sources])] : []), limit) as {
        id: number;
        score: number;
      }[]).map((r) => ({ id: r.id, score: -r.score }));
      // The pruned query first; a short answer may be short only because rows
      // that match nothing but common terms were left out, so then the full
      // query decides after all. See `pruneCommonTerms`.
      const pruned = this.pruneTerms(terms);
      if (pruned.length < terms.length) {
        const rows = run(ftsQuery(pruned));
        if (rows.length >= limit) return rows;
      }
      return run(ftsQuery(terms));
    } catch (err) {
      // An unparseable FTS query is user input, not a failure. Everything else
      // (lock, corruption, I/O) must not silently degrade to vector-only.
      if (/fts5|syntax error/i.test((err as Error).message)) return [];
      throw err;
    }
  }

  /**
   * The terms of a keyword query minus those in at least half of all chunks.
   * The frequencies are cached per state of the index, so a question costs one
   * `data_version` read plus a vocab lookup per new term.
   */
  private pruneTerms(terms: string[]): string[] {
    const key = `${this.dataVersion()}:${this.ownCommits}`;
    if (this.ftsFreq?.key !== key) {
      const total = (this.prepare('SELECT COUNT(*) n FROM chunks_fts_docsize').get() as { n: number }).n;
      this.ftsFreq = { key, total, df: new Map() };
    }
    const freq = this.ftsFreq;
    if (freq.total < this.ftsPruneMinDocs) return terms;
    const lookup = this.prepare('SELECT doc FROM temp.chunks_fts_vocab WHERE term = ?');
    const df = terms.map((term) => {
      let n = freq.df.get(term);
      if (n === undefined) {
        // A term the tokenizer would still split or fold ("proj-123", "café")
        // is not in the vocabulary as such: 0, so it is kept. Keeping is the
        // safe direction.
        n = (lookup.get(term) as { doc: number } | undefined)?.doc ?? 0;
        freq.df.set(term, n);
      }
      return n;
    });
    return pruneCommonTerms(terms, df, freq.total);
  }

  /**
   * Makes the next push re-chunk every page when the chunk settings or the
   * extractor changed since the index was built; see `indexFingerprintAction`.
   * Returns how many pages were reset.
   */
  applyIndexFingerprint(fingerprint: string): number {
    const action = indexFingerprintAction(this.getMeta('indexFingerprint'), fingerprint);
    if (action === 'keep') return 0;
    let reset = 0;
    this.transaction(() => {
      if (action === 'reset') {
        reset = Number(this.prepare(
          'UPDATE pages SET content_hash = NULL, input_hash = NULL WHERE content_hash IS NOT NULL OR input_hash IS NOT NULL',
        ).run().changes);
        // Metadata only: no vector moved, but the commit must not read as a
        // foreign write to the search worker.
        this.bumpRevision();
      }
      this.setMeta('indexFingerprint', fingerprint);
    });
    if (reset) {
      console.warn(
        `  ℹ️  The chunk settings or the extractor changed since the index was built: ${reset} page(s)\n` +
          `      will be chunked again on their next push. Unchanged passages keep their vectors.`,
      );
    }
    return reset;
  }

  /**
   * Source filter before vector I/O; the budget bounds the matrices, large
   * pages stream.
   */
  private *loadVectors(model: string, sources: Set<string> | null, cancelled: () => boolean): Generator<VectorBlock> {
    const check = () => { if (cancelled()) throw new DOMException('Search cancelled', 'AbortError'); };
    check();
    if (sources && !sources.size) return;
    const dataVersion = this.dataVersion();
    const revision = Number(this.getMeta('vectorRevision') ?? 0);
    // Published by whichever connection writes; see `noteForeignWrites`. A
    // reader cannot see a stranger by itself once one of our own writes lands
    // in the same window.
    const foreignWrites = Number(this.getMeta('foreignWrites') ?? 0);
    if (this.arena === undefined) this.arena = this.maxVectorCacheBytes > 0 ? createArena(this.maxVectorCacheBytes) : null;
    const arena = this.arena;
    const release = (blocks: VectorBlock[]) => {
      for (const block of blocks) if (block instanceof ArenaBlock) block.arena.free(block.slot);
    };
    let cache = this.vectorCache;
    const decision = cacheDecision(cache, model, revision, dataVersion, foreignWrites);
    // `|| !cache` is there for the type check: with an empty cache
    // `cacheDecision` always returns 'reset', but `tsc` does not know that.
    if (decision === 'reset' || !cache) {
      arena?.reset();
      cache = this.vectorCache = {
        model, revision, dataVersion, foreignWrites, pages: new Map(), bytes: 0, pageIds: new LruMap(16),
      };
    } else if (decision === 'invalidate') {
      for (const row of this.prepare('SELECT page_id FROM vector_changes WHERE revision > ?').iterate(cache.revision)) {
        check();
        const id = Number(row.page_id);
        const old = cache.pages.get(id);
        if (old) { cache.bytes -= old.bytes; cache.pages.delete(id); release(old.blocks); }
      }
      cache.revision = revision;
      cache.dataVersion = dataVersion;
      cache.pageIds.clear();
    }
    // Only here, before the first block is handed out: compaction moves
    // matrices, and a block that is being scored must not move under the kernel.
    arena?.compactIfWorthIt();
    // Full is full: do *not* evict to make room.
    //
    // The scan below runs on every search in `ORDER BY id`, and that is the
    // worst case for LRU. Measured with a cache that could hold exactly half of
    // the pages: a 5% hit rate instead of 50%, because every miss threw away
    // exactly the page that was due again a few steps later. At scale (3.3 GB
    // of vectors against `vectorCacheMiB: 512`) that meant a full cold scan for
    // every question, plus the retention and GC pressure of half a gigabyte
    // that yielded nothing.
    //
    // By keeping what is there, the head of the scan stays permanently resident
    // and scores on *every* question. Room comes free via the revision
    // invalidation above; that is the only thing that should evict on
    // substantive grounds.
    const save = (id: number, blocks: VectorBlock[], bytes: number) => {
      if (mayCache(cache.bytes, bytes, this.maxVectorCacheBytes)) {
        cache.pages.set(id, { blocks, bytes }); cache.bytes += bytes;
      } else release(blocks);
    };
    const read = function* (this: Store, ids: number[]): Generator<VectorBlock> {
      // `json_each` and not `IN (?,?,…)`: a placeholder list makes every length
      // a different SQL string, and each one a statement to compile and cache.
      const sql = `SELECT id,page_id,embedding FROM chunks WHERE page_id IN (SELECT value FROM json_each(?))
        AND embedding IS NOT NULL ORDER BY page_id,id`;
      let pageId = -1, dim = 0, rows: { id: number; embedding: Uint8Array }[] = [];
      let blocks: VectorBlock[] = [], bytes = 0, retain = true, finished = false;
      const pageBudget = Math.min(this.maxVectorCacheBytes, 8 * 1024 * 1024);
      const block = (): VectorBlock => {
        const n = rows.length, matrixBytes = n * dim * 4, blockBytes = matrixBytes + n * 8;
        const chunkIds = new Float64Array(n);
        // Straight into the arena when this page can still be cached, so the
        // cached path is scored in place; the check mirrors `save` exactly.
        const slot = arena && retain && bytes + blockBytes <= pageBudget &&
          mayCache(cache.bytes, bytes + blockBytes, this.maxVectorCacheBytes) ? arena.alloc(matrixBytes) : null;
        const plain = slot ? null : new Uint8Array(matrixBytes);
        try {
          // One copy, from the SQLite blob into the matrix. `toVector` first
          // made a Float32Array of its own and `matrix.set` then copied that
          // again: measured 19% of a cold load. The arena view is taken after
          // `alloc`, because a `grow` detaches older ones.
          const target = slot ? new Uint8Array(arena!.memory.buffer, slot.offset, matrixBytes) : plain!;
          rows.forEach((row, i) => {
            check();
            target.set(row.embedding, i * dim * 4);
            chunkIds[i] = row.id;
          });
        } catch (err) {
          if (slot) arena!.free(slot);
          throw err;
        }
        // No radius any more: it fed the block bound in `topKFromBlocks`, which
        // pruned nothing, and computing it was a second full pass over every
        // vector — 31.8 ms per cold load of 100,000 rows at 512 dimensions.
        const value: VectorBlock = slot
          ? new ArenaBlock(chunkIds, dim, slot, arena!)
          : { ids: chunkIds, matrix: new Float32Array(plain!.buffer), dim };
        bytes += blockBytes;
        // Freeing only marks the slot: the data stays put until the next
        // compaction, which never runs in the middle of a search, so the block
        // can still be scored after this.
        if (bytes > pageBudget) { retain = false; release(blocks); blocks = []; }
        if (retain) blocks.push(value);
        else release([value]);
        rows = [];
        return value;
      };
      try {
        for (const raw of this.prepare(sql).iterate(JSON.stringify(ids))) {
          check();
          const row = raw as unknown as { id: number; page_id: number; embedding: Uint8Array };
          const nextDim = row.embedding.byteLength / 4;
          if (!Number.isInteger(nextDim) || nextDim <= 0) continue;
          if (rows.length && (row.page_id !== pageId || dim !== nextDim || rows.length >= 128 || (rows.length + 1) * dim * 4 > 1024 * 1024)) yield block();
          if (row.page_id !== pageId) {
            if (retain && pageId !== -1) save(pageId, blocks, bytes);
            pageId = row.page_id; blocks = []; bytes = 0; retain = true;
          }
          dim = nextDim; rows.push(row);
        }
        if (rows.length) yield block();
        if (retain && pageId !== -1) save(pageId, blocks, bytes);
        finished = true;
      } finally {
        // Cancelled halfway through a page: its arena slots belong to nobody.
        if (!finished) release(blocks);
      }
    }.bind(this);
    const key = sources?.size ? JSON.stringify([...sources].sort()) : '*';
    let pageIds = cache.pageIds.get(key);
    if (!pageIds) {
      const sql = `SELECT id FROM pages WHERE embed_model=?${sources?.size ? ' AND source IN (SELECT value FROM json_each(?))' : ''} ORDER BY id`;
      const rows = this.prepare(sql).all(...(sources?.size ? [model, JSON.stringify([...sources])] : [model])) as { id: number }[];
      pageIds = Float64Array.from(rows, (row) => Number(row.id));
      check();
      cache.pageIds.set(key, pageIds);
    }
    const pending: number[] = [];
    for (const id of pageIds) {
      check();
      const hit = cache.pages.get(id);
      if (hit) {
        // Handle earlier ids first: equal scores keep a stable order.
        if (pending.length) { yield* read(pending); pending.length = 0; }
        // Do not reorder: the order *is* the scan order, and on a sequential
        // scan LRU reordering makes the cache worthless (see `save`). The Map
        // therefore stays as it was filled.
        yield* hit.blocks;
      } else {
        pending.push(id);
        if (pending.length >= 128) { yield* read(pending); pending.length = 0; }
      }
    }
    if (pending.length) yield* read(pending);
  }

  /** Top-K without a full sort. The server runs this in its search worker. */
  vectorSearch(query: Float32Array, limit: number, model = '', sources: Set<string> | null = null,
    cancelled: () => boolean = () => false): { id: number; score: number }[] {
    if (limit <= 0) return [];
    return topKFromBlocks(query, this.loadVectors(model, sources, cancelled), limit, () => {
      if (cancelled()) throw new DOMException('Search cancelled', 'AbortError');
    });
  }

  /** One SQLite snapshot prevents an upload from replacing candidate ids in between. */
  searchCandidates(question: string, vector: Float32Array | null, limit: number, model: string,
    sources: Set<string> | null, signal?: AbortSignal, cancelled?: () => boolean) {
    this.db.exec('BEGIN');
    try {
      const vectorHits = vector ? this.vectorSearch(vector, limit, model, sources, cancelled ?? (() => signal?.aborted ?? false)) : [];
      const keywordHits = this.keywordSearch(question, limit, sources);
      const chunks = this.getChunks([...new Set([...vectorHits, ...keywordHits].map((h) => h.id))]);
      return { vectorHits, keywordHits, chunks };
    } finally {
      this.db.exec('COMMIT');
    }
  }

  /**
   * `searchCandidates` for `search()`: both hit lists, fetched once at the
   * ceiling of the candidate budget, plus a `PassageRef` for the first
   * `refsFor` of each list — what the first widening round reads. Further
   * refs come from `passageRefs` only when a round needs them; in the common
   * case one round decides, and looking up 960 chunk rows to use 120 of them
   * cost more than the rest of the search after the vector scan.
   *
   * `stamp` names the snapshot. A later `passageRefs` with a different stamp
   * means the index changed in between: the lists and the refs no longer
   * describe the same data, and `search()` starts over.
   */
  searchPassages(question: string, vector: Float32Array | null, limit: number, model: string,
    sources: Set<string> | null, refsFor = limit, signal?: AbortSignal, cancelled?: () => boolean) {
    this.db.exec('BEGIN');
    try {
      const vectorHits = vector ? this.vectorSearch(vector, limit, model, sources, cancelled ?? (() => signal?.aborted ?? false)) : [];
      const keywordHits = this.keywordSearch(question, limit, sources);
      const ids = [...new Set([...vectorHits.slice(0, refsFor), ...keywordHits.slice(0, refsFor)].map((h) => h.id))];
      return { vectorHits, keywordHits, passages: this.readPassageRefs(ids), stamp: this.snapshotStamp() };
    } finally {
      this.db.exec('COMMIT');
    }
  }

  /** More refs for a later widening round, with the stamp of the snapshot they came from. */
  passageRefs(ids: number[]): { passages: Map<number, PassageRef>; stamp: string } {
    this.db.exec('BEGIN');
    try {
      return { passages: this.readPassageRefs(ids), stamp: this.snapshotStamp() };
    } finally {
      this.db.exec('COMMIT');
    }
  }

  /**
   * What changes whenever the indexed content does: `data_version` for commits
   * by other connections (the search worker never writes), `vectorRevision` for
   * our own — `data_version` does not move for those.
   */
  private snapshotStamp(): string {
    return `${this.dataVersion()}:${this.getMeta('vectorRevision') ?? 0}`;
  }

  private readPassageRefs(ids: number[]): Map<number, PassageRef> {
    const passages = new Map<number, PassageRef>();
    if (!ids.length) return passages;
    const rows = this.prepare(
      `SELECT c.id, c.page_id, c.heading, c.text, p.source, p.source_updated
       FROM chunks c JOIN pages p ON p.id = c.page_id
       WHERE c.id IN (SELECT value FROM json_each(?))`,
    ).all(JSON.stringify(ids)) as {
      id: number; page_id: number; heading: string; text: string; source: string; source_updated: number | null;
    }[];
    for (const r of rows) {
      passages.set(r.id, {
        pageId: r.page_id, source: r.source, heading: r.heading,
        digest: passageDigest(r.text), sourceUpdated: r.source_updated,
      });
    }
    return passages;
  }

  /**
   * One page as a whole: all chunks in order, plus the metadata.
   *
   * For `get_page` in the MCP server. Search yields chunks, and an agent that
   * has found the right page sometimes wants to read *all* of it — a procedure
   * whose steps run across a chunk boundary, a table of which it saw only a
   * part.
   *
   * The chunks overlap (`chunk.overlapChars`), so gluing them together repeats
   * sentences. The deduplication deliberately does *not* happen here: this
   * delivers the rows as they are, and whoever joins them decides what happens
   * to the overlap. That keeps this method usable for something other than text
   * as well.
   */
  pageWithChunks(pageId: number): {
    pageId: number;
    url: string;
    title: string;
    source: string;
    sourceTitle: string;
    sourceUpdated: number | null;
    chunks: { heading: string; text: string }[];
  } | null {
    const page = this.prepare(
      'SELECT id, url, title, source, source_updated FROM pages WHERE id = ?',
    ).get(pageId) as
      | { id: number; url: string; title: string; source: string; source_updated: number | null }
      | undefined;
    if (!page) return null;
    const chunks = this.prepare(
      'SELECT heading, text FROM chunks WHERE page_id = ? ORDER BY ordinal, id',
    ).all(pageId) as { heading: string; text: string }[];
    return {
      pageId: page.id,
      url: page.url,
      title: page.title,
      source: page.source,
      sourceTitle: this.sourceTitle(page.source),
      sourceUpdated: page.source_updated,
      chunks,
    };
  }

  getChunks(ids: number[]): Map<number, StoredChunk> {
    const out = new Map<number, StoredChunk>();
    if (!ids.length) return out;
    // `json_each`: one statement for every list length (see `loadVectors`).
    const rows = this
      .prepare(
        `SELECT c.id, p.id AS page_id, p.url, c.anchor_url, p.title, c.heading, c.text, p.source, p.source_updated
         FROM chunks c JOIN pages p ON p.id = c.page_id
         WHERE c.id IN (SELECT value FROM json_each(?))`,
      )
      .all(JSON.stringify(ids)) as {
      id: number;
      page_id: number;
      url: string;
      anchor_url: string;
      title: string;
      heading: string;
      text: string;
      source: string;
      source_updated: number | null;
    }[];

    for (const r of rows) {
      out.set(r.id, {
        id: r.id,
        pageId: r.page_id,
        source: r.source,
        sourceTitle: this.sourceTitle(r.source),
        sourceUpdated: r.source_updated,
        url: r.url,
        anchorUrl: r.anchor_url,
        pageTitle: r.title,
        heading: r.heading,
        text: r.text,
      });
    }
    return out;
  }

  /**
   * Is there at least one chunk? Every question used to call `stats()` for
   * this, which counts pages and chunks and groups per source whenever the
   * data version moved — and during an upload it moves all the time.
   */
  hasChunks(): boolean {
    return this.prepare('SELECT 1 FROM chunks LIMIT 1').get() !== undefined;
  }
}
