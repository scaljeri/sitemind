/**
 * The storage layer, as the audit of 2026-09-25 found it.
 *
 * Five findings, each with a test that fails on the old code:
 *  1. the constructor took the write lock on every open,
 *  2. `removeSource` was one unbounded transaction,
 *  3. the Cauchy-Schwarz block bound pruned nothing and cost 18%,
 *  4. the search worker still carried a `detailedStats` branch,
 *  5. `cacheDecision` let a foreign write hide behind one of our own.
 *
 * Everything here runs on temporary databases; nothing touches `data/`.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import type { Chunk } from '../src/chunk.js';
import {
  PAGES_PER_REMOVE_BATCH, Store, cacheDecision, topKFromBlocks, type VectorBlock,
} from '../src/store.js';
import { type Check, assertSameTopK, runner } from './harness.mjs';

/** One chunk with everything `upsertPage` reads from it. */
const chunk = (url: string, ordinal: number, text: string): Chunk => ({
  url, anchorUrl: `${url}#s${ordinal}`, pageTitle: 'Title', heading: `Heading ${ordinal}`, ordinal, text,
});

/** A page with `chunks` chunks and a vector per chunk, so the counts are real. */
function addPage(store: Store, source: string, id: string, chunks = 4): void {
  const url = `https://example.test/${source}/${id}`;
  const rows = Array.from({ length: chunks }, (_, i) => chunk(url, i, `text of ${id} block ${i}`));
  store.upsertPage(
    { url, source, title: `Page ${id}`, description: '', language: null, embedModel: 'stub', externalId: id },
    rows,
    rows.map((_, i) => Float32Array.from([Math.cos(i), Math.sin(i)])),
  );
}

