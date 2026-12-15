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
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { execFile } from 'node:child_process';
import type { Chunk } from '../src/chunk.js';
import {
  PAGES_PER_REMOVE_BATCH, Store, cacheDecision, toFtsQuery, topKFromBlocks, type VectorBlock,
} from '../src/store.js';
import { assertSameTopK, checkedTest } from './helpers.mjs';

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

test('Store — keyword index, removal, top-K, foreign writes', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-audit-store-'));
  const dbPath = (name: string) => join(dir, `${name}.db`);

  try {
    /* ============ 1. opening must not take the write lock ============ */

    await t.test('Store: opening with a clean keyword index takes no write lock', () => {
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

    await t.test('Store: a keyword index that is out of step is still repaired at open', () => {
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

    await t.test('Store: a store that is never closed does not keep its process alive', async () => {
      // A failed test skips its `close()`. The checkpoint worker was unref'd
      // before its 'message' listener, which refs it again, so one failing
      // assertion hung the whole `npm test` run for hours.
      const script = `
        import { Store } from ${JSON.stringify(new URL('../src/store.ts', import.meta.url).href)};
        const store = new Store(${JSON.stringify(dbPath('left-open'))});
        store.setSources([{ id: 'a', title: 'A' }]);
        const url = 'https://example.test/a/1';
        store.upsertPage({ url, source: 'a', title: 'T', description: '', language: null, embedModel: 'stub', externalId: '1' },
          [{ url, anchorUrl: url, pageTitle: 'T', heading: 'H', ordinal: 0, text: 'left open' }],
          [Float32Array.from([1, 0])]);`;
      const { code, signal } = await new Promise<{ code: number | null; signal: string | null }>((resolve) => {
        const child = execFile(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script],
          { timeout: 20_000 }, () => {});
        child.on('exit', (exitCode, exitSignal) => resolve({ code: exitCode, signal: exitSignal }));
      });
      assert.equal(signal, null, 'the process had to be killed: something kept it alive');
      assert.equal(code, 0);
    });

    /* ============ 2. removeSource in bounded transactions ============ */

    await t.test('removeSource: returns the page count and leaves nothing behind', () => {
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

    await t.test('removeSource: one revision bump per batch, not per page', () => {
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

    await t.test('removeSource: every removed page is still named in vector_changes', () => {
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

    await t.test('topKFromBlocks: the top-K is exact against a brute-force reference', () => {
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

    await t.test('topKFromBlocks: a block from another embed model still does not count', () => {
      const two: VectorBlock = { ids: Float64Array.from([1]), matrix: Float32Array.from([1, 0]), dim: 2 };
      const three: VectorBlock = { ids: Float64Array.from([9]), matrix: Float32Array.from([1, 0, 0]), dim: 3 };
      assert.deepEqual(topKFromBlocks(Float32Array.from([1, 0]), [three, two], 5).map((h) => h.id), [1]);
    });

    /* ============ 4. the search worker has no stats branch ============ */

    await t.test('search worker: the stats method no longer exists', async () => {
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

    await t.test('cacheDecision: a foreign write beside one of our own is a reset', () => {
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

    await t.test('Store: a write by another connection is counted at our next write', () => {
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

    await t.test('pageStates matches pageState per id and scopes by source', () => {
      const store = new Store(dbPath('page-states'));
      try {
        addPage(store, 'a', 'one');
        addPage(store, 'a', 'two');
        addPage(store, 'b', 'one');
        assert.equal(store.pageStates('a', []).size, 0);
        const batch = store.pageStates('a', ['one', 'missing', 'two', 'one']);
        assert.deepEqual([...batch.keys()].sort(), ['one', 'two']);
        assert.deepEqual(batch.get('one'), store.pageState({ source: 'a', externalId: 'one' }));
        assert.deepEqual(batch.get('two'), store.pageState({ source: 'a', externalId: 'two' }));
        assert.equal(batch.get('missing'), undefined);
      } finally { store.close(); }
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ---------------- 5. repairing the keyword index ---------------- */

/**
 * Switch between a Node with and one without FTS5 and chunks get no keyword
 * rows, so search keeps half working without anything reporting it.
 */
checkedTest('Keyword index repairs itself', async (check, t) => {
  const dbPath = join(tmpdir(), `sitemind-fts-${process.pid}.db`);
  for (const suffix of ['', '-wal', '-shm']) rmSync(dbPath + suffix, { force: true });

  try {
    const store = new Store(dbPath);
    if (!store.hasFts) {
      store.close();
      t.skip('this Node has no FTS5');
      return;
    }

    const text = 'You request leave through the HR-portal, at least two weeks in advance.';
    store.upsertPage(
      { url: 'https://x.test/a', source: 'x', title: 'Leave', description: '', language: 'nl' },
      [{ url: 'https://x.test/a', anchorUrl: 'https://x.test/a', pageTitle: 'Leave', heading: '', ordinal: 0, text }],
      [],
    );
    check('keyword search finds the chunk', store.keywordSearch('HR-portal', 5).length === 1);
    store.close();

    // Simulate a write by a Node without FTS5: the chunk stays, the fts row goes.
    const raw = new DatabaseSync(dbPath);
    raw.exec('DELETE FROM chunks_fts');
    raw.close();

    const reopened = new Store(dbPath);
    check(
      'after reopening the keyword index has been repaired',
      reopened.keywordSearch('HR-portal', 5).length === 1,
    );
    reopened.close();
  } finally {
    for (const suffix of ['', '-wal', '-shm']) rmSync(dbPath + suffix, { force: true });
  }
});

/* ---------------- 17. keyword query ---------------- */

/**
 * Two findings in one function. Terms of a single character were thrown away,
 * while "C#", "C++" and "R" are tokenized by unicode61 down to exactly one
 * letter — precisely the exact-term questions BM25 exists for. And the question
 * words went into the query along with them: on a docs site "ik" and "weten"
 * are rare and therefore IDF-heavy, which pushed the subject out.
 */
checkedTest('Keyword query', async (check) => {
  check(
    'stopwords do not go in, the subject does',
    toFtsQuery('Ik wil iets weten over plugins') === '"plugins"',
    toFtsQuery('Ik wil iets weten over plugins'),
  );
  check(
    'a term of a single character stays',
    toFtsQuery('C# example').includes('"c"'),
    toFtsQuery('C# example'),
  );
  check(
    'a question made up entirely of stopwords still yields a query',
    toFtsQuery('wat is dit') !== '',
    toFtsQuery('wat is dit'),
  );
  check('empty input gives an empty query', toFtsQuery('   ') === '', toFtsQuery('   '));
  check(
    // The old assertion could not fail: every token is put in quotes, so
    // `.includes('"plugins"')` was true as long as the word survived, even if
    // the escaping disappeared. Test what really happens.
    'quotes disappear in the tokenizer and do not break the query',
    toFtsQuery('search "plugins"') === '"search" OR "plugins"',
    toFtsQuery('search "plugins"'),
  );
});

checkedTest('Searching per source', async (check, t) => {
  const dbPath = join(tmpdir(), `sitemind-source-filter-${process.pid}.db`);
  rmSync(dbPath, { force: true });
  const store = new Store(dbPath);
  store.setSources([
    { id: 'a', title: 'Site A' },
    { id: 'b', title: 'Site B' },
  ]);

  try {
    const put = (source: string, n: number, text: string) => {
      const url = `https://${source}.test/page-${n}`;
      store.upsertPage(
        { url, source, title: `Page ${n} of ${source}`, description: '', language: 'nl', embedModel: 'test' },
        [{ url, anchorUrl: url, pageTitle: `Page ${n}`, heading: '', ordinal: 0, text }],
        [],
      );
    };

    // Both sources are about plugins; only the source differs.
    for (let n = 1; n <= 3; n++) {
      put('a', n, `Managing plugins on site A, part ${n}.`);
      put('b', n, `Managing plugins on site B, part ${n}.`);
    }

    if (!store.hasFts) {
      t.skip('no FTS5 in this Node; the keyword filter cannot be tested');
      return;
    }

    const everything = store.keywordSearch('plugins', 10);
    check('without a filter both sources come back', everything.length === 6, String(everything.length));

    const onlyA = store.keywordSearch('plugins', 10, new Set(['a']));
    const urls = [...store.getChunks(onlyA.map((h) => h.id)).values()].map((c) => c.url);
    check('with a filter only that one source', onlyA.length === 3, String(onlyA.length));
    check(
      'and nothing from the other source leaks through',
      urls.every((u) => u.startsWith('https://a.test')),
      urls.join(', '),
    );

    // LIMIT has to apply after the filter: with limit 2 on source A you want
    // two chunks from A, not "the best two of everything, of which perhaps
    // none".
    const limited = store.keywordSearch('plugins', 2, new Set(['a']));
    check('the limit applies to the filtered list', limited.length === 2, String(limited.length));

    // A source that does not exist may not give half a list but an empty one.
    const unknown = store.keywordSearch('plugins', 10, new Set(['gone']));
    check('an unknown id yields nothing', unknown.length === 0, String(unknown.length));

    // The label comes from the config, not from the index — otherwise exactly
    // the source that holds nothing yet is missing, and that is the source you
    // push to first.
    store.setSources([
      { id: 'a', title: 'Site A' },
      { id: 'b', title: 'Site B' },
      { id: 'empty', title: 'Nothing yet' },
    ]);
    const stats = store.stats();
    check(
      'the source list comes from the config',
      stats.sources.map((s) => s.id).join('|') === 'a|b|empty',
      stats.sources.map((s) => s.id).join('|'),
    );
    check(
      'a source without a page is in it too, with zero',
      stats.sources.find((s) => s.id === 'empty')?.pages === 0,
      String(stats.sources.find((s) => s.id === 'empty')?.pages),
    );
    check(
      'and the title comes from the config',
      stats.sources.find((s) => s.id === 'a')?.title === 'Site A',
      String(stats.sources.find((s) => s.id === 'a')?.title),
    );
    check(
      'an unknown id falls back to itself',
      store.sourceTitle('does-not-exist') === 'does-not-exist',
      store.sourceTitle('does-not-exist'),
    );
  } finally {
    store.close();
    rmSync(dbPath, { force: true });
    rmSync(`${dbPath}-wal`, { force: true });
    rmSync(`${dbPath}-shm`, { force: true });
  }
});

/**
 * The review of 2026-10-01 on the store facade: what each one did before is
 * in the assertion message.
 */
test('Store — review of 2026-10-01', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-store-review-'));
  try {
    await t.test('the pruned keyword query is taken once it holds what the first round reads', () => {
      const store = new Store(join(dir, 'prune.db'), { ftsPruneMinDocs: 1 });
      try {
        // `common` is in every chunk, so it is pruned; `rare` in three.
        for (let p = 0; p < 20; p++) {
          const url = `https://example.test/a/k${p}`;
          const text = p < 3 ? 'rare common words' : 'common words';
          store.upsertPage(
            { url, source: 'a', title: `Page ${p}`, description: '', language: null, embedModel: 'stub', externalId: `k${p}` },
            [chunk(url, 0, text)], [Float32Array.from([1, 0])],
          );
        }
        const full = store.keywordSearch('rare common', 10);
        assert.equal(full.length, 10, 'without a threshold a short pruned list still falls back to the full query');
        const pruned = store.keywordSearch('rare common', 10, null, 2);
        assert.equal(pruned.length, 3, 'the full query ran although the pruned one held enough for the first round');
        assert.deepEqual(pruned.map((h) => h.id), full.slice(0, 3).map((h) => h.id));
      } finally { store.close(); }
    });

    await t.test('getChunks reads the source titles once per call, and sees a source another connection registered', () => {
      const file = join(dir, 'titles.db');
      const store = new Store(file);
      const other = new Store(file);
      try {
        store.setSources([{ id: 'a', title: 'A' }]);
        for (let p = 0; p < 6; p++) addPage(store, p < 3 ? 'a' : 'b', `t${p}`, 3);
        other.registerSource({ id: 'b', title: 'Source B' });
        const ids = (store['db'].prepare('SELECT id FROM chunks').all() as { id: number }[]).map((r) => r.id);
        const sources = store.sources.bind(store);
        let reads = 0;
        store.sources = () => { reads++; return sources(); };
        const chunks = store.getChunks(ids);
        assert.equal(chunks.size, 18);
        assert.equal(reads, 1, `one api_sources query per chunk: ${reads}`);
        assert.deepEqual(new Set([...chunks.values()].map((c) => c.sourceTitle)), new Set(['A', 'Source B']));
      } finally { other.close(); store.close(); }
    });

    await t.test('run() survives a rowid above 2^53 on any statement, and rows stay numbers', () => {
      const store = new Store(join(dir, 'bigint.db'));
      try {
        const prepare = (sql: string) => store['prepare'](sql);
        prepare('CREATE TABLE IF NOT EXISTS big (n INTEGER)').run();
        // An INSERT, spelled with a leading comment: the old rule picked the
        // statements that may return BigInts by the shape of their SQL.
        const info = prepare('/* big */ INSERT INTO big (rowid, n) VALUES (?, 7)').run(2n ** 60n);
        assert.equal(BigInt(info.lastInsertRowid), 2n ** 60n);
        assert.equal(Number(info.changes), 1);
        const row = prepare('SELECT n FROM big').get() as { n: unknown };
        assert.equal(typeof row.n, 'number');
      } finally { store.close(); }
    });

    await t.test('a failure after COMMIT does not turn committed work into an error', () => {
      const store = new Store(join(dir, 'after.db'));
      const warn = console.warn;
      console.warn = () => {};
      try {
        store['afterCommit'] = () => { throw new Error('checkpoint worker failed to start'); };
        assert.equal(store['transaction'](() => { store.setMeta('probe', 'yes'); return 42; }), 42);
        assert.equal(store.getMeta('probe'), 'yes');
      } finally { console.warn = warn; store.close(); }
    });

    await t.test('moving checkpoints back inline does not wait for the worker', () => {
      const store = new Store(join(dir, 'fallback.db'));
      const warn = console.warn;
      console.warn = () => {};
      let open = true;
      try {
        addPage(store, 'a', 'f1');
        const worker = store['checkpointer'];
        assert(worker, 'no checkpoint worker started after a commit');
        const close = worker.close.bind(worker);
        let closes = 0;
        worker.close = (...args) => { closes++; return close(...args); };
        store['fallBackInline']('test');
        assert.equal(closes, 0, 'fallBackInline blocked in close() on the worker');
        store.close();
        open = false;
        assert.equal(closes, 1, 'close() no longer waits for the released worker');
      } finally { console.warn = warn; if (open) store.close(); }
    });

    await t.test('repairing the keyword index bumps the revision, so the search worker keeps its cache', () => {
      const file = join(dir, 'repair.db');
      let store = new Store(file);
      addPage(store, 'a', 'r1');
      const before = Number(store.getMeta('vectorRevision'));
      store.setMeta('ftsDirty', '1');
      store.close();
      store = new Store(file);
      try {
        assert(Number(store.getMeta('vectorRevision')) > before, 'the repair committed without a revision bump');
        assert.equal(store.getMeta('ftsDirty'), '0');
        assert.equal(store.keywordSearch('block', 10).length, 4);
      } finally { store.close(); }
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
