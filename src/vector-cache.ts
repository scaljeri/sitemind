/**
 * The vector half of search: which cached matrices stay valid after a write,
 * how the pages are streamed out of SQLite into the wasm arena, and the top-K
 * over whatever comes out. `Store.vectorSearch` is the only caller; it lends
 * its connection through `VectorSource`.
 */
import type { DatabaseSync } from 'node:sqlite';
import { LruMap } from './lru-map.js';
import { ArenaBlock, SCORE_ROWS, createArena, scratchArenaFor, type VectorArena } from './vector-kernel.js';

export type VectorBlock = { ids: Float64Array; matrix: Float32Array; dim: number };
type CachedVectors = { blocks: VectorBlock[]; bytes: number };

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
 *
 * `floor` is how far `vector_changes` has been pruned (`Store.pruneVectorChanges`):
 * the markers of deleted pages at or below it may be gone. A cache older than
 * that cannot know which of its pages were deleted, so it resets.
 */
export type CacheDecision = 'reset' | 'invalidate' | 'reuse';
export function cacheDecision(
  cache: { model: string; revision: number; dataVersion: number; foreignWrites?: number } | null,
  model: string,
  revision: number,
  dataVersion: number,
  foreignWrites = 0,
  floor = 0,
): CacheDecision {
  if (!cache || cache.model !== model || revision < cache.revision) return 'reset';
  if (cache.revision < floor) return 'reset';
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
 * 500 and 4096 — which is what `tests/store.test.mts` keeps checking against a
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
  // A binary min-heap whose root is the worst hit kept so far. A sorted array
  // moved up to K entries per insert: with K at 4096 and scores that only go
  // up, 400,000 rows took 8.7 s. Equal scores keep arrival order (`seq`), so
  // the earlier of two ties makes the cut, as it always did.
  const ids = new Float64Array(limit);
  const scores = new Float64Array(limit);
  const seqs = new Float64Array(limit);
  let filled = 0;
  let arrivals = 0;
  const worse = (a: number, b: number) => scores[a]! < scores[b]! || (scores[a] === scores[b] && seqs[a]! > seqs[b]!);
  const swap = (a: number, b: number) => {
    const s = scores[a]!; scores[a] = scores[b]!; scores[b] = s;
    const i = ids[a]!; ids[a] = ids[b]!; ids[b] = i;
    const q = seqs[a]!; seqs[a] = seqs[b]!; seqs[b] = q;
  };
  const insert = (dot: number, id: number) => {
    // NaN (a stored vector with a NaN or two infinities in it) compares false
    // both ways: it would take a place in the top-K and never be pushed out.
    if (dot !== dot) return;
    const seq = arrivals++;
    let pos: number;
    if (filled < limit) {
      pos = filled++;
    } else {
      // Arriving later, a tie with the worst kept hit loses.
      if (dot <= scores[0]!) return;
      pos = 0;
    }
    scores[pos] = dot; ids[pos] = id; seqs[pos] = seq;
    if (pos === 0 && filled > 1) {
      for (;;) {
        const left = 2 * pos + 1;
        if (left >= filled) break;
        const child = left + 1 < filled && worse(left + 1, left) ? left + 1 : left;
        if (!worse(child, pos)) break;
        swap(child, pos);
        pos = child;
      }
    } else {
      while (pos > 0) {
        const parent = (pos - 1) >> 1;
        if (!worse(pos, parent)) break;
        swap(pos, parent);
        pos = parent;
      }
    }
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
  const order = Array.from({ length: filled }, (_, i) => i)
    .sort((a, b) => scores[b]! - scores[a]! || seqs[a]! - seqs[b]!);
  return order.map((i) => ({ id: ids[i]!, score: scores[i]! }));
}

/**
 * What the cache reads from the store it belongs to. The store owns the
 * connection and its statement cache; the cache only borrows them, so a search
 * and a write never see two different connections to the same file.
 */
export interface VectorSource {
  prepare(sql: string): ReturnType<DatabaseSync['prepare']>;
  /** `PRAGMA data_version` of the store's connection; see `Store.dataVersion`. */
  dataVersion(): number;
  getMeta(key: string): string | null;
}

/**
 * The vector side of a store: the cached matrices per page, the ordered page-id
 * lists, and the wasm arena they live in. One per `Store`, and therefore one
 * per connection — in the server that is the search worker's.
 */
export class VectorCache {
  // Keep it per page: one upload replaces one matrix, even with a large index.
  private state: {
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
  readonly maxBytes: number;

  constructor(maxBytes: number, private readonly source: VectorSource) {
    if (!Number.isFinite(maxBytes) || maxBytes < 0) throw new Error('Invalid vector cache size.');
    this.maxBytes = maxBytes;
  }

  stats() {
    const arena = this.arena?.usage();
    return {
      pages: this.state?.pages.size ?? 0, bytes: this.state?.bytes ?? 0, maxBytes: this.maxBytes,
      pageIdLists: this.state?.pageIds.size ?? 0,
      // Matrix bytes held in wasm memory by live slots; what a leak would grow.
      arenaLiveBytes: arena ? arena.top - arena.freed : 0,
    };
  }

  /**
   * The arena to score in, created on first use. `Store.vectorSearch` passes it
   * to `topKFromBlocks`: without it the shared scratch arena scored, no cached
   * block was "in this arena", and every one of them was copied before scoring
   * (4000 pages × 5 × 1024: 4000 copies and 4.87 ms per search, against 0 and
   * 3.04 ms in place). `undefined` — no SIMD, no budget, closed — lets
   * `topKFromBlocks` take the scratch arena as before; never `null`, which
   * would force the JS loop.
   */
  scoringArena(): VectorArena | undefined {
    if (this.arena === undefined) this.arena = this.maxBytes > 0 ? createArena(this.maxBytes) : null;
    return this.arena ?? undefined;
  }

  /** Drops everything; a closed cache never allocates an arena again. */
  close(): void {
    this.state = null;
    this.arena = null;
  }

  /**
   * Source filter before vector I/O; the budget bounds the matrices, large
   * pages stream.
   */
  *loadVectors(model: string, sources: Set<string> | null, cancelled: () => boolean): Generator<VectorBlock> {
    const check = () => { if (cancelled()) throw new DOMException('Search cancelled', 'AbortError'); };
    check();
    if (sources && !sources.size) return;
    // The revision first: inside the caller's `BEGIN` that read opens the
    // snapshot, and `data_version` then describes the same one. The other way
    // round a commit between the two stored an old `data_version` next to a
    // new revision, and the next search took that for a foreign writer and
    // reset the whole cache.
    const revision = Number(this.source.getMeta('vectorRevision') ?? 0);
    const dataVersion = this.source.dataVersion();
    // Published by whichever connection writes; see `noteForeignWrites`. A
    // reader cannot see a stranger by itself once one of our own writes lands
    // in the same window.
    const foreignWrites = Number(this.source.getMeta('foreignWrites') ?? 0);
    const floor = Number(this.source.getMeta('vectorChangesFloor') ?? 0);
    this.scoringArena();
    const arena = this.arena ?? null;
    const release = (blocks: VectorBlock[]) => {
      for (const block of blocks) if (block instanceof ArenaBlock) block.arena.free(block.slot);
    };
    let cache = this.state;
    const decision = cacheDecision(cache, model, revision, dataVersion, foreignWrites, floor);
    // `|| !cache` is there for the type check: with an empty cache
    // `cacheDecision` always returns 'reset', but `tsc` does not know that.
    if (decision === 'reset' || !cache) {
      arena?.reset();
      cache = this.state = {
        model, revision, dataVersion, foreignWrites, pages: new Map(), bytes: 0, pageIds: new LruMap(16),
      };
    } else if (decision === 'invalidate') {
      for (const row of this.source.prepare('SELECT page_id FROM vector_changes WHERE revision > ?').iterate(cache.revision)) {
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
      if (mayCache(cache.bytes, bytes, this.maxBytes)) {
        cache.pages.set(id, { blocks, bytes }); cache.bytes += bytes;
      } else release(blocks);
    };
    const read = function* (this: VectorCache, ids: number[]): Generator<VectorBlock> {
      // `json_each` and not `IN (?,?,…)`: a placeholder list makes every length
      // a different SQL string, and each one a statement to compile and cache.
      const sql = `SELECT id,page_id,embedding FROM chunks WHERE page_id IN (SELECT value FROM json_each(?))
        AND embedding IS NOT NULL ORDER BY page_id,id`;
      let pageId = -1, dim = 0, rows: { id: number; embedding: Uint8Array }[] = [];
      let blocks: VectorBlock[] = [], bytes = 0, retain = true, finished = false;
      const pageBudget = Math.min(this.maxBytes, 8 * 1024 * 1024);
      const block = (): VectorBlock => {
        const n = rows.length, matrixBytes = n * dim * 4, blockBytes = matrixBytes + n * 8;
        const chunkIds = new Float64Array(n);
        // Straight into the arena when this page can still be cached, so the
        // cached path is scored in place; the check mirrors `save` exactly.
        const wanted = arena !== null && retain && bytes + blockBytes <= pageBudget &&
          mayCache(cache.bytes, bytes + blockBytes, this.maxBytes);
        const slot = wanted ? arena.alloc(matrixBytes) : null;
        // The budget says yes but the arena says no: dead slots of
        // invalidated pages still hold its top up. Kept as a plain array the
        // page would stay one for good — copied before every scoring, and up
        // to a quarter of the budget on top of it — so it is not kept at all.
        // `alloc` noted the miss, the next search compacts first, and then
        // the page lands in the arena.
        if (wanted && !slot && arena.usage().freed > 0) {
          retain = false; release(blocks); blocks = [];
        }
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
        for (const raw of this.source.prepare(sql).iterate(JSON.stringify(ids))) {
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
      const rows = this.source.prepare(sql).all(...(sources?.size ? [model, JSON.stringify([...sources])] : [model])) as { id: number }[];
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
}
