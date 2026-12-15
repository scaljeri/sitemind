/**
 * The vector side of retrieval after the review of 2026-09-26.
 *
 * Six findings, each measured on a Raspberry Pi 5 at 100,000 × 1024:
 *  1. the dot product ran in plain JS (259 ms); a wasm f32x4 kernel does 34 ms,
 *     with the cached matrices kept in wasm memory so it can read them in place,
 *  2. the page-id scan ran on every search, even with a warm cache,
 *  3. every vector was copied twice on load,
 *  4. every widening round redid the whole search,
 *  5. `IN (?,?,…)` made one SQL string per list length,
 *  6. the benchmark measured identical vectors at 100 chunks per page.
 *
 * Everything here runs on temporary databases; nothing touches `data/`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { loadConfig } from '../src/config.js';
import { search } from '../src/search.js';
import { Store, topKFromBlocks, type VectorBlock } from '../src/store.js';
import { ArenaBlock, VectorArena, createArena } from '../src/vector-kernel.js';
import { VectorCache } from '../src/vector-cache.js';
import { assertSameTopK } from './helpers.mjs';

/** sfc32: a PRNG that does not repeat itself (see CLAUDE.md on the LCG). */
function prng(seed: number): () => number {
  let a = 0x9e3779b9, b = 0x243f6a88, c = 0xb7e15162, d = seed >>> 0;
  return () => {
    const t = (((a + b) | 0) + d) | 0;
    d = (d + 1) | 0;
    a = b ^ (b >>> 9);
    b = (c + (c << 3)) | 0;
    c = (c << 21) | (c >>> 11);
    c = (c + t) | 0;
    return (t >>> 0) / 4294967296 - 0.5;
  };
}

const dot = (a: Float32Array, b: Float32Array) => a.reduce((sum, x, i) => sum + x * b[i]!, 0);

