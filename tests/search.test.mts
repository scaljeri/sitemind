/**
 * The recency weighting in `src/search.ts`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rankCandidates, recencyFactor, search, widenedBest } from '../src/search.js';
import { SearchWorker } from '../src/search-worker-client.js';
import { ModelOutputError } from '../src/model.js';
import { Store, passageDigest, type PassageRef } from '../src/store.js';
import { baseConfig, checkedTest } from './helpers.mjs';

/**
 * The recency weighting. Two properties are the whole point here: the midpoint
 * lies at 1 so that a page without a date is neutral, and `boost: 0` has to
 * give back exactly the old order. Without that first one, every dated item
 * would beat every undated page purely because it carries a date.
 */
checkedTest('Age in the ranking', async (check) => {
  const now = Date.parse('2026-09-08T12:00:00Z');
  const day = 86_400_000;
  const f = (days: number | null) =>
    recencyFactor(days === null ? null : now - days * day, 0.15, 180, now);

  check('something from now gets 1 + boost', Math.abs(f(0) - 1.15) < 1e-9, String(f(0)));
  check('at the half-life the factor is exactly 1', Math.abs(f(180) - 1) < 1e-9, String(f(180)));
  check('something very old sinks toward 1 - boost', f(3650) < 1.001 && f(3650) > 0.85, String(f(3650)));
  check('without a date the factor is neutral', f(null) === 1, String(f(null)));
  check(
    'and a page without a date sits between recent and old',
    f(0) > f(null) && f(null) > f(3650),
    `${f(0)} > ${f(null)} > ${f(3650)}`,
  );
  check(
    'boost 0 turns the weighting off entirely',
    recencyFactor(now - 3650 * day, 0, 180, now) === 1 && recencyFactor(now, 0, 180, now) === 1,
  );
  check('the factor falls monotonically with age', f(0) > f(30) && f(30) > f(365), `${f(0)} ${f(30)} ${f(365)}`);
});

/**
 * What the *default* weighting may do. It multiplies RRF scores, and near the
 * top those differ by only ~1.6 % per rank (2/61 against 2/62). The old
 * default of 0.15 over 180 days made a fresh page worth about twenty ranks:
 * measured on 2026-09-29, a brand-new party announcement reached the top-3 for
 * 3 of 9 unrelated questions. The weighting is meant to order equals, not to
 * outrank relevance.
 */
checkedTest('Age in the ranking, with the defaults', async (check) => {
  const { recencyBoost, recencyHalfLifeDays } = (await baseConfig()).search;
  const now = Date.parse('2026-09-29T12:00:00Z');
  const day = 86_400_000;
  const f = (days: number | null) => recencyFactor(days === null ? null : now - days * day, recencyBoost, recencyHalfLifeDays, now);
  // Rank r in both lists, standard RRF with k = 60.
  const rrf = (rank: number) => 2 / (60 + rank);

  check(
    'of two equally relevant versions, the newer one is first',
    rrf(1) * f(90) > rrf(1) * f(5 * 365),
    `${rrf(1) * f(90)} vs ${rrf(1) * f(5 * 365)}`,
  );
  check(
    'the newer version still wins when the older one is one rank ahead',
    rrf(2) * f(90) > rrf(1) * f(5 * 365),
    `${rrf(2) * f(90)} vs ${rrf(1) * f(5 * 365)}`,
  );
  check(
    'a brand-new page ranked 8th by both retrievers does not overtake a page ranked 1st by both, however old',
    rrf(8) * f(0) < rrf(1) * f(10 * 365),
    `${rrf(8) * f(0)} vs ${rrf(1) * f(10 * 365)}`,
  );
});

/**
 * The review of 2026-10-01: widening rounds that could not change the answer,
 * and a closed search worker that left its callers waiting for good.
 */