export async function testAuditStore(check: Check): Promise<void> {
  const run = runner(check);
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-audit-store-'));
  const dbPath = (name: string) => join(dir, `${name}.db`);

  try {
    /* ============ 1. opening must not take the write lock ============ */

    await run('Store: opening with a clean keyword index takes no write lock', () => {
      // The clean fast path of `repairFtsIfStale` wrote `ftsDirty = 0`
      // unconditionally, even when it was already 0. Measured: with another
      // connection holding `BEGIN IMMEDIATE` the constructor gave up after
      // 5233 ms with "database is locked", while a plain read on the same file
      // took 0 ms throughout. The search worker is meant to restart after an
      // OOM, and an OOM is most likely *during* a bulk upload — which is
      // exactly when that lock is held.
      const path = dbPath('open-locked');
      const first = new Store(path);
      first.setSources([{ id: 'a', title: 'A' }]);
      addPage(first, 'a', 'one');
      first.close();

      const other = new DatabaseSync(path, { timeout: 5000 });
      other.exec('PRAGMA busy_timeout = 5000');
      other.exec('BEGIN IMMEDIATE');
      other.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
        .run('audit-probe', '1');
      try {
        const started = Date.now();
        const second = new Store(path);
        const elapsed = Date.now() - started;
        second.close();
        assert(elapsed < 1000, `opening took ${elapsed} ms; it waited for the write lock`);
      } finally {
        other.exec('ROLLBACK');
        other.close();
      }
    });

    await run('Store: a keyword index that is out of step is still repaired at open', () => {
      // The fast path may only skip the *write*, not the repair: without this
      // a Node without FTS5 leaves dead rowids behind for good.
      const path = dbPath('open-stale');
      const first = new Store(path);
      if (!first.hasFts) { first.close(); return; }
      first.setSources([{ id: 'a', title: 'A' }]);
      addPage(first, 'a', 'one');
      first.close();

      const raw = new DatabaseSync(path, { timeout: 5000 });
      raw.exec('DELETE FROM chunks_fts');
      raw.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
        .run('ftsDirty', '1');
      raw.close();

      const second = new Store(path);
      assert.equal(second.getMeta('ftsDirty'), '0');
      const check2 = new DatabaseSync(path, { timeout: 5000 });
      assert.equal((check2.prepare('SELECT COUNT(*) n FROM chunks_fts').get() as { n: number }).n, 4);
      check2.close();
      second.close();
    });

    /* ============ 2. removeSource in bounded transactions ============ */

    await run('removeSource: returns the page count and leaves nothing behind', () => {
      const path = dbPath('remove-shape');
      const store = new Store(path);
      store.setSources([{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }]);
      for (let i = 0; i < 7; i++) addPage(store, 'a', `a${i}`);
      for (let i = 0; i < 3; i++) addPage(store, 'b', `b${i}`);

      // `src/app.ts` prints this number per source, so the shape is load-bearing.
      assert.equal(store.removeSource('a'), 7);
      assert.equal(store.countPages('a'), 0);
      assert.equal(store.countPages('b'), 3);
      assert.equal(store.stats().chunks, 12);
      if (store.hasFts) assert.deepEqual(store.keywordSearch('a3', 10, new Set(['a'])), []);

      // And through `pruneSourcesExcept`, which is what the startup uses.
      assert.deepEqual(store.pruneSourcesExcept(new Set(['a'])), [{ source: 'b', pages: 3 }]);
      assert.equal(store.countPages('b'), 0);
      store.close();
    });

    await run('removeSource: one revision bump per batch, not per page', () => {
      // It loaded every page id of the source and called `deletePage` per page
      // inside a single `BEGIN IMMEDIATE`, rewriting the `meta` row once per
      // page. Measured on 20,000 pages / 80,000 chunks at 1024 dimensions:
      // 1413 ms with the write lock held from beginning to end and 54 MiB of
      // WAL before the only commit, against 605 ms, 5.4 MiB and 78 commits in
      // batches.
      const path = dbPath('remove-batches');
      const store = new Store(path);
      store.setSources([{ id: 'a', title: 'A' }]);
      const pages = PAGES_PER_REMOVE_BATCH * 2 + 3;
      for (let i = 0; i < pages; i++) addPage(store, 'a', `a${i}`, 1);
      const before = Number(store.getMeta('vectorRevision'));

      assert.equal(store.removeSource('a'), pages);
      const bumps = Number(store.getMeta('vectorRevision')) - before;
      assert.equal(bumps, Math.ceil(pages / PAGES_PER_REMOVE_BATCH), `${bumps} revision bump(s) for ${pages} pages`);
      store.close();
    });

    await run('removeSource: every removed page is still named in vector_changes', () => {
      // One bump per batch may not cost the eviction: a page that is gone but
      // not named keeps its vectors in the search worker's cache, and those
      // then score in a top-K that `getChunks` can no longer resolve.
      const path = dbPath('remove-changes');
      const store = new Store(path);
      store.setSources([{ id: 'a', title: 'A' }]);
      const pages = PAGES_PER_REMOVE_BATCH + 5;
      for (let i = 0; i < pages; i++) addPage(store, 'a', `a${i}`, 1);
      const raw = new DatabaseSync(path, { timeout: 5000 });
      const ids = (raw.prepare('SELECT id FROM pages WHERE source = ?').all('a') as { id: number }[])
        .map((r) => r.id);
      const before = Number(store.getMeta('vectorRevision'));
      store.removeSource('a');

      const named = new Set(
        (raw.prepare('SELECT page_id FROM vector_changes WHERE revision > ?').all(before) as { page_id: number }[])
          .map((r) => r.page_id),
      );
      for (const id of ids) assert(named.has(id), `page ${id} was removed without a vector_changes row`);
      raw.close();
      store.close();
    });

    /* ============ 3. the top-K without the block bound ============ */

    await run('topKFromBlocks: the top-K is exact against a brute-force reference', () => {
      // The Cauchy-Schwarz bound is gone (it pruned 0.0% of the blocks at every
      // K and every intra-page spread we can actually have), but the property
      // it was judged on stays: the same random data past a full sort has to
      // give exactly the same top-K. A silently wrong top-K is the dangerous
      // kind: no error, just a worse answer.
      let seed = 7 >>> 0;
      const rnd = () => {
        seed = (seed + 0x6D2B79F5) >>> 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296 - 0.5;
      };
      const dim = 6;
      for (const spread of [1, 0.2, 0.01]) {
        const blocks: VectorBlock[] = [];
        const all: { id: number; score: number }[] = [];
        const query = Float32Array.from({ length: dim }, () => rnd());
        let next = 1;
        for (let b = 0; b < 40; b++) {
          const base = Array.from({ length: dim }, () => rnd());
          const rows = 1 + (b % 7);
          const matrix = new Float32Array(rows * dim);
          const ids = new Float64Array(rows);
          for (let i = 0; i < rows; i++) {
            for (let d = 0; d < dim; d++) matrix[i * dim + d] = base[d]! + rnd() * spread;
            ids[i] = next++;
            let score = 0;
            for (let d = 0; d < dim; d++) score += matrix[i * dim + d]! * query[d]!;
            all.push({ id: ids[i]!, score });
          }
          blocks.push({ ids, matrix, dim });
        }
        for (const limit of [1, 8, 60, all.length + 10]) {
          // Both paths: the wasm kernel (default) and the JS loop (`null`). The
          // kernel sums in f32, so a near-tie may swap; `assertSameTopK` allows
          // that and nothing else.
          for (const arena of [undefined, null]) {
            const got = topKFromBlocks(query, blocks, limit, () => {}, arena);
            assertSameTopK(got, all, limit, 1e-5, `spread ${spread}, limit ${limit}, ${arena === null ? 'js' : 'wasm'}`);
          }
        }
      }
    });

    await run('topKFromBlocks: a block from another embed model still does not count', () => {
      const two: VectorBlock = { ids: Float64Array.from([1]), matrix: Float32Array.from([1, 0]), dim: 2 };
      const three: VectorBlock = { ids: Float64Array.from([9]), matrix: Float32Array.from([1, 0, 0]), dim: 3 };
      assert.deepEqual(topKFromBlocks(Float32Array.from([1, 0]), [three, two], 5).map((h) => h.id), [1]);
    });

    /* ============ 4. the search worker has no stats branch ============ */

    await run('search worker: the stats method no longer exists', async () => {
      // `detailedStats()` is a LEFT JOIN with GROUP BY over all the chunks, and
      // the worker handles messages strictly serially: while it ran, every
      // question stood still. `src/app.ts` calls the main-thread store, so this
      // branch was dead as well as dangerous.
      const path = dbPath('worker');
      const store = new Store(path);
      store.setSources([{ id: 'a', title: 'A' }]);
      addPage(store, 'a', 'one');
      store.close();

      const worker = new Worker(new URL('../src/search-worker.js', import.meta.url), {
        workerData: { dbPath: path, sources: [{ id: 'a', title: 'A' }], vectorCacheBytes: 1024 * 1024 },
      });
      try {
        const ask = (method: string, args: unknown) =>
          new Promise<{ value?: unknown; error?: { message: string } }>((resolve, reject) => {
            worker.once('message', resolve);
            worker.once('error', reject);
            worker.postMessage({ id: 1, method, args, cancellation: new SharedArrayBuffer(4) });
          });

        const stats = await ask('stats', {});
        assert(stats.error, 'the worker still answers "stats"');
        assert(/stats/.test(stats.error!.message), stats.error!.message);

        const search = await ask('search', {
          question: 'text', vector: Float32Array.from([1, 0]), limit: 4, model: 'stub', sources: null,
        });
        assert(!search.error, search.error?.message ?? '');
        assert(Array.isArray((search.value as { vectorHits: unknown[] }).vectorHits));
      } finally {
        await worker.terminate();
      }
    });

    /* ============ 5. the foreign-writer hole in cacheDecision ============ */

    await run('cacheDecision: a foreign write beside one of our own is a reset', () => {
      // The old predicate only tested `data_version` when our own revision
      // stood still, so a foreign write that landed in the same window as one
      // of ours came out as `invalidate` — and that evicts only what
      // `vector_changes` names. A foreign writer names nothing, so those pages
      // kept stale vectors for as long as the process lived.
      const cache = { model: 'bge-m3', revision: 5, dataVersion: 10, foreignWrites: 0 };
      assert.equal(cacheDecision(cache, 'bge-m3', 6, 11, 0), 'invalidate');
      assert.equal(cacheDecision(cache, 'bge-m3', 6, 11, 1), 'reset');
      assert.equal(cacheDecision(cache, 'bge-m3', 5, 10, 1), 'reset');
      // And the old signals keep their meaning.
      assert.equal(cacheDecision(cache, 'bge-m3', 5, 10, 0), 'reuse');
      assert.equal(cacheDecision(cache, 'bge-m3', 5, 11, 0), 'reset');
      assert.equal(cacheDecision(cache, 'bge-m3', 6, 10, 0), 'invalidate');
    });

    await run('Store: a write by another connection is counted at our next write', () => {
      // `PRAGMA data_version` does not move for our own commits (measured: 20
      // of our own commits, delta 0) and does move for somebody else's. On a
      // writing connection every movement is therefore a stranger, and that is
      // the only place in this app where one can be seen at all.
      const path = dbPath('foreign');
      const store = new Store(path);
      const strangers = () => Number(store.getMeta('foreignWrites') ?? 0);
      store.setSources([{ id: 'a', title: 'A' }]);
      addPage(store, 'a', 'one');
      addPage(store, 'a', 'two');
      assert.equal(strangers(), 0, 'our own writes counted as foreign');

      const stranger = new DatabaseSync(path, { timeout: 5000 });
      stranger.exec('PRAGMA busy_timeout = 5000');
      stranger.exec("UPDATE chunks SET embedding = NULL WHERE id = (SELECT MIN(id) FROM chunks)");
      stranger.close();

      addPage(store, 'a', 'three');
      assert.equal(strangers(), 1);
      // And nothing on top of that for our own writes afterwards.
      addPage(store, 'a', 'four');
      assert.equal(strangers(), 1);
      store.close();
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