test('Vector search — wasm kernel, arena, cache', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-vector-search-'));
  const dbPath = (name: string) => join(dir, `${name}.db`);
  const rnd = prng(2609);
  const vector = (dim: number) => Float32Array.from({ length: dim }, rnd);

  /** A page whose chunk vectors are given, so a test knows every score. */
  const addPage = (store: Store, source: string, id: string, vectors: Float32Array[]) => {
    const url = `https://example.test/${source}/${id}`;
    store.upsertPage(
      { url, source, title: `Page ${id}`, description: '', language: null, embedModel: 'stub', externalId: id },
      vectors.map((_, ordinal) => ({ url, anchorUrl: `${url}#${ordinal}`, pageTitle: `Page ${id}`, heading: `H${ordinal}`, ordinal,
        text: `text of ${id} part ${ordinal}` })),
      vectors,
    );
  };

  try {
    /* ============ 1. the wasm kernel ============ */

    await t.test('topKFromBlocks: the wasm kernel agrees with a full sort at every dimension remainder', () => {
      // Two f32x4 accumulators take 8 floats per step, then one step of 4,
      // then a scalar tail: every remainder mod 8 is a different path, and a
      // wrong tail only shows at the dimensions that reach it.
      assert(createArena(0), 'this Node build has no WebAssembly SIMD; the kernel is not being tested');
      for (const dim of [1, 2, 3, 4, 5, 6, 7, 8, 9, 12, 15, 16, 17, 33, 1023, 1024]) {
        const query = vector(dim);
        const blocks: VectorBlock[] = [];
        const all: { id: number; score: number }[] = [];
        let next = 1;
        for (let b = 0; b < 30; b++) {
          const rows = 1 + (b % 6);
          const matrix = new Float32Array(rows * dim);
          const ids = new Float64Array(rows);
          for (let i = 0; i < rows; i++) {
            const v = vector(dim);
            matrix.set(v, i * dim);
            ids[i] = next++;
            all.push({ id: ids[i]!, score: dot(v, query) });
          }
          blocks.push({ ids, matrix, dim });
        }
        for (const limit of [1, 10, all.length]) {
          assertSameTopK(topKFromBlocks(query, blocks, limit), all, limit, 1e-4, `dim ${dim}, limit ${limit}`);
        }
      }
    });

    await t.test('VectorArena: a grow the engine refuses is "no room", not a failed search', () => {
      // vectorCacheMiB ships at 4096, so the arena can reach the wasm32
      // ceiling; a RangeError from grow() used to escape alloc() and fail the
      // question instead of falling back to a plain array.
      const arena = createArena(64 * 1024 * 1024)!;
      const real = arena.memory;
      Object.defineProperty(arena, 'memory', { value: {
        get buffer() { return real.buffer; },
        grow() { throw new RangeError('WebAssembly.Memory.grow(): Maximum memory size exceeded'); },
      } });
      assert.equal(arena.alloc(32 * 1024 * 1024), null);
      // Anything other than "out of memory" is a bug and must still surface.
      Object.defineProperty(arena, 'memory', { value: {
        get buffer() { return real.buffer; },
        grow() { throw new TypeError('not a memory problem'); },
      } });
      assert.throws(() => arena.alloc(32 * 1024 * 1024), TypeError);
    });

    await t.test('VectorArena: a request beyond 32 bits is refused, not wrapped into a tiny slot', () => {
      // `(bytes + 15) & ~15` runs in int32: 2^32 + 8 became 16 bytes, and the
      // caller then wrote its whole matrix past that slot.
      const arena = createArena(64 * 1024 * 1024)!;
      assert.equal(arena.alloc(2 ** 32 + 8), null);
      assert.equal(arena.alloc(2 ** 31 + 8), null);
      assert.equal(arena.alloc(0), null);
      assert.equal(arena.alloc(-16), null);
    });

    await t.test('VectorArena: a block survives memory.grow and compaction', () => {
      // A grow detaches every view on the old buffer and a compaction moves
      // the data; a block that kept a view instead of its slot would score
      // zeros or another page's rows after either.
      const arena = createArena(64 * 1024 * 1024)!;
      const dim = 16;
      const make = (id: number) => {
        const slot = arena.alloc(dim * 4)!;
        const v = vector(dim);
        new Float32Array(arena.memory.buffer, slot.offset, dim).set(v);
        return { block: new ArenaBlock(Float64Array.from([id]), dim, slot, arena), v };
      };
      const first = make(1);
      const before = arena.memory.buffer.byteLength;
      const filler = arena.alloc(8 * 1024 * 1024)!;
      assert(arena.memory.buffer.byteLength > before, 'the memory did not grow');
      const dead = make(2);
      const kept = make(3);
      arena.free(filler);
      arena.free(dead.block.slot);
      const offset = kept.block.slot.offset;
      assert(arena.compactIfWorthIt(), 'nothing was compacted');
      assert(kept.block.slot.offset < offset, 'the live slot did not move down');
      const query = vector(dim);
      for (const { block, v } of [first, kept]) {
        const [hit] = topKFromBlocks(query, [block], 1, () => {}, arena);
        assert(Math.abs(hit!.score - dot(v, query)) < 1e-5, `block ${block.ids[0]} scored ${hit!.score}`);
        assert.deepEqual([...block.matrix], [...v]);
      }
      assert.equal(arena.usage().freed, 0);
    });

    await t.test('Store: cached matrices live in the arena, and invalidation and cancellation leak nothing', () => {
      const path = dbPath('arena');
      const writer = new Store(path);
      writer.setSources([{ id: 'a', title: 'A' }]);
      const pages = new Map<string, Float32Array[]>();
      for (let p = 0; p < 12; p++) pages.set(String(p), Array.from({ length: 3 }, () => vector(8)));
      for (const [id, vectors] of pages) addPage(writer, 'a', id, vectors);
      const reference = () => {
        const rows = writer.getChunks(Array.from({ length: 500 }, (_, i) => i + 1));
        const byUrl = new Map([...rows.values()].map((c) => [c.anchorUrl, c.id]));
        return [...pages].flatMap(([id, vectors]) => vectors.map((v, i) =>
          ({ id: byUrl.get(`https://example.test/a/${id}#${i}`)!, v })));
      };
      const reader = new Store(path, { vectorCacheBytes: 1024 * 1024 });
      try {
        const query = vector(8);
        const expect = () => reference().map(({ id, v }) => ({ id, score: dot(v, query) }));
        assertSameTopK(reader.vectorSearch(query, 10, 'stub'), expect(), 10, 1e-5, 'cold');
        assert.equal(reader.vectorCacheStats().pages, 12);
        // One block per page: 3 rows × 8 dimensions × 4 bytes.
        assert.equal(reader.vectorCacheStats().arenaLiveBytes, 12 * 96);
        // Replace most pages: their slots are freed, and past a quarter of dead
        // space the next search compacts before it scores anything.
        for (let p = 0; p < 9; p++) {
          const id = String(p);
          pages.set(id, Array.from({ length: 3 }, () => vector(8)));
          addPage(writer, 'a', id, pages.get(id)!);
        }
        assertSameTopK(reader.vectorSearch(query, 10, 'stub'), expect(), 10, 1e-5, 'after replacing');
        assertSameTopK(reader.vectorSearch(query, 36, 'stub'), expect(), 36, 1e-5, 'all of it');
        const stats = reader.vectorCacheStats();
        assert.equal(stats.pages, 12);
        assert.equal(stats.arenaLiveBytes, 12 * 96, 'the arena holds more than the cached pages');
      } finally { reader.close(); }

      // Cancelled anywhere in a cold load: slots taken by a page that was not
      // saved yet belong to nobody and must be released. A page of 300 rows
      // is three blocks, so some cancellation points fall between the blocks
      // of one page — after a block was handed out, before the page was saved.
      addPage(writer, 'a', 'long', Array.from({ length: 300 }, () => vector(8)));
      try {
        for (let at = 1; at < 400; at += 7) {
          const cold = new Store(path, { vectorCacheBytes: 1024 * 1024 });
          try {
            let checks = 0;
            try { cold.vectorSearch(vector(8), 5, 'stub', null, () => ++checks > at); } catch (err) {
              assert.equal((err as Error).name, 'AbortError');
            }
            // Every live byte belongs to a cached page. A cached row costs 40
            // bytes (8 dimensions × 4 plus an 8-byte id), 32 of them in the arena.
            const stats = cold.vectorCacheStats();
            assert.equal(stats.arenaLiveBytes, stats.bytes / 40 * 32, `cancelled at ${at}`);
          } finally { cold.close(); }
        }
      } finally { writer.close(); }
    });

    /* ============ 2. the cached page-id list ============ */

    await t.test('Store: a page written after a warm search is found, by us or by a stranger', () => {
      // The ordered page ids are cached per source selection. A list that
      // outlived a write would leave the new page out of every search, with no
      // error: it simply never scores.
      const path = dbPath('page-ids');
      const writer = new Store(path);
      writer.setSources([{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }]);
      for (let p = 0; p < 6; p++) addPage(writer, p % 2 ? 'a' : 'b', `p${p}`, [Float32Array.from([0, 1])]);
      const reader = new Store(path, { vectorCacheBytes: 1024 * 1024 });
      try {
        const query = Float32Array.from([1, 0]);
        for (let i = 0; i < 2; i++) {
          assert.equal(reader.vectorSearch(query, 3, 'stub').length, 3);
          assert.equal(reader.vectorSearch(query, 10, 'stub', new Set(['a'])).length, 3);
        }
        assert.equal(reader.vectorCacheStats().pageIdLists, 2, 'one list per source selection');

        addPage(writer, 'a', 'ours', [Float32Array.from([1, 0])]);
        const [ours] = reader.vectorSearch(query, 1, 'stub', new Set(['a']));
        assert.equal(reader.getChunks([ours!.id]).get(ours!.id)?.url, 'https://example.test/a/ours');

        // A writer outside the app: no revision bump, no vector_changes row.
        const stranger = new DatabaseSync(path, { timeout: 5000 });
        stranger.exec(`INSERT INTO pages(id,url,source,title,fetched_at,embed_model) VALUES(999,'https://example.test/b/theirs','b','T',0,'stub')`);
        stranger.prepare(`INSERT INTO chunks(page_id,ordinal,anchor_url,text,embedding) VALUES(999,0,'x','theirs',?)`)
          .run(new Uint8Array(Float32Array.from([2, 0]).buffer));
        stranger.close();
        const [theirs] = reader.vectorSearch(query, 1, 'stub');
        assert.equal(reader.getChunks([theirs!.id]).get(theirs!.id)?.url, 'https://example.test/b/theirs');
      } finally { reader.close(); writer.close(); }
    });

    /* ============ 5. one statement per list, not per length ============ */

    await t.test('Store: a list of ids or sources is one statement, whatever its length', () => {
      // Every `IN (?,?,…)` length was its own SQL string, compiled and kept in
      // the statement cache; with a doubling candidate budget that churned the
      // whole cache and compiled on nearly every question.
      const path = dbPath('statements');
      const store = new Store(path, { vectorCacheBytes: 0 });
      const sources = ['a', 'b', 'c', 'd', 'e', 'f'];
      store.setSources(sources.map((id) => ({ id, title: id })));
      for (let p = 0; p < 12; p++) addPage(store, sources[p % 6]!, `p${p}`, [vector(4), vector(4)]);
      const statements = () => (store as unknown as { statements: { size: number } }).statements.size;
      const exercise = (n: number) => {
        const selection = new Set(sources.slice(0, n));
        store.getChunks(Array.from({ length: n * 4 }, (_, i) => i + 1));
        store.keywordSearch('text', n * 3, selection);
        store.vectorSearch(vector(4), n * 3, 'stub', selection);
        store.searchPassages('text', vector(4), n * 3, 'stub', selection);
      };
      exercise(1);
      const baseline = statements();
      for (let n = 2; n <= 6; n++) exercise(n);
      assert.equal(statements(), baseline, 'a new statement per list length');
      store.close();
    });

    /* ============ 4. one fetch per search, and a checked second read ============ */

    await t.test('search: a chunk id that changes text between the two reads is searched again, not cited', async () => {
      const cfgFile = join(dir, 'config.json');
      writeFileSync(cfgFile, JSON.stringify({ sources: [{ id: 'a', title: 'A' }], embed: null, dbPath: dbPath('retry') }));
      const cfg = await loadConfig(cfgFile);
      const store = new Store(cfg.dbPath);
      try {
        store.setSources(cfg.sources);
        addPage(store, 'a', 'one', [vector(4)]);
        const passages = store.searchPassages.bind(store);
        const getChunks = store.getChunks.bind(store);
        let fetches = 0, reads = 0;
        store.searchPassages = (...args) => { fetches++; return passages(...args); };
        // The first full read sees the id holding other text, as after a
        // delete and a re-insert that reused the rowid.
        store.getChunks = (ids) => {
          const rows = getChunks(ids);
          if (reads++ === 0) for (const row of rows.values()) row.text = 'something else entirely';
          return rows;
        };
        const hits = await search('text', cfg, store);
        assert.equal(fetches, 2);
        assert.deepEqual(hits.map((h) => h.text), ['text of one part 0']);
      } finally { store.close(); }
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * The review of 2026-10-01: the cache scored its own blocks through a copy,
 * a page reloaded beside dead slots stayed a plain array for good, and a NaN
 * score held a top-K place.
 */
test('Vector search — scoring in place, starved arena, NaN', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-vector-review-'));
  const rnd = prng(1001);
  const vector = (dim: number) => Float32Array.from({ length: dim }, rnd);
  const addPage = (store: Store, id: string, vectors: Float32Array[]) => {
    const url = `https://example.test/a/${id}`;
    store.upsertPage(
      { url, source: 'a', title: `Page ${id}`, description: '', language: null, embedModel: 'stub', externalId: id },
      vectors.map((_, ordinal) => ({ url, anchorUrl: `${url}#${ordinal}`, pageTitle: `Page ${id}`, heading: `H${ordinal}`, ordinal,
        text: `text of ${id} part ${ordinal}` })),
      vectors,
    );
  };
  /** Counts the arena's two scoring paths while `fn` runs. */
  const scoring = (fn: () => void) => {
    const proto = VectorArena.prototype;
    const { scoreAt, scoreCopy } = proto;
    const count = { inPlace: 0, copied: 0 };
    proto.scoreCopy = function (...args) { count.copied++; return scoreCopy.apply(this, args); };
    proto.scoreAt = function (...args) { count.inPlace++; return scoreAt.apply(this, args); };
    try { fn(); } finally { proto.scoreAt = scoreAt; proto.scoreCopy = scoreCopy; }
    // `scoreCopy` ends in `scoreAt`; only what was not a copy was in place.
    return { inPlace: count.inPlace - count.copied, copied: count.copied };
  };
  try {
    await t.test('a warm cache is scored where it lies, without a copy per block', (t) => {
      if (!createArena(0)) return t.skip('no WebAssembly SIMD in this Node build');
      const store = new Store(join(dir, 'warm.db'));
      try {
        for (let p = 0; p < 20; p++) addPage(store, `p${p}`, [vector(64), vector(64)]);
        const query = vector(64);
        store.vectorSearch(query, 5, 'stub');
        const warm = scoring(() => store.vectorSearch(query, 5, 'stub'));
        assert.equal(warm.copied, 0, 'every cached block was copied before scoring');
        assert(warm.inPlace >= 20, `scored in place: ${warm.inPlace}`);
      } finally { store.close(); }
    });

    await t.test('a page reloaded while dead slots fill the arena lands in it after compaction', (t) => {
      if (!createArena(0)) return t.skip('no WebAssembly SIMD in this Node build');
      // 64 floats a page: 256 matrix bytes in the arena, 264 against the
      // budget. Ten pages fill it exactly; one replaced page frees 10 %,
      // below the 25 % at which compaction runs by itself.
      const store = new Store(join(dir, 'starved.db'), { vectorCacheBytes: 2640 });
      try {
        for (let p = 0; p < 10; p++) addPage(store, `p${p}`, [vector(64)]);
        const query = vector(64);
        store.vectorSearch(query, 3, 'stub');
        assert.equal(store.vectorCacheStats().pages, 10);
        addPage(store, 'p4', [vector(64)]);
        for (let i = 0; i < 3; i++) store.vectorSearch(query, 3, 'stub');
        const settled = scoring(() => store.vectorSearch(query, 3, 'stub'));
        assert.equal(settled.copied, 0, 'the reloaded page stayed a plain array, copied on every search');
        assert.equal(store.vectorCacheStats().pages, 10);
        assert.equal(store.vectorCacheStats().arenaLiveBytes, 10 * 256);
      } finally { store.close(); }
    });

    await t.test('loadVectors reads the revision before data_version, so both describe one snapshot', () => {
      const store = new Store(join(dir, 'order.db'));
      try {
        addPage(store, 'o1', [vector(4)]);
        const reads: string[] = [];
        const cache = new VectorCache(1 << 20, {
          prepare: (sql) => store['prepare'](sql),
          dataVersion: () => { reads.push('data_version'); return store['dataVersion'](); },
          getMeta: (key) => { reads.push(key); return store.getMeta(key); },
        });
        [...cache.loadVectors('stub', null, () => false)];
        assert.deepEqual(reads.slice(0, 2), ['vectorRevision', 'data_version'],
          'a commit between the two stored an old data_version beside a new revision: a needless full reset');
      } finally { store.close(); }
    });

    await t.test('topKFromBlocks: a NaN score never takes a place', () => {
      const nan = Float32Array.from([Number.NaN, 0]);
      const blocks: VectorBlock[] = [
        { matrix: nan, dim: 2, ids: Float64Array.from([1]) },
        { matrix: Float32Array.from([0.5, 0, 0.2, 0]), dim: 2, ids: Float64Array.from([2, 3]) },
      ];
      for (const arena of [null, undefined]) {
        assert.deepEqual(topKFromBlocks(Float32Array.from([1, 0]), blocks, 1, undefined, arena).map((h) => h.id), [2]);
        assert.deepEqual(topKFromBlocks(Float32Array.from([1, 0]), blocks, 5, undefined, arena).map((h) => h.id), [2, 3]);
      }
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
