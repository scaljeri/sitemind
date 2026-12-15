import { HELP_SOURCE_ID, HELP_SOURCE_TITLE, withHelpSource } from './config.js';
import type { DatabaseSync } from 'node:sqlite';
import { hash } from 'node:crypto';
import { mkdirSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { Chunk } from './chunk.js';
import { embeddableText } from './chunk.js';
import { LruMap } from './lru-map.js';
import { migrateSchema, openDatabase, openKeywordIndex, type SchemaHost } from './store-schema.js';
import { VectorCache, topKFromBlocks } from './vector-cache.js';
import { GroupCommit, GROUP_COMMIT_DEFAULTS, type GroupCommitOptions, type ItemOutcome } from './group-commit.js';
import { Checkpointer, CHECKPOINTER_DEFAULTS, type CheckpointerOptions } from './checkpointer.js';
import { StoreWriter, type WriterHealth } from './store-writer.js';
import type { RegisteredSource, SourceRegistration } from './source.js';
import { canAccessSource, type SourceAccess } from './authz.js';
import { dimensionError } from './embed-parse.js';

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
   * Legacy field: true for sources declared in config or registered via API.
   * `false` for a source that has rows but no longer has a declaration.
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
   * Every configured or API-registered source, even when nothing is in it yet. Deliberately
   * not `SELECT DISTINCT source FROM pages`: that misses exactly the empty
   * source you want to push to first, and it then appears neither in the
   * source picker of the UI nor in the list `GET /api/upload` returns.
   */
  sources: (RegisteredSource & { pages: number })[];
  lastIndexedAt: number | null;
  embedModel: string | null;
}

interface SourceCounts {
  source: string; pages: number; chunks: number; oldest: number | null;
  newest: number | null; withoutDate: number; lastUploaded: number | null;
  firstModel: string | null; lastModel: string | null;
}

function sourceStats(id: string, title: string, inConfig: boolean, r?: SourceCounts): SourceStats {
  return {
    id, title, inConfig, pages: r?.pages ?? 0, chunks: r?.chunks ?? 0,
    chunksPerPage: r?.pages ? r.chunks / r.pages : 0,
    oldestUpdate: r?.oldest ?? null, newestUpdate: r?.newest ?? null,
    withoutDate: r?.withoutDate ?? 0, lastUpload: r?.lastUploaded ?? null,
  };
}

// Opening and migrating lives in `store-schema.ts`, the vector cache and the
// top-K in `vector-cache.ts`. What they export that callers and tests know
// from this module stays importable from here.
export { SCHEMA_VERSION, ftsNeedsRecreate, ftsSchema, needsFtsRebuild, schemaIsCurrent } from './store-schema.js';
export { cacheDecision, mayCache, topKFromBlocks, type CacheDecision, type VectorBlock } from './vector-cache.js';
export { LruMap } from './lru-map.js';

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

/**
 * How many revisions of deleted-page markers `vector_changes` keeps. A search
 * worker whose cache is further behind than this resets instead of
 * invalidating; one that searched at any point during the last few thousand
 * stored pages never notices. See `Store.pruneVectorChanges`.
 */
export const VECTOR_CHANGES_KEEP = 4096;
/** Prune at most once per this many revisions, so the scan stays incremental. */
export const VECTOR_CHANGES_PRUNE_EVERY = 1024;

