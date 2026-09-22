import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../src/store.js';
import { loadConfig } from '../src/config.js';
import { SearchWorker } from '../src/search-worker-client.js';

// Tijdelijke synthetische index: de eigen data/index.db wordt nooit geopend.
const root = mkdtempSync(join(tmpdir(), 'sitemind-benchmark-'));
const counts = process.argv.slice(2).map(Number);
if (!counts.length) counts.push(25000, 100000);
if (counts.some((n) => !Number.isInteger(n) || n < 100 || n > 1000000 || n % 100)) {
  throw new Error('Gebruik aantallen tussen 100 en 1000000, deelbaar door 100.');
}
const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
const measure = (fn: () => unknown, n = 1) => {
  const values = [];
  for (let i = 0; i < n; i++) { const start = performance.now(); fn(); values.push(performance.now() - start); }
  return Math.round(median(values) * 10) / 10;
};
try {
  for (const count of counts) {
    const path = join(root, `${count}.db`);
    new Store(path).close();
    const db = new DatabaseSync(path);
    db.exec('BEGIN');
    const page = db.prepare("INSERT INTO pages(id,url,source,title,fetched_at,embed_model) VALUES(?,?,?,'Synthetic',0,'bench')");
    const chunk = db.prepare("INSERT INTO chunks(page_id,ordinal,anchor_url,text,embedding) VALUES(?,?,'https://example.test','Common documentation about plugins configuration.',?)");
    const vector = new Float32Array(1024).fill(1 / 32);
    for (let p = 0; p < count / 100; p++) {
      page.run(p + 1, `https://example.test/${p}`, p % 2 ? 'a' : 'b');
      for (let i = 0; i < 100; i++) chunk.run(p + 1, i, new Uint8Array(vector.buffer));
    }
    db.exec('COMMIT'); db.close();
    const store = new Store(path);
    try {
      const coldMs = measure(() => store.vectorSearch(vector, 60, 'bench'));
      const warmMs = measure(() => store.vectorSearch(vector, 60, 'bench'), 5);
      const url = 'https://example.test/changed';
      store.upsertPage({ url, source: 'a', title: 'Changed', description: '', language: null, embedModel: 'bench' },
        [{ url, anchorUrl: url, pageTitle: 'Changed', heading: '', ordinal: 0, text: 'Changed page.' }], [vector]);
      const afterUploadMs = measure(() => store.vectorSearch(vector, 60, 'bench'));
      const cfg = await loadConfig();
      const worker = new SearchWorker({ ...cfg, dbPath: path });
      let maxTimerDelayMs = 0;
      let last = performance.now();
      const timer = setInterval(() => {
        const now = performance.now();
        maxTimerDelayMs = Math.max(maxTimerDelayMs, now - last - 5);
        last = now;
      }, 5);
      try { await worker.searchCandidates('plugins', vector, 60, 'bench', null); }
      finally { clearInterval(timer); await worker.close(); }
      console.log(JSON.stringify({ chunks: count, dimensions: 1024, coldMs, warmMs, afterUploadMs,
        matrixMiB: count * 1024 * 4 / 1024 / 1024, mainThreadTimerDelayMs: Math.round(maxTimerDelayMs * 10) / 10 }));
    } finally { store.close(); }
  }
} finally { rmSync(root, { recursive: true, force: true }); }