test('Search — widening bound and worker close', async (t) => {
  await t.test('widenedBest: what a new passage can still score', () => {
    const k = 60;
    // Rank 1 in the other list plus the first rank below the unique count.
    assert.equal(widenedBest({ vector: 10, keyword: 4 }, { vector: true, keyword: false }), 1 / (k + 1) + 1 / (k + 11));
    assert.equal(widenedBest({ vector: 10, keyword: 4 }, { vector: true, keyword: true }), 1 / (k + 1) + 1 / (k + 5));
    assert.equal(widenedBest({ vector: 10, keyword: 4 }, { vector: false, keyword: false }), 0);
  });

  await t.test('rankCandidates does not widen when no new passage can reach minScore', () => {
    const ref = (id: number): PassageRef => ({ pageId: id, source: 'a', heading: '', digest: `d${id}`, sourceUpdated: null });
    const vectorHits = Array.from({ length: 100 }, (_, i) => ({ id: i + 1, score: 0.9 - i * 0.001 }));
    // Only the first round's refs: a second round would ask for more.
    const passages = new Map(vectorHits.slice(0, 10).map((h) => [h.id, ref(h.id)] as const));
    const options = { topK: 8, minVectorScore: 0, recencyBoost: 0, recencyHalfLifeDays: 365, candidates: 10, ceiling: 80 };
    // Vector-only, so the best is 1/61; a new passage could reach 1/61 + 1/72.
    const result = rankCandidates({ vectorHits, keywordHits: [] }, passages, { ...options, minScore: 0.031 });
    assert.deepEqual(result, { hits: [] }, 'it fetched refs for rounds that could only be filtered out again');
    // Below the bound it still widens: the next round needs refs it lacks.
    assert('missing' in rankCandidates({ vectorHits, keywordHits: [] }, passages, { ...options, minScore: 0.03 }));
  });

  await t.test('close() settles what is pending and refuses what comes after', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sitemind-search-close-'));
    try {
      const cfg = await baseConfig();
      cfg.dbPath = join(dir, 'index.db');
      const worker = new SearchWorker(cfg);
      const pending = worker.getChunks([1]);
      const settled = Promise.race([
        pending.then(() => 'resolved', (err: Error) => err.message),
        new Promise((resolve) => setTimeout(resolve, 3000, 'still pending').unref()).then(String),
      ]);
      await worker.close();
      assert.equal(await settled, 'Search worker closed');
      await assert.rejects(worker.getChunks([1]), /Search worker closed/);
      assert.equal(worker.health().ok, false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  await t.test('a disconnect cancels follow-up worker reads as well as the initial lookup', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sitemind-search-abort-'));
    const cfg = await baseConfig();
    cfg.embed = null;
    cfg.search.minScore = 0;
    cfg.dbPath = join(dir, 'index.db');
    const worker = new SearchWorker(cfg);
    const abort = new AbortController();
    try {
      worker.searchPassages = async () => ({
        keywordHits: [{ id: 1, score: 1 }], vectorHits: [], passages: new Map(), stamp: '1',
      });
      worker.passageRefs = async (_ids, signal) => {
        assert.equal(signal, abort.signal);
        return { stamp: '1', passages: new Map([[1, { pageId: 1, source: 'a', heading: '', digest: '', sourceUpdated: null }]]) };
      };
      const getChunks = worker.getChunks.bind(worker);
      worker.getChunks = (ids, signal) => {
        assert.equal(signal, abort.signal);
        abort.abort();
        return getChunks(ids, signal);
      };
      await assert.rejects(search('plugins', cfg, worker, null, abort.signal), { name: 'AbortError' });
    } finally { await worker.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  await t.test('a stamp mismatch on the final retry skips unverified ids instead of mixing snapshots', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sitemind-search-stamp-'));
    const cfg = await baseConfig();
    cfg.embed = null;
    cfg.search.minScore = 0;
    cfg.search.topK = 2;
    cfg.dbPath = join(dir, 'index.db');
    const worker = new SearchWorker(cfg);
    try {
      let attempt = 0;
      worker.searchPassages = async () => {
        attempt++;
        return {
          keywordHits: [{ id: 1, score: 2 }, { id: 2, score: 1 }],
          vectorHits: [],
          // Id 1 is verified in this snapshot; id 2 must be fetched via passageRefs.
          passages: new Map([[1, { pageId: 1, source: 'a', heading: '', digest: passageDigest('Body 1'), sourceUpdated: null }]]),
          stamp: `snap-${attempt}`,
        };
      };
      worker.passageRefs = async () => ({
        // Always returns a newer snapshot stamp with a ref for id 2 that would match getChunks if mixed in.
        stamp: `snap-${attempt}-newer`,
        passages: new Map([[2, { pageId: 2, source: 'a', heading: '', digest: passageDigest('Body 2'), sourceUpdated: null }]]),
      });
      worker.getChunks = async (ids) => new Map(ids.map((id) => [id, {
        id, pageId: id, url: `https://x.test/${id}`, anchorUrl: `https://x.test/${id}`,
        pageTitle: `Page ${id}`, heading: '', text: `Body ${id}`, source: 'a', sourceTitle: 'A',
        sourceUpdated: null,
      }]));
      const hits = await search('plugins', cfg, worker);
      assert.deepEqual(hits.map((h) => h.id), [1], 'unverified id 2 from a newer snapshot must not be mixed in');
    } finally { await worker.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  await t.test('searchPassages and keywordSearch abort before running FTS when cancelled', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sitemind-store-cancel-'));
    const store = new Store(join(dir, 'index.db'));
    try {
      store.upsertPage(
        { source: 'a', url: 'https://x.test/1', title: 'Plugins', description: '', language: null, externalId: '1', embedModel: 'm' },
        [{ url: 'https://x.test/1', anchorUrl: 'https://x.test/1', pageTitle: 'Plugins', heading: '', ordinal: 0, text: 'Plugins are configured in settings.' }],
        [new Float32Array([1, 0, 0, 0])],
      );
      const abort = new AbortController();
      abort.abort();
      assert.throws(() => store.keywordSearch('plugins', 10, null, 10, () => true), { name: 'AbortError' });
      assert.throws(() => store.searchPassages('plugins', null, 10, 'm', null, 10, abort.signal), { name: 'AbortError' });
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  await t.test('a query vector incompatible with the model pin is reported by the worker', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sitemind-query-dim-'));
    const cfg = await baseConfig();
    cfg.dbPath = join(dir, 'index.db');
    const store = new Store(cfg.dbPath);
    const worker = new SearchWorker(cfg);
    try {
      store.upsertPage({ source: 'docs', title: 'Help', url: 'https://x.test', description: '', language: null,
        embedModel: 'm', embedDim: 3 }, [], []);
      await assert.rejects(worker.searchPassages('help', new Float32Array(2), 5, 'm', null),
        (err) => err instanceof ModelOutputError && /2 dimensions.*index contains 3/.test(err.message));
    } finally { await worker.close(); store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  await t.test('worker reads recheck current roles for a previously selected source id', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sitemind-search-acl-'));
    const cfg = await baseConfig();
    cfg.dbPath = join(dir, 'index.db');
    const store = new Store(cfg.dbPath);
    const worker = new SearchWorker(cfg);
    const selected = new Set(['runtime']);
    const access = { roles: new Set<string>(), overrides: {} };
    const populate = () => store.upsertPage({ source: 'runtime', title: 'Manual', url: 'https://x.test',
      description: '', language: null, embedModel: 'm', embedDim: 2 },
    [{ url: 'https://x.test', anchorUrl: 'https://x.test', pageTitle: 'Manual', heading: '', ordinal: 0, text: 'Manual' }],
    [new Float32Array([1, 0])]);
    const candidates = () => worker.searchPassages('manual', new Float32Array([1, 0]), 5, 'm', selected, 5, undefined, access);
    try {
      store.registerSource({ id: 'runtime', title: 'Manual' });
      populate();
      assert.equal((await candidates()).vectorHits.length, 1);
      store.unregisterSource('runtime');
      store.registerSource({ id: 'runtime', title: 'Manual', roles: ['staff'] });
      populate();
      const current = store.vectorSearch(new Float32Array([1, 0]), 5, 'm')[0]!.id;
      assert.deepEqual((await candidates()).vectorHits, []);
      assert.equal((await worker.getChunks([current], undefined, access)).size, 0);
    } finally { await worker.close(); store.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});