/** The new floor for `vector_changes`, or `null` when pruning is not due yet. */
export function vectorChangesFloor(revision: number, floor: number,
  keep = VECTOR_CHANGES_KEEP, every = VECTOR_CHANGES_PRUNE_EVERY): number | null {
  const next = revision - keep;
  return next - floor >= every ? next : null;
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

/**
 * A page whose vectors have a different dimension than the model's pinned one.
 * `indexPage` turns it into a `ModelOutputError` with the next step; the store only
 * knows that the numbers differ.
 */
export class EmbedDimensionConflict extends Error {
  constructor(readonly model: string, readonly dim: number, readonly known: number) {
    super(`Model "${model}" yields ${dim} dimensions while the index contains ${known}.`);
    this.name = 'EmbedDimensionConflict';
  }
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

export class Store {
  private readonly db: DatabaseSync;
  private statements = new LruMap<string, ReturnType<DatabaseSync['prepare']>>(128);
  private prepare(sql: string) {
    const statement = this.statements.get(sql);
    if (statement) return statement;
    const created = this.db.prepare(sql);
    // `run()` reports `lastInsertRowid`, and after a delete from the
    // contentless FTS table that is an internal FTS5 rowid above 2^53. Node 26
    // throws on it instead of rounding, so `run()` itself failed. BigInts for
    // `run()` only, on every statement: rows read with `get`/`all`/`iterate`
    // stay numbers, which every column reader here expects. (Choosing the
    // statements by the shape of their SQL missed any write that is not
    // spelled the expected way.) Callers wrap `changes` and `lastInsertRowid`
    // in `Number()`.
    const run = created.run;
    created.run = function (this: typeof created, ...args: unknown[]) {
      created.setReadBigInts(true);
      try { return (run as (...a: unknown[]) => ReturnType<typeof run>).apply(created, args); } finally {
        created.setReadBigInts(false);
      }
    } as typeof run;
    this.statements.set(sql, created);
    return created;
  }
  /** The cached matrices and their arena; see `vector-cache.ts`. */
  private readonly vectors: VectorCache;
  vectorCacheStats() {
    return this.vectors.stats();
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

  /** The WAL file; its size feeds the checkpoint backstop. */
  private readonly walPath: string;
  private readonly dbFile: string;
  /**
   * Who checkpoints the WAL. `worker` (the default): `checkpoint-worker.js` on
   * its own thread and connection, with `wal_autocheckpoint` 0 on this one.
   * `inline`: SQLite's automatic checkpoint inside a commit plus a passive one
   * on a timer here — the fallback when the worker cannot run or does not keep
   * up. `off`: SQLite's automatic checkpoint and nothing else.
   */
  private checkpointMode: 'worker' | 'inline' | 'off';
  private readonly checkpointOptions: CheckpointerOptions;
  private checkpointer: Checkpointer | null = null;
  /** A worker `fallBackInline` let go of; `close()` still waits for it. */
  private releasedCheckpointer: Checkpointer | null = null;
  private checkpointTimer: ReturnType<typeof setInterval> | null = null;
  private wroteSinceCheckpoint = false;
  /** Timed checkpoints on this thread (inline mode); the worker counts its own. */
  private inlineCheckpoints = 0;
  private commitsSinceBackstop = 0;
  /** How many checkpoints ran, on either path; for the tests, and cheap to keep. */
  get checkpoints(): number {
    return this.inlineCheckpoints + (this.checkpointer?.checkpoints ?? 0);
  }

  private readonly vectorChangesKeep: { keep: number; every: number };

  /** Finished pages waiting for their shared commit; see `group-commit.ts`. */
  private readonly group: GroupCommit;
  /** Set while a group transaction runs: `transaction()` then only runs its work. */
  private inGroup = false;
  /** Commits of groups; for the tests and the benchmark. */
  get groupCommits(): number {
    return this.group.groups;
  }

  constructor(dbPath: string, options: {
    vectorCacheBytes?: number;
    /** Below this many chunks keyword queries are never pruned; see `pruneCommonTerms`. */
    ftsPruneMinDocs?: number;
    /** Interval of the passive WAL checkpoint after writes; 0 leaves it to SQLite alone. */
    checkpointMs?: number;
    /** `false` keeps checkpointing on this thread; see `checkpointMode`. */
    checkpointWorker?: boolean;
    /** The checkpoint worker's other knobs; the tests shrink them. */
    checkpoint?: Partial<CheckpointerOptions>;
    /** How many finished pages share one commit, and how long they wait; see `group-commit.ts`. */
    groupCommit?: Partial<GroupCommitOptions>;
    /** See `vectorChangesFloor`; the tests shrink these. */
    vectorChanges?: { keep: number; every: number };
    /**
     * `thread`: the upload path's writes (`upsertPageGrouped`,
     * `updatePageMetadataAsync`, `removePageAsync`) run on a writer thread
     * with a connection of its own; see `store-writer.ts`. This connection
     * then only reads once that thread has started.
     */
    writer?: 'inline' | 'thread';
  } = {}) {
    this.vectorChangesKeep = options.vectorChanges ?? { keep: VECTOR_CHANGES_KEEP, every: VECTOR_CHANGES_PRUNE_EVERY };
    // Validates the budget before any file is touched.
    this.vectors = new VectorCache(options.vectorCacheBytes ?? 512 * 1024 * 1024, {
      prepare: (sql) => this.prepare(sql),
      dataVersion: () => this.dataVersion(),
      getMeta: (key) => this.getMeta(key),
    });
    this.ftsPruneMinDocs = options.ftsPruneMinDocs ?? FTS_PRUNE_MIN_DOCS;
    const abs = resolve(process.cwd(), dbPath);
    mkdirSync(dirname(abs), { recursive: true });
    this.dbFile = abs;
    this.walPath = `${abs}-wal`;
    this.db = openDatabase(abs);
    // The checkpoint worker may ask for a quiet moment to catch up with the
    // WAL; groups then wait on a timer (bounded), never the event loop.
    this.group = new GroupCommit((works) => this.runGroup(works), { ...GROUP_COMMIT_DEFAULTS, ...options.groupCommit },
      () => this.checkpointer?.holding() ?? false);
    const every = options.checkpointMs ?? CHECKPOINTER_DEFAULTS.intervalMs;
    this.checkpointOptions = { ...CHECKPOINTER_DEFAULTS, ...options.checkpoint, intervalMs: every };
    this.checkpointMode = every <= 0 ? 'off' : options.checkpointWorker === false ? 'inline' : 'worker';
    const host: SchemaHost = {
      db: this.db,
      prepare: (sql) => this.prepare(sql),
      transaction: (work) => this.transaction(work),
      getMeta: (key) => this.getMeta(key),
      setMeta: (key, value) => this.setMeta(key, value),
      // Runs before `hasFts` is known, as it always has: `markFtsDirty` then
      // marks the keyword index and `openKeywordIndex` rebuilds it right after.
      deletePage: (id) => this.deletePage(id),
      bumpRevision: () => { this.bumpRevision(); },
      clearStatements: () => this.statements.clear(),
    };
    try {
      migrateSchema(host, abs);
      this.hasFts = openKeywordIndex(host);
    } catch (err) {
      this.close();
      throw err;
    }
    // The baseline for `noteForeignWrites`: from here on every movement of our
    // own `data_version` is somebody else's commit. A read, deliberately — the
    // whole point of the branch above is that opening writes nothing.
    this.lastSeenDataVersion = this.dataVersion();
    if (this.checkpointMode === 'inline') this.startInlineCheckpoints();
    if (options.writer === 'thread') {
      this.writerOptions = {
        checkpointMs: options.checkpointMs, checkpointWorker: options.checkpointWorker,
        checkpoint: options.checkpoint, groupCommit: options.groupCommit, vectorChanges: options.vectorChanges,
      };
    }
  }

  /** Set when this store hands its upload writes to a writer thread. */
  private readonly writerOptions: ConstructorParameters<typeof StoreWriter>[1] | null = null;
  private writerThread: StoreWriter | null = null;

  /**
   * The writer thread, started on first use or by `warmWriter`. From that
   * moment on this connection writes nothing: the writer's
   * `noteForeignWrites` would count every commit here as a stranger's, and
   * the search worker answers that with a full cache reset. The checkpoint
   * worker moves along — it has to hear about the writer's commits, not about
   * ours — so the one started for this connection's startup writes stops here.
   */
  private writer(): StoreWriter | null {
    if (!this.writerOptions) return null;
    if (!this.writerThread) {
      if (this.checkpointTimer) clearInterval(this.checkpointTimer);
      this.checkpointTimer = null;
      this.checkpointer?.close();
      this.checkpointer = null;
      this.writerThread = new StoreWriter(this.dbFile, this.writerOptions);
    }
    return this.writerThread;
  }

  /** Starts the writer thread ahead of the first upload; call after the startup writes. */
  warmWriter(): void {
    this.writer()?.warm();
  }

  /**
   * The writer's health for `/api/status`. `thread: false` means this
   * connection writes itself and there is no thread that can die; a thread
   * that has not started yet has not crashed either.
   */
  writerHealth(): WriterHealth & { thread: boolean } {
    const idle: WriterHealth = { ok: true, crashes: 0, lastCrash: null, stopped: null };
    return { thread: this.writerOptions !== null, ...(this.writerThread?.health() ?? idle) };
  }

  /** The writer thread, if this store has one; for tests. */
  get writerHandle(): StoreWriter | null {
    return this.writerThread;
  }

  /**
   * After every commit of ours. The worker starts on the first one: a
   * connection that never writes (the search worker) never needs one, and so
   * never spawns a thread for it.
   */
  private afterCommit(): void {
    this.wroteSinceCheckpoint = true;
    if (this.checkpointMode !== 'worker') return;
    if (!this.checkpointer) {
      try {
        this.checkpointer = new Checkpointer(this.dbFile, this.checkpointOptions,
          (reason) => this.fallBackInline(reason));
      } catch (err) {
        this.checkpointMode = 'inline';
        console.warn(`  ⚠️  WAL checkpoints stay on the main thread: ${(err as Error).message}.`);
        this.startInlineCheckpoints();
        return;
      }
      // Only from here on: until the worker exists, SQLite's own threshold is
      // the guard. After this no commit checkpoints on this thread.
      this.db.exec('PRAGMA wal_autocheckpoint = 0');
    }
    this.checkpointer.noteCommit();
    // The backstop is a `stat` of the WAL: cheap, but not needed per commit.
    if (++this.commitsSinceBackstop < 64) return;
    this.commitsSinceBackstop = 0;
    let walBytes = 0;
    try { walBytes = statSync(this.walPath).size; } catch { /* no WAL yet */ }
    if (this.checkpointer.mode(walBytes) === 'inline') {
      this.fallBackInline(`the WAL is ${Math.round(walBytes / 1048576)} MiB, or the checkpoint worker stopped answering`);
    }
  }

  /** Back to checkpointing on this thread; see `checkpointMode` in `checkpoint-policy.js`. */
  private fallBackInline(reason: string): void {
    if (this.checkpointMode !== 'worker') return;
    this.checkpointMode = 'inline';
    const worker = this.checkpointer;
    this.checkpointer = null;
    // Not `close()`: this runs inside a commit, and a hung worker held the
    // thread in `Atomics.wait` for the whole timeout. `close()` waits for it.
    worker?.release();
    this.releasedCheckpointer = worker;
    console.warn(`  ⚠️  WAL checkpoints move back to the main thread: ${reason}.`);
    this.startInlineCheckpoints();
  }

  private startInlineCheckpoints(): void {
    // SQLite's automatic checkpoint runs inside the commit that crosses the
    // threshold. The default (1000 pages) put 118-130 ms spikes on the upload
    // p99; ~40 MiB at 4 KiB pages keeps them rare, with the passive timer
    // below doing most of the work between commits. Never 0 on this path:
    // nothing else would checkpoint.
    this.db.exec('PRAGMA wal_autocheckpoint = 10000');
    this.checkpointTimer = setInterval(() => this.checkpointIfWritten(), this.checkpointOptions.intervalMs);
    this.checkpointTimer.unref();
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
      this.inlineCheckpoints++;
    } catch (err) {
      console.warn(`  ⚠️  WAL checkpoint failed: ${(err as Error).message}`);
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
   * Forgets the markers of deleted pages that no reader can still need.
   *
   * A live page has one row that each change overwrites, but a deleted page's
   * row stayed forever: one per page ever removed. Rows at or below the floor
   * are dropped, and `cacheDecision` resets any cache whose revision is older
   * than the floor. A reader that might have needed a dropped row therefore
   * starts over; invalidating would never evict that deleted page's matrix,
   * which then holds cache budget for the life of the process. (It no longer
   * scores: the scan only visits pages that exist, and a reused page id gets a
   * marker of its own.) Only the range since the last floor is scanned, so
   * each row is looked at once.
   */
  private pruneVectorChanges(): void {
    const floor = Number(this.getMeta('vectorChangesFloor') ?? 0);
    const next = vectorChangesFloor(Number(this.getMeta('vectorRevision') ?? 0), floor,
      this.vectorChangesKeep.keep, this.vectorChangesKeep.every);
    if (next === null) return;
    this.prepare(`DELETE FROM vector_changes WHERE revision > ? AND revision <= ?
      AND NOT EXISTS (SELECT 1 FROM pages WHERE pages.id = vector_changes.page_id)`).run(floor, next);
    this.setMeta('vectorChangesFloor', String(next));
    // Our own write, even when the transaction it rides on bumped nothing.
    this.bumpRevision();
  }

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
    // Inside a group the group's transaction is the transaction, and the
    // item's SAVEPOINT (see `runGroup`) makes this work all-or-nothing.
    if (this.inGroup) return work();
    if (this.writerThread) throw new Error('This store writes through its writer thread; use the async write methods.');
    // IMMEDIATE grabs the write lock right away: otherwise SQLite only discovers
    // the conflict at the first write and upgrading is no longer possible.
    // The checkpoint worker must not take a writer stuck inside a transaction
    // (in the kernel, on a slow disk) for one that paused; see `nextCheckpoint`.
    this.checkpointer?.noteTransaction(true);
    let result: T;
    try {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        this.noteForeignWrites();
        result = work();
        this.pruneVectorChanges();
        this.db.exec('COMMIT');
        this.ownCommits++;
      } catch (err) {
        // SQLite rolls the whole transaction back by itself on some errors
        // (SQLITE_FULL, an I/O error). A `ROLLBACK` then throws "no
        // transaction is active", and that error replaced the real one for
        // every caller and in the log: a full disk read as an internal error.
        if (this.db.isTransaction) {
          try { this.db.exec('ROLLBACK'); } catch { /* the original error is the one that matters */ }
        }
        throw err;
      }
    } finally {
      this.checkpointer?.noteTransaction(false);
    }
    // Outside the try: the work is committed, and a checkpoint worker that
    // fails to start must not turn that into an error for the caller (who
    // would then send the item again, or report a write that happened as lost).
    try {
      this.afterCommit();
    } catch (err) {
      console.warn(`  ⚠️  After a commit: ${(err as Error).message}`);
    }
    return result;
  }

  /**
   * One transaction for a whole group, one SAVEPOINT per item. An item that
   * throws is rolled back to its savepoint and reported as failed; the others
   * commit. Every item still bumps the revision and marks its own page, exactly
   * as it would alone, so the search worker sees no difference between one
   * commit of 32 pages and 32 commits of one.
   */
  private runGroup(works: (() => unknown)[]): ItemOutcome[] {
    return this.transaction(() => {
      this.inGroup = true;
      try {
        return works.map((work): ItemOutcome => {
          this.db.exec('SAVEPOINT item');
          try {
            const value = work();
            this.db.exec('RELEASE item');
            return { ok: true, value };
          } catch (error) {
            // No transaction left: SQLite rolled the whole group back (a full
            // disk, an I/O error), the items before this one included, and
            // with them every savepoint. `ROLLBACK TO item` would throw "no
            // such savepoint" and hide the cause. Thrown from here, the group
            // fails as a whole, and every item of it with *this* error.
            if (!this.db.isTransaction) throw error;
            this.db.exec('ROLLBACK TO item');
            this.db.exec('RELEASE item');
            return { ok: false, error };
          }
        });
      } finally {
        this.inGroup = false;
      }
    });
  }

  /**
   * Writes the pending group and closes the connection. The group goes first:
   * its callers are still waiting for a result, and after this nothing can
   * write it any more. The checkpoint worker's connection closes before ours,
   * so that ours is the last one and SQLite checkpoints and deletes the WAL.
   */
  close(): void {
    this.group.close();
    // Before this connection: ours has to be the last one to close.
    this.writerThread?.close();
    if (this.checkpointTimer) clearInterval(this.checkpointTimer);
    this.checkpointTimer = null;
    this.checkpointer?.close();
    this.checkpointer = null;
    this.releasedCheckpointer?.close();
    this.releasedCheckpointer = null;
    this.statements.clear();
    this.vectors.close();
    this.statsCache = null;
    // `migrateSchema` closes the connection before it refuses an index; closing
    // it again threw "database is not open" over its explanation.
    if (this.db.isOpen) this.db.close();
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
   * Batch `pageState()` for `/api/upload/:source/check`: one SQLite query
   * instead of up to 1,000 synchronous lookups on the main thread.
   */
  pageStates(source: string, externalIds: string[]): Map<string, {
    sourceUpdated: number | null;
    hash: string | null;
    inputHash: string | null;
    embedModel: string;
    url: string;
    title: string;
    externalId: string | null;
  }> {
    const out = new Map<string, {
      sourceUpdated: number | null;
      hash: string | null;
      inputHash: string | null;
      embedModel: string;
      url: string;
      title: string;
      externalId: string | null;
    }>();
    if (!externalIds.length) return out;
    const rows = this.prepare(
      `SELECT url, title, source_updated, content_hash, input_hash, embed_model, external_id
       FROM pages
       WHERE source = ? AND external_id IN (SELECT value FROM json_each(?))`,
    ).all(source, JSON.stringify([...new Set(externalIds)])) as {
      url: string;
      title: string;
      source_updated: number | null;
      content_hash: string | null;
      input_hash: string | null;
      embed_model: string;
      external_id: string;
    }[];
    for (const row of rows) {
      out.set(row.external_id, {
        sourceUpdated: row.source_updated,
        hash: row.content_hash,
        inputHash: row.input_hash,
        embedModel: row.embed_model,
        url: row.url,
        title: row.title,
        externalId: row.external_id,
      });
    }
    return out;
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
      /**
       * The dimension of `embeddings`, pinned per model in `meta` in the same
       * transaction as the page; see `EmbedDimensionConflict`.
       */
      embedDim?: number;
    },
    chunks: Chunk[],
    embeddings: Float32Array[],
  ): void {
    this.transaction(() => {
      if (page.embedModel && page.embedDim) this.pinEmbedDim(page.embedModel, page.embedDim);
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
      // A moved page (same id, new URL) has every anchor under the old URL, and
      // the anchor is part of the rewrite key: without translating them first,
      // a URL-only change deleted and reinserted every chunk and FTS row and
      // evicted the page from the search cache while every vector was reused.
      // Planned on the translated anchor, a kept row only gets its anchor
      // updated in place (`moveAnchor` below).
      const moved = existing !== undefined && existing.url !== page.url;
      const plan = planChunkRewrite(old.map((r) => ({
        ...r, anchorUrl: moved ? rewriteAnchor(existing.url, page.url, r.anchor_url) : r.anchor_url,
      })), chunks);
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
      // that come or go and a vector that differs count; an ordinal or an
      // anchor does not, because the cache holds vectors and chunk ids, not
      // their order or their links.
      let vectorsChanged = plan.insert.length > 0 || plan.remove.length > 0;
      const byId = new Map(old.map((r) => [r.id, r]));
      const moveAnchor = this.prepare('UPDATE chunks SET anchor_url = ? WHERE id = ?');
      for (const { index, id, ordinalChanged } of plan.keep) {
        const blob = blobOf(index);
        const stored = byId.get(id)!;
        const same = blob === null ? stored.embedding === null : stored.embedding !== null && Buffer.from(blob).equals(stored.embedding);
        if (!same) {
          this.prepare('UPDATE chunks SET embedding = ?, ordinal = ? WHERE id = ?').run(blob, chunks[index]!.ordinal, id);
          vectorsChanged = true;
        } else if (ordinalChanged) {
          this.prepare('UPDATE chunks SET ordinal = ? WHERE id = ?').run(chunks[index]!.ordinal, id);
        }
        if (stored.anchor_url !== chunks[index]!.anchorUrl) moveAnchor.run(chunks[index]!.anchorUrl, id);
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

  /**
   * `upsertPage` through the group commit: the promise settles once the group
   * this page landed in has committed, with this page's own outcome. The
   * upload path uses this; see `group-commit.ts`.
   */
  upsertPageGrouped(...args: Parameters<Store['upsertPage']>): Promise<void> {
    const writer = this.writer();
    if (writer) return writer.upsertPage(...args);
    return this.group.enqueue(() => this.upsertPage(...args));
  }

  /**
   * Pins the dimension of `model`'s vectors, or refuses a page that deviates.
   *
   * Inside the page's own transaction: written on its own, this `meta` row was
   * a commit outside any revision bump, which the search worker reads as a
   * foreign writer and answers with a full cache reset — once per model. And
   * inside a group, two first pages of one model with different dimensions
   * cannot both pin theirs.
   */
  private pinEmbedDim(model: string, dim: number): void {
    const key = `embedDim:${model}`;
    const known = Number(this.getMeta(key) ?? 0);
    if (!known) this.setMeta(key, String(dim));
    else if (known !== dim) throw new EmbedDimensionConflict(model, dim, known);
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

  /** `removePage` for the DELETE route: on the writer thread when there is one. */
  async removePageAsync(key: PageKey): Promise<boolean> {
    const writer = this.writer();
    return writer ? writer.removePage(key) : this.removePage(key);
  }

  removePage(key: PageKey): boolean {
    return this.transaction(() => {
      const row = this.findPage(key);
      if (!row) return false;
      this.deletePage(row.id);
      return true;
    });
  }

  /**
   * `updatePageMetadata` for the upload path: on the writer thread when there
   * is one. The decision whether anything has to be written at all stays on
   * this thread — a resumed run lands here for every unchanged item, and a
   * round trip for each "nothing to do" would be the slow part.
   */
  async updatePageMetadataAsync(key: PageKey, url: string, updated: number | null, inputHash?: string): Promise<boolean> {
    const writer = this.writer();
    if (!writer) return this.updatePageMetadata(key, url, updated, inputHash);
    const before = this.findPage(key);
    if (!before || metadataWrite(before, url, updated, key.externalId, inputHash) === 'none') return false;
    return writer.updatePageMetadata(key, url, updated, inputHash);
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
      // cannot, and the search worker's cache holds vectors and chunk ids, not
      // links. `recordChange` would throw the page out of that cache for
      // nothing, which is exactly what this function exists to avoid.
      this.bumpRevision();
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

  /** Config declarations stay in config order and override matching API labels. */
  private declared: { id: string; title: string; roles?: string[] }[] = [];

  private helpEnabled = false;

  setSources(sources: { id: string; title: string; roles?: string[]; hidden?: boolean }[]): void {
    this.helpEnabled = sources.some((s) => s.id === HELP_SOURCE_ID && s.hidden);
    this.declared = sources.filter((s) => !s.hidden).map((s) => ({ ...s, ...(s.roles ? { roles: [...s.roles] } : {}) }));
    this.statsCache = null;
  }

  externalIds(source: string): string[] {
    return (
      this.prepare('SELECT external_id FROM pages WHERE source = ? AND external_id IS NOT NULL ORDER BY external_id')
        .all(source) as { external_id: string }[]
    ).map((r) => r.external_id);
  }

  checkHelpSource(): void {
    // Older local versions allowed users to register this id. Never index over their pages.
    if (this.apiSources().some((s) => s.id === HELP_SOURCE_ID) || this.prepare(
      "SELECT 1 FROM pages WHERE source = ? AND (external_id IS NULL OR url != 'sitemind:help/' || external_id) LIMIT 1",
    ).get(HELP_SOURCE_ID)) throw new Error(`Source "${HELP_SOURCE_ID}" contains user content. Migrate it before enabling built-in help.`);
  }

  private apiSources(): RegisteredSource[] {
    const rows = this.prepare('SELECT id, title, url, roles FROM api_sources ORDER BY id').all() as
      { id: string; title: string; url: string | null; roles: string | null }[];
    return rows.map(({ id, title, url, roles }) => {
      const parsedRoles = parseStoredRoles(roles);
      return {
        id,
        title,
        ...(url === null ? {} : { url }),
        ...(parsedRoles ? { roles: parsedRoles } : {}),
      };
    });
  }

  /** Config declarations take precedence, without hiding API-only sources. */
  sources(): RegisteredSource[] {
    const declared = new Set(this.declared.map((source) => source.id));
    return [...this.declared, ...this.apiSources().filter((source) => !declared.has(source.id))];
  }

  private readableSources(access: SourceAccess): RegisteredSource[] {
    return this.sources().filter((s) => canAccessSource(s, access.roles, access.overrides));
  }

  private readSnapshot<T>(read: () => T): T {
    this.db.exec('BEGIN');
    try { return read(); } finally { this.db.exec('COMMIT'); }
  }

  /** Create-only and transactional: concurrent registrations do not rename a source. */
  registerSource(source: RegisteredSource): SourceRegistration {
    const configured = this.declared.find((entry) => entry.id === source.id);
    if (configured) return { source: configured, created: false };
    const result = this.transaction((): SourceRegistration => {
      const existing = this.apiSources().find((entry) => entry.id === source.id);
      if (existing) return { source: existing, created: false };
      const rolesJson = source.roles?.length ? JSON.stringify(source.roles) : null;
      this.prepare('INSERT INTO api_sources (id, title, url, roles) VALUES (?, ?, ?, ?)')
        .run(source.id, source.title, source.url ?? null, rolesJson);
      this.bumpRevision();
      return { source, created: true };
    });
    this.statsCache = null;
    return result;
  }

  async registerSourceAsync(source: RegisteredSource): Promise<SourceRegistration> {
    const existing = this.sources().find((entry) => entry.id === source.id);
    if (existing) return { source: existing, created: false };
    const writer = this.writer();
    const result = writer ? await writer.registerSource(source) : this.registerSource(source);
    this.statsCache = null;
    return result;
  }

  /**
   * Removes an API-registered source and its pages. The registration goes
   * first, in a transaction of its own, and the pages follow in the batches of
   * `removeSource`: a crash halfway leaves pages of a source that is neither
   * declared nor registered, and the next start prunes exactly those. A config
   * source is not ours to remove (the caller refuses it); this store may not
   * know the config at all (the writer thread never gets `setSources`).
   */
  unregisterSource(id: string): { removed: boolean; pages: number } {
    const removed = this.transaction(() => {
      const changed = Number(this.prepare('DELETE FROM api_sources WHERE id = ?').run(id).changes) > 0;
      if (changed) this.bumpRevision();
      return changed;
    });
    const pages = removed ? this.removeSource(id) : 0;
    this.statsCache = null;
    return { removed, pages };
  }

  /** `unregisterSource` on the writer thread when there is one. */
  async unregisterSourceAsync(id: string): Promise<{ removed: boolean; pages: number }> {
    const writer = this.writer();
    const result = writer ? await writer.unregisterSource(id) : this.unregisterSource(id);
    this.statsCache = null;
    return result;
  }

  /** Whether a source comes from the config file rather than from the API. */
  isDeclaredSource(id: string): boolean {
    return this.declared.some((source) => source.id === id);
  }

  /** What the visitor reads. An unknown id falls back to the id itself. */
  sourceTitle(id: string): string {
    // Never per row: see `getChunks`.
    if (this.helpEnabled && id === HELP_SOURCE_ID) return HELP_SOURCE_TITLE;
    return this.sources().find((s) => s.id === id)?.title ?? id;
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
   * Throws away sources removed from config unless they have an API declaration. This is
   * the only place that erases a whole source, so it returns *what* is gone and
   * not just how much — the count alone is indistinguishable from a source you
   * just removed yourself.
   */
  pruneSourcesExcept(sources: Set<string>, sourcesOmitted = false): { source: string; pages: number }[] {
    const registered = new Set(this.apiSources().map((source) => source.id));
    const unknown = this.sourceIds().filter((id) => !sources.has(id) && !registered.has(id));
    if (sourcesOmitted && unknown.some((id) => id !== HELP_SOURCE_ID)) {
      throw new Error(`Restore the previous "sources" declarations (including roles) for: ${unknown.join(', ')}. ` +
        'These indexed sources are not API-registered. No pages were removed.');
    }
    return unknown.map((source) => ({ source, pages: this.removeSource(source) }));
  }

  // Shared across role selections, not across snapshots: a reused source id
  // must never inherit its predecessor's counts, dates or model.
  private countsCache?: { stamp: string; rows: Map<string, SourceCounts> };

  private sourceCounts(): Map<string, SourceCounts> {
    const stamp = this.snapshotStamp();
    if (this.countsCache?.stamp === stamp) return this.countsCache.rows;
    const rows = this
      .prepare(
        `SELECT p.source,
                COUNT(*) AS pages,
                SUM((SELECT COUNT(*) FROM chunks c WHERE c.page_id = p.id)) AS chunks,
                MIN(p.source_updated)  AS oldest,
                MAX(p.source_updated)  AS newest,
                SUM(p.source_updated IS NULL) AS withoutDate,
                MAX(p.fetched_at) AS lastUploaded,
                MIN(NULLIF(p.embed_model, '')) AS firstModel,
                MAX(NULLIF(p.embed_model, '')) AS lastModel
         FROM pages p
         GROUP BY p.source`,
      )
      .all() as unknown as SourceCounts[];
    const counts = new Map(rows.map((r) => [r.source, r]));
    this.countsCache = { stamp, rows: counts };
    return counts;
  }

  detailedStats(): SourceStats[] {
    return this.readSnapshot(() => {
      const counts = new Map(this.sourceCounts());
      counts.delete(HELP_SOURCE_ID);
      const declared = this.sources().map(({ id, title }) => {
        const row = sourceStats(id, title, true, counts.get(id));
        counts.delete(id);
        return row;
      });
      return [...declared, ...Array.from(counts.values(), (r) => sourceStats(r.source, r.source, false, r))];
    });
  }

  /** Do not mix a cached registration with counts from its replacement under the same id. */
  visibleStats(access: SourceAccess): { index: IndexStats; sources: SourceStats[] } {
    return this.readSnapshot(() => {
      const allowed = this.readableSources(access);
      const index: IndexStats = { pages: 0, chunks: 0, sources: [], lastIndexedAt: null, embedModel: null };
      if (!allowed.length) return { index, sources: [] };
      const counts = this.sourceCounts();
      const models = new Set<string>();
      const sources = allowed.map(({ roles: _roles, ...s }) => {
        const r = counts.get(s.id);
        const detail = sourceStats(s.id, s.title, true, r);
        index.sources.push({ ...s, pages: detail.pages });
        index.pages += detail.pages;
        index.chunks += detail.chunks;
        if (detail.lastUpload !== null) index.lastIndexedAt = Math.max(index.lastIndexedAt ?? detail.lastUpload, detail.lastUpload);
        if (r?.firstModel) models.add(r.firstModel);
        if (r?.lastModel) models.add(r.lastModel);
        return detail;
      });
      if (models.size === 1) index.embedModel = [...models][0]!;
      return { index, sources };
    });
  }

  stats(): IndexStats {
    const version = this.dataVersion();
    const now = Date.now();
    const cached = this.statsCache;
    if (cached && statsCacheUsable({ ...cached, chunks: cached.value.chunks }, version, now)) return cached.value;
    const hidden = JSON.stringify([HELP_SOURCE_ID]);
    // The hidden sources' share is taken off the totals, not left out of one
    // big join: `COUNT(*)` over the whole table stays the cheap count, and the
    // subtraction only touches the handful of help pages.
    const hiddenPages = this.prepare(
      'SELECT COUNT(*) n FROM pages WHERE source IN (SELECT value FROM json_each(?))',
    ).get(hidden) as { n: number };
    const hiddenChunks = this.prepare(
      `SELECT COUNT(*) n FROM chunks WHERE page_id IN
         (SELECT id FROM pages WHERE source IN (SELECT value FROM json_each(?)))`,
    ).get(hidden) as { n: number };
    const pages = (this.prepare('SELECT COUNT(*) n FROM pages').get() as { n: number }).n - hiddenPages.n;
    const chunks = (this.prepare('SELECT COUNT(*) n FROM chunks').get() as { n: number }).n - hiddenChunks.n;
    const perSource = new Map(
      (
        this.prepare('SELECT source, COUNT(*) n FROM pages GROUP BY source').all() as {
          source: string;
          n: number;
        }[]
      ).map((r) => [r.source, r.n]),
    );
    // From declarations and not from `pages`: an empty source must
    // be visible, because that is exactly the source you push to first. If it
    // were not in this list, you could not pick it anywhere.
    const sources = this.sources().map((s) => ({
      ...s,
      pages: perSource.get(s.id) ?? 0,
    }));
    const last = this.prepare(
      'SELECT MAX(fetched_at) AS last FROM pages WHERE source NOT IN (SELECT value FROM json_each(?))',
    ).get(hidden)!.last;
    const models = this.prepare(
      "SELECT DISTINCT embed_model AS model FROM pages WHERE embed_model != '' AND source NOT IN (SELECT value FROM json_each(?))",
    ).all(hidden) as { model: string }[];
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

  /**
   * BM25 candidates; a lower score = a better match, so we flip the sign.
   *
   * `enough` is how many rows the pruned query has to return to be taken
   * instead of the full one. `search()` fetches at the ceiling of its
   * candidate budget (8× the first round) but its first round reads only
   * `candidates`; demanding the ceiling ran the full query — the expensive
   * one, over every chunk with a common term — whenever the rare terms
   * matched fewer than 480 rows, which is nearly always. What the first round
   * sees is the same either way. A later widening round, which used to run
   * the full query at its own limit, now sees the pruned list end where it
   * ends: what it leaves out matches only terms in half of all chunks, which
   * BM25 scores at about zero.
   */
  keywordSearch(
    question: string,
    limit: number,
    sources: Set<string> | null = null,
    enough = limit,
    cancelled?: () => boolean,
  ): { id: number; score: number }[] {
    if (cancelled?.()) throw new DOMException('Search cancelled', 'AbortError');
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
      const sourcesJson = sources ? JSON.stringify([...sources]) : null;
      const run = (query: string) => (this.prepare(sql).all(query, ...(sourcesJson !== null ? [sourcesJson] : []), limit) as {
        id: number;
        score: number;
      }[]).map((r) => ({ id: r.id, score: -r.score }));
      // The pruned query first; a short answer may be short only because rows
      // that match nothing but common terms were left out, so then the full
      // query decides after all. See `pruneCommonTerms`.
      const pruned = this.pruneTerms(terms);
      if (pruned.length < terms.length) {
        const rows = run(ftsQuery(pruned));
        if (rows.length >= Math.min(limit, enough)) return rows;
        if (cancelled?.()) throw new DOMException('Search cancelled', 'AbortError');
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

  /** Top-K without a full sort. The server runs this in its search worker. */
  vectorSearch(query: Float32Array, limit: number, model = '', sources: Set<string> | null = null,
    cancelled: () => boolean = () => false): { id: number; score: number }[] {
    if (limit <= 0) return [];
    const pinned = Number(this.getMeta(`embedDim:${model}`));
    if (pinned && query.length !== pinned) throw dimensionError(model, query.length, pinned);
    // The cache's own arena, so its blocks are scored where they lie; see
    // `VectorCache.scoringArena`.
    return topKFromBlocks(query, this.vectors.loadVectors(model, sources, cancelled), limit, () => {
      if (cancelled()) throw new DOMException('Search cancelled', 'AbortError');
    }, this.vectors.scoringArena());
  }

  /** One SQLite snapshot prevents an upload from replacing candidate ids in between. */
  searchCandidates(question: string, vector: Float32Array | null, limit: number, model: string,
    sources: Set<string> | null, signal?: AbortSignal, cancelled?: () => boolean) {
    const isCancelled = cancelled ?? (() => signal?.aborted ?? false);
    this.db.exec('BEGIN');
    try {
      const vectorHits = vector ? this.vectorSearch(vector, limit, model, sources, isCancelled) : [];
      const keywordHits = this.keywordSearch(question, limit, sources, limit, isCancelled);
      if (isCancelled()) throw new DOMException('Search cancelled', 'AbortError');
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
    sources: Set<string> | null, refsFor = limit, signal?: AbortSignal, access?: SourceAccess, cancelled?: () => boolean) {
    const isCancelled = cancelled ?? (() => signal?.aborted ?? false);
    this.db.exec('BEGIN');
    try {
      if (access) {
        const selected = sources;
        sources = withHelpSource(new Set(this.readableSources(access).map((s) => s.id).filter((id) => !selected || selected.has(id))), this.helpEnabled && (!selected || selected.has(HELP_SOURCE_ID)));
      }
      const vectorHits = vector ? this.vectorSearch(vector, limit, model, sources, isCancelled) : [];
      const keywordHits = this.keywordSearch(question, limit, sources, refsFor, isCancelled);
      if (isCancelled()) throw new DOMException('Search cancelled', 'AbortError');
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

  getChunks(ids: number[], _signal?: AbortSignal, access?: SourceAccess): Map<number, StoredChunk> {
    if (!access) return this.readChunks(ids, null);
    // Check the registration again in the text read's own snapshot. An id may
    // have been registered with new roles since ranking finished.
    return this.readSnapshot(() => this.readChunks(ids, withHelpSource(new Set(this.readableSources(access).map((s) => s.id)), this.helpEnabled)));
  }

  private readChunks(ids: number[], allowed: Set<string> | null): Map<number, StoredChunk> {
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

    // Once per call, not per row: `sourceTitle` reads `api_sources`, and per
    // row that was one query per chunk on every question. Read fresh on every
    // call rather than cached, because the writer thread registers sources on
    // its own connection and this one (the search worker's) must see them.
    const titles = new Map(this.sources().map((s) => [s.id, s.title]));
    if (this.helpEnabled) titles.set(HELP_SOURCE_ID, HELP_SOURCE_TITLE);
    for (const r of rows) {
      if (allowed && !allowed.has(r.source)) continue;
      out.set(r.id, {
        id: r.id,
        pageId: r.page_id,
        source: r.source,
        sourceTitle: titles.get(r.source) ?? r.source,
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
    if (!this.helpEnabled) return this.prepare('SELECT 1 FROM chunks LIMIT 1').get() !== undefined;
    return this.prepare(
      'SELECT 1 FROM pages p WHERE source != ? AND EXISTS (SELECT 1 FROM chunks c WHERE c.page_id = p.id) LIMIT 1',
    ).get(HELP_SOURCE_ID) !== undefined;
  }
}

function parseStoredRoles(raw: string | null): string[] | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return undefined;
    const roles = parsed.filter((r): r is string => typeof r === 'string' && r.trim().length > 0);
    return roles.length ? roles : undefined;
  } catch {
    return undefined;
  }
}
