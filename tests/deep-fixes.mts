import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig } from '../src/config.js';
import { Store } from '../src/store.js';
import { ingestItem } from '../src/ingest.js';
import { readItems } from '../src/upload.js';
import { countItems, newSeen, parseJsonItems, readOneFile } from '../scripts/upload.js';
import { extractPage, ExtractionError } from '../src/extract.js';
import { search } from '../src/search.js';
import { embedDocuments } from '../src/embed-batcher.js';
import { normalize } from '../src/model.js';
import { assertSameTopK } from './harness.mjs';

type Check = (name: string, ok: boolean, detail?: string) => void;
async function fixture(work: (cfg: Awaited<ReturnType<typeof loadConfig>>, store: Store) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-deep-fixes-'));
  const file = join(dir, 'config.json');
  writeFileSync(file, JSON.stringify({ sources: [{ id: 'a', title: 'A' }], embed: null,
    dbPath: join(dir, 'index.db'), chunk: { targetChars: 100, overlapChars: 0, minChars: 1 } }));
  const cfg = await loadConfig(file);
  const store = new Store(cfg.dbPath);
  try { await work(cfg, store); } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
}

async function fidelity() {
  await fixture(async (cfg, store) => {
    const code = 'def permitted(user):\n    if user.active:\n        return "two  spaces"\n\treturn False\n\n' +
      '    # preserved indentation and emoji 😀\n'.repeat(15);
    const pre = `<pre><code>${code}</code></pre>`;
    for (const [id, format, body] of [
      ['html', 'html', pre], ['markdown', 'markdown', '```python\n' + code + '\n```'],
      ['quote', 'html', `<blockquote>${pre}</blockquote>`],
      ['list', 'html', `<ul><li><p>Example:</p>${pre}</li></ul>`],
    ]) {
      const item = readItems({ id, url: `https://example.test/${id}`, title: 'Code', format, body }).items[0]!;
      assert.equal((await ingestItem(item, 'a', cfg, store)).status, 'new');
      const chunks = [...store.getChunks(store.keywordSearch('Code', 1000).map(h => h.id)).values()]
        .filter(c => c.url === item.url).sort((a, b) => a.id - b.id);
      assert(chunks.length > 1);
      const bodies = chunks.flatMap(chunk => [...chunk.text.matchAll(/(`+)\n([\s\S]*?)\n\1(?=\n|$)/g)].map(m => m[2]!));
      assert.equal(bodies.join(''), code);
    }
    const tables = [
      ['<tr><th>Role</th><th>Permission</th></tr><tr><td rowspan="2">Admin</td><td>Read</td></tr><tr><td>Write</td></tr>', '| Admin | Write |'],
      ['<tr><td rowspan="2" colspan="2">Admin</td><td>Read</td></tr><tr><td>Write</td></tr>', '| Admin | | Write |'],
      ['<tbody><tr><td rowspan="0">Admin</td><td>Read</td></tr><tr><td>Write</td></tr></tbody><tbody><tr><td>User</td><td>Read</td></tr></tbody>', '| User | Read |'],
    ];
    for (const [html, expected] of tables) {
      const item = readItems({ id: 'table', url: 'https://example.test/table', title: 'Matrix', format: 'html', body: `<table>${html}</table>` }).items[0]!;
      await ingestItem(item, 'a', { ...cfg, chunk: { ...cfg.chunk, targetChars: 1400 } }, store);
      const text = [...store.getChunks(store.keywordSearch('Matrix', 100).map(h => h.id)).values()].map(c => c.text).join('\n');
      assert(text.includes(expected!), text);
    }
    assert.throws(() => extractPage('https://example.test', '<table><tr><td rowspan="999999999">X</td></tr></table>'), ExtractionError);
    assert.throws(() => extractPage('https://example.test', '<table><tr><td rowspan="1000">' + 'x'.repeat(3000) + '</td></tr>' + '<tr><td>Y</td></tr>'.repeat(999) + '</table>'), ExtractionError);
  });
}

async function retrieval() {
  await fixture(async (cfg, store) => {
    for (const [id, copies, date] of [['old', 60, Date.parse('2020-01-01')], ['new', 1, Date.now()]] as const) {
      const url = `https://example.test/${id}`;
      store.upsertPage({ url, externalId: id, source: 'a', title: 'Onboarding', description: '', language: 'en', embedModel: 'test', sourceUpdated: date },
        Array.from({ length: copies }, (_, ordinal) => ({ url, anchorUrl: url, pageTitle: 'Onboarding', heading: 'Training', ordinal,
          text: `Onboarding training takes ${id === 'new' ? 'thirty' : 'twenty'} days.` })), Array.from({ length: copies }, () => new Float32Array([1, 0])));
    }
    const original = store.searchPassages.bind(store);
    const limits: number[] = [];
    store.searchPassages = (...args) => { limits.push(args[2]); return original(...args); };
    const oldFetch = globalThis.fetch;
    globalThis.fetch = async (_url, init) => Response.json(init?.method === 'POST' ? { data: [{ index: 0, embedding: [1, 0] }] } : { data: [{ id: 'test' }] });
    try {
      for (const embed of [null, { host: 'http://retrieval.test', protocol: 'openai', model: 'test', keepAlive: '5m' }]) {
        limits.length = 0;
        const hits = await search('onboarding', { ...cfg, embed }, store);
        assert.equal(hits.length, 2);
        assert(hits[0]!.url.endsWith('/new'));
        // One fetch at the ceiling; the widening rounds run on its prefixes.
        // The old loop called the store once per round: [60, 120] here.
        assert.deepEqual(limits, [480]);
        assert.equal((await search('onboarding', { ...cfg, embed }, store, new Set(['missing']))).length, 0);
      }
      // The budget stays bounded, even when every candidate is redundant.
      const repeated = original('onboarding', null, 1, '', null);
      limits.length = 0;
      store.searchPassages = (...args) => {
        limits.push(args[2]);
        return { ...repeated, keywordHits: Array(args[2]).fill(repeated.keywordHits[0]!), vectorHits: [] };
      };
      assert.equal((await search('onboarding', cfg, store)).length, 1);
      assert.deepEqual(limits, [480]);
    } finally { globalThis.fetch = oldFetch; store.searchPassages = original; }
  });
}

async function splitCancellation() {
  await fixture(async cfg => {
    const oldFetch = globalThis.fetch;
    let rightStarted!: () => void;
    const started = new Promise<void>(resolve => { rightStarted = resolve; });
    let modelSignal: AbortSignal | undefined;
    const calls: string[][] = [];
    globalThis.fetch = async (_url, init) => {
      if (init?.method !== 'POST') return Response.json({ data: [{ id: 'test' }] });
      const { input } = JSON.parse(String(init.body)) as { input: string[] };
      calls.push(input);
      if (input.length > 1) return new Response('split', { status: 413 });
      if (input[0] === 'right') {
        modelSignal = init.signal!;
        rightStarted();
        return new Promise<Response>((_resolve, reject) => {
          init.signal!.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
        });
      }
      return Response.json({ data: [{ index: 0, embedding: [1, 0] }] });
    };
    const leftAbort = new AbortController(), rightAbort = new AbortController();
    try {
      const ecfg = { ...cfg, server: { ...cfg.server, embedConcurrency: 1 },
        embed: { host: 'http://split.test', protocol: 'openai', model: 'test', keepAlive: '5m' } };
      const left = embedDocuments(ecfg, ['left'], leftAbort.signal);
      const right = embedDocuments(ecfg, ['right'], rightAbort.signal);
      const rejected = assert.rejects(right, { name: 'AbortError' });
      await started; await left;
      rightAbort.abort(); await rejected;
      assert(modelSignal!.aborted);
      const next = await embedDocuments(ecfg, ['next'], AbortSignal.timeout(1000));
      assert.equal(next[0]![0], 1);
      assert.deepEqual(calls, [['left', 'right'], ['left'], ['right'], ['next']]);
      assert.equal(leftAbort.signal.aborted, false);
    } finally { leftAbort.abort(); rightAbort.abort(); globalThis.fetch = oldFetch; }
  });
}

async function vectorCache() {
  await fixture(async (cfg, store) => {
    let seed = 123;
    const random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 2 ** 32 - .5; };
    const expected: { id: number; vec: Float32Array; source: string }[] = [];
    for (let page = 0; page < 40; page++) {
      const source = page < 4 ? 'a' : 'b';
      const url = `https://example.test/vector/${page}`;
      const vecs = Array.from({ length: 16 }, () => normalize(Float32Array.from({ length: 16 }, (_, d) =>
        page % 3 === 0 ? random() : (d === 0 ? (page % 2 ? 1 : -1) : 0) + random() * .02)));
      store.upsertPage({ url, externalId: String(page), source, title: 'Vectors', description: '', language: null, embedModel: 'test' },
        vecs.map((_, ordinal) => ({ url, anchorUrl: url, pageTitle: 'Vectors', heading: '', ordinal, text: 'Vector test content.' })), vecs);
      vecs.forEach((vec, i) => expected.push({ id: page * 16 + i + 1, vec, source }));
    }
    // The full list: `assertSameTopK` sorts it and tolerates f32-vs-f64 noise.
    const brute = (query: Float32Array, sources: Set<string> | null) => expected.filter(e => !sources || sources.has(e.source))
      .map(e => ({ id: e.id, score: e.vec.reduce((sum, v, i) => sum + v * query[i]!, 0) }));
    const reader = new Store(cfg.dbPath, { vectorCacheBytes: 8192 });
    try {
      const query = normalize(Float32Array.from({ length: 16 }, random));
      assertSameTopK(reader.vectorSearch(query, 10, 'test', new Set(['a'])), brute(query, new Set(['a'])), 10);
      assert.equal(reader.vectorCacheStats().pages, 4);
      assert(reader.vectorCacheStats().bytes < 8192);
      for (let i = 0; i < 8; i++) {
        const q = normalize(Float32Array.from({ length: 16 }, random));
        for (const sources of [null, new Set(['a']), new Set<string>()]) {
          assertSameTopK(reader.vectorSearch(q, 10, 'test', sources), brute(q, sources), 10);
          assert(reader.vectorCacheStats().bytes <= 8192);
        }
      }
      // An outside writer: only that page may be refreshed; never show old vectors.
      store.removePage({ source: 'a', externalId: '0' });
      assert(reader.vectorSearch(query, 100, 'test', new Set(['a'])).every(h => h.id > 16));
    } finally { reader.close(); }
    const cold = new Store(cfg.dbPath, { vectorCacheBytes: 8192 });
    try {
      let checks = 0;
      assert.throws(() => cold.vectorSearch(new Float32Array(16), 10, 'test', null, () => ++checks > 5), { name: 'AbortError' });
      assert.equal(cold.vectorCacheStats().bytes, 0);
      assert(checks <= 6);
      assert.equal(cold.vectorSearch(new Float32Array(16), 10, 'different-model').length, 0);
    } finally { cold.close(); }
    const uncached = new Store(cfg.dbPath, { vectorCacheBytes: 0 });
    try {
      assert.equal(uncached.vectorSearch(new Float32Array(16), 10, 'test').length, 10);
      assert.equal(uncached.vectorCacheStats().bytes, 0);
    } finally { uncached.close(); }
  });
}

async function streamingInput() {
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-stream-input-'));
  try {
    // Imported directly. This used to hold a copy of the script with the last
    // lines cut off and exports bolted on, because `main()` would otherwise run
    // on import. That copy drifted away from the original with every change to
    // the end of the file.
    const values = [{ id: '1', body: 'Nested ] },{ \\" 😀', array: [null, { x: '\n\t' }] }, null, true, false, 1e-5, 'é😀', [], {}];
    for (const value of [values, values[0], false, 1, 'x', []]) {
      const json = JSON.stringify(value);
      for (const size of [1, 2, 7, 65536]) {
        const chunks = Array.from({ length: Math.ceil(json.length / size) }, (_, i) => json.slice(i * size, (i + 1) * size));
        const found = [];
        for await (const frame of parseJsonItems(chunks)) { assert.equal(frame.error, null); found.push(frame.value); }
        assert.deepEqual(found, Array.isArray(value) ? value : [value]);
      }
    }
    for (const json of ['', '[', '[1,]', '[,1]', '[1 2]', '{} {}', '{"x":}', '["unterminated]', '[1] extra']) {
      await assert.rejects(async () => { for await (const _ of parseJsonItems([...json])) { /* validate to EOF */ } });
    }
    const oversized = [];
    for await (const frame of parseJsonItems(['[' + JSON.stringify('x'.repeat(1000)) + ',{}]'], 64)) oversized.push(frame);
    assert.match(oversized[0]!.error!, /exceeds/);
    assert.deepEqual(oversized[1]!.value, {});
    let reads = 0, closed = false;
    async function* chunks() {
      try { reads++; yield '[{"id":1},'; reads++; yield '{"id":2}]'; } finally { closed = true; }
    }
    const iterator = parseJsonItems(chunks());
    assert.deepEqual((await iterator.next()).value!.value, { id: 1 });
    assert.equal(reads, 1); // the second input buffer has not been asked for yet
    await iterator.return(); assert(closed);

    const file = join(dir, 'items.json'), bad = join(dir, 'bad.json');
    const items = Array.from({ length: 10000 }, (_, i) => ({ id: String(i), url: 'https://example.test/shared', body: 'é😀'.repeat(20) }));
    writeFileSync(file, JSON.stringify(items));
    writeFileSync(bad, '[' + JSON.stringify(items[0]) + ',]');
    const errors = new Map();
    const counts = await countItems([file, bad, 'unopened-stream'], new Set([file, bad]), () => {}, errors);
    assert.equal(counts.get(file), 10000); assert.equal(counts.get(bad), 1);
    assert(!counts.has('unopened-stream'));
    let count = 0;
    for await (const entry of readOneFile(file, dir, newSeen())) {
      assert.equal(entry.reason, undefined); assert.deepEqual(entry.item, items[count++]);
    }
    assert.equal(count, 10000);
    const rejected = [];
    for await (const entry of readOneFile(bad, dir, newSeen(), errors.get(bad))) rejected.push(entry);
    assert.equal(rejected.length, 1); assert(rejected[0]!.reason); assert(!rejected[0]!.item);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

const cases: [string, () => Promise<void>][] = [
  ['1: code stays intact all the way into storage; table spans keep column relations and limits', fidelity],
  ['2: unique candidates are topped up, recent content wins and the budget stays bounded', retrieval],
  ['3: after a split batch the last cancellation stops the model and the next work can start', splitCancellation],
  ['4: a bounded vector cache and exact search results, including invalidation and early cancellation', vectorCache],
  ['5: JSON input streams with an exact count, backpressure, Unicode and error isolation', streamingInput],
];
export async function testDeepFixes(check: Check, only?: number) {
  for (const [i, [name, work]] of cases.entries()) {
    if (only && only !== i + 1) continue;
    try { await work(); check(name, true); } catch (err) { check(name, false, (err as Error).stack); }
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await testDeepFixes((name, ok, detail) => { console.log(ok ? 'PASS' : 'FAIL', name, detail ?? ''); if (!ok) process.exitCode = 1; }, Number(process.argv[2]) || undefined);
}
