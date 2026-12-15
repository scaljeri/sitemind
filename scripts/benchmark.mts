import './isolate-fixture-env.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../src/store.js';
import { loadConfig } from '../src/config.js';
import { SearchWorker } from '../src/search-worker-client.js';

// A temporary synthetic index: the real data/index.db is never opened.
const root = mkdtempSync(join(tmpdir(), 'sitemind-benchmark-'));
const counts = process.argv.slice(2).map(Number);
if (!counts.length) counts.push(25000, 100000);
if (counts.some((n) => !Number.isInteger(n) || n < 100 || n > 1000000 || n % 100)) {
  throw new Error('Use counts between 100 and 1000000, divisible by 100.');
}
const DIM = 1024;
// A real page is cut into a handful of chunks, not a hundred: the page-id scan,
// the per-page cache entries and the block size all depend on this ratio.
const CHUNKS_PER_PAGE = 5;
const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
const measure = (fn: () => unknown, n = 1) => {
  const values = [];
  for (let i = 0; i < n; i++) { const start = performance.now(); fn(); values.push(performance.now() - start); }
  return Math.round(median(values) * 10) / 10;
};
const measureAsync = async (fn: () => Promise<unknown>, n = 1) => {
  const values = [];
  for (let i = 0; i < n; i++) { const start = performance.now(); await fn(); values.push(performance.now() - start); }
  return Math.round(median(values) * 10) / 10;
};

/**
 * sfc32, seeded. Not an LCG on purpose: a linear congruential generator once
 * repeated the same vector every 26,165 rows here, which turned the benchmark
 * into a measurement of deduplication instead of search. The old version of
 * this script was worse still: every vector was identical.
 */
function prng(seed: number): () => number {
  let a = 0x9e3779b9, b = 0x243f6a88, c = 0xb7e15162, d = seed >>> 0;
  const next = () => {
    const t = (((a + b) | 0) + d) | 0;
    d = (d + 1) | 0;
    a = b ^ (b >>> 9);
    b = (c + (c << 3)) | 0;
    c = (c << 21) | (c >>> 11);
    c = (c + t) | 0;
    return (t >>> 0) / 4294967296;
  };
  for (let i = 0; i < 16; i++) next();
  return next;
}
const random = prng(20260926);
/** A random unit vector: Gaussian components (Box-Muller), then normalised. */
function unitVector(): Float32Array {
  const v = new Float32Array(DIM);
  let norm = 0;
  for (let i = 0; i < DIM; i += 2) {
    const r = Math.sqrt(-2 * Math.log(1 - random()));
    const theta = 2 * Math.PI * random();
    v[i] = r * Math.cos(theta);
    if (i + 1 < DIM) v[i + 1] = r * Math.sin(theta);
  }
  for (let i = 0; i < DIM; i++) norm += v[i]! * v[i]!;
  norm = Math.sqrt(norm);
  for (let i = 0; i < DIM; i++) v[i]! /= norm;
  return v;
}

try {
  for (const count of counts) {
    const path = join(root, `${count}.db`);
    new Store(path).close();
    const db = new DatabaseSync(path);
    db.exec('BEGIN');
    const page = db.prepare("INSERT INTO pages(id,url,source,title,fetched_at,embed_model) VALUES(?,?,?,'Synthetic',0,'bench')");
    const chunk = db.prepare("INSERT INTO chunks(page_id,ordinal,anchor_url,text,embedding) VALUES(?,?,'https://example.test',?,?)");
    for (let p = 0; p < count / CHUNKS_PER_PAGE; p++) {
      page.run(p + 1, `https://example.test/${p}`, p % 2 ? 'a' : 'b');
      for (let i = 0; i < CHUNKS_PER_PAGE; i++) {
        const vector = unitVector();
        chunk.run(p + 1, i, `Passage ${i} of page ${p} about plugins configuration.`, new Uint8Array(vector.buffer));
      }
    }
    db.exec('COMMIT'); db.close();
    const queries = Array.from({ length: 5 }, unitVector);
    let q = 0;
    const query = () => queries[q++ % queries.length]!;
    const store = new Store(path);
    try {
      const coldMs = measure(() => store.vectorSearch(query(), 60, 'bench'));
      const warmMs = measure(() => store.vectorSearch(query(), 60, 'bench'), 5);
      const warmOneSourceMs = measure(() => store.vectorSearch(query(), 60, 'bench', new Set(['a'])), 5);
      // What `search()` asks since the widening rounds run on prefixes: both
      // lists once at the ceiling (480 for the default 60 candidates), text
      // replaced by a digest.
      const passagesAtCeilingMs = measure(() => store.searchPassages('plugins', query(), 480, 'bench', null), 5);
      const url = 'https://example.test/changed';
      store.upsertPage({ url, source: 'a', title: 'Changed', description: '', language: null, embedModel: 'bench' },
        [{ url, anchorUrl: url, pageTitle: 'Changed', heading: '', ordinal: 0, text: 'Changed page.' }], [query()]);
      const afterUploadMs = measure(() => store.vectorSearch(query(), 60, 'bench'));
      const cfg = await loadConfig();
      const worker = new SearchWorker({ ...cfg, dbPath: path });
      let maxTimerDelayMs = 0;
      let last = performance.now();
      const timer = setInterval(() => {
        const now = performance.now();
        maxTimerDelayMs = Math.max(maxTimerDelayMs, now - last - 5);
        last = now;
      }, 5);
      let workerColdMs = 0, workerWarmMs = 0;
      try {
        workerColdMs = await measureAsync(() => worker.searchCandidates('plugins', query(), 60, 'bench', null));
        workerWarmMs = await measureAsync(() => worker.searchCandidates('plugins', query(), 60, 'bench', null), 5);
      } finally { clearInterval(timer); await worker.close(); }
      console.log(JSON.stringify({ chunks: count, pages: count / CHUNKS_PER_PAGE, dimensions: DIM, coldMs, warmMs,
        warmOneSourceMs, passagesAtCeilingMs, afterUploadMs, workerColdMs, workerWarmMs,
        matrixMiB: count * DIM * 4 / 1024 / 1024, mainThreadTimerDelayMs: Math.round(maxTimerDelayMs * 10) / 10 }));
    } finally { store.close(); }
  }
} finally { rmSync(root, { recursive: true, force: true }); }
