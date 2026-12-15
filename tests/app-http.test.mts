import '../scripts/isolate-fixture-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../src/store.js';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { buildPrompt, ContextBudgetError } from '../src/answer.js';
import { IncompleteAnswerError } from '../src/model.js';
import { chatStream as ollamaStream } from '../src/ollama.js';
import { chatStream as openaiStream } from '../src/openai.js';
import { SearchWorker } from '../src/search-worker-client.js';
import { QueryCache } from '../src/query-cache.js';
import { WorkQueue, QueueFullError } from '../src/work-queue.js';
import { questionUrl, shouldReask } from '../public/route-state.js';
import { groupByPage } from '../public/citations.js';
import { search } from '../src/search.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { close, listen } from './helpers.mjs';

type Check = (name: string, ok: boolean, detail?: string) => void;

test('App over HTTP — upload, DELETE, migration, search, queues', async (t) => {
  console.log('\nIntegration after the app review');
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-review-'));
  let embeddings = 0;
  let streamMode = 'complete';
  let slowEmbeddings = false;
  let embeddingStarted: (() => void) | null = null;
  let cancelledEmbeddings = 0;
  const model = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'embed' }, { id: 'chat' }] }));
    if (req.url === '/v1/embeddings') {
      embeddings++;
      if (slowEmbeddings) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 3000);
          res.once('close', () => {
            clearTimeout(timer);
            if (!res.writableFinished) cancelledEmbeddings++;
            resolve();
          });
          embeddingStarted?.();
        });
        if (res.destroyed) return;
      }
      if (!slowEmbeddings) embeddingStarted?.();
      await delay(15);
      return res.end(JSON.stringify({ data: body.input.map((text: string, index: number) => ({
        index, embedding: /unrelated|astronaut|mars|football/i.test(text) ? [0, 1] : [1, 0],
      })) }));
    }
    if (req.url === '/v1/chat/completions') {
      if (!body.stream) return res.end('{}');
      res.setHeader('content-type', 'text/event-stream');
      res.write('data: {"choices":[{"delta":{"content":"Plugins work [1]."}}]}\n\n');
      if (streamMode !== 'truncated') {
        res.write(`data: {"choices":[{"delta":{},"finish_reason":"${streamMode === 'length' ? 'length' : 'stop'}"}]}\n\n`);
        res.write('data: [DONE]\n\n');
      }
      return res.end();
    }
    res.statusCode = 404; res.end('{}');
  });
  await new Promise<void>((resolve) => model.listen(0, '127.0.0.1', resolve));
  const host = `http://127.0.0.1:${(model.address() as { port: number }).port}`;
  const configFile = join(dir, 'config.json');
  writeFileSync(configFile, JSON.stringify({
    sources: [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }],
    chat: { host, protocol: 'openai', model: 'chat', warmup: false },
    embed: { host, protocol: 'openai', model: 'embed' }, dbPath: join(dir, 'app.db'),
    server: { uploadConcurrency: 2 },
  }));
  const cfg = await loadConfig(configFile);
  const { app, connectModels, store } = await createApp(cfg, 'test-token');
  const headers = { authorization: 'Bearer test-token' };
  const item = <T extends object>(extra: T = {} as T) => ({ id: '1', url: 'https://example.test/page', title: 'Plugins',
    format: 'markdown', body: '## Plugins {#plugins}\n\nYou can configure and use plugins for the documentation.', ...extra });
  const upload = async (source: string, payload: object, force = false) =>
    (await app.inject({ method: 'POST', url: `/api/upload/${source}${force ? '?force=1' : ''}`, headers, payload })).json();
  try {
    await t.test('Without a token the upload routes do not exist', async () => {
      // The most expensive uncovered invariant: every existing test passes a
      // token, so nothing checked that `createApp(cfg, null)` leaves the routes
      // out. A regression to `accessToken ?? ''` or an unconditional
      // registration passed the whole suite — while this is the only write path
      // the app has.
      const without = await createApp(cfg, null);
      try {
        for (const [method, url] of [
          ['GET', '/api/upload'],
          ['POST', '/api/upload/a'],
          ['POST', '/api/upload/a/check'],
          ['DELETE', '/api/upload/a/1'],
        ] as const) {
          const res = await without.app.inject({ method, url, payload: method === 'GET' ? undefined : {} });
          assert.equal(res.statusCode, 404, `${method} ${url}`);
        }
        // Reading keeps working; off is not the same as broken.
        const status = await without.app.inject({ method: 'GET', url: '/api/status' });
        assert.equal(status.statusCode, 200);
        // No token, no writer thread: nothing that can die.
        assert.deepEqual(status.json().writer, { thread: false, ok: true, crashes: 0, lastCrash: null, stopped: null });
      } finally { await without.app.close(); }
      // With a token the uploads write on a thread, and /api/status carries its
      // health next to the search worker's: a writer that stopped for good was
      // invisible there while every upload failed.
      const writer = (await app.inject('/api/status')).json().writer;
      assert.equal(writer.thread, true);
      assert.equal(writer.ok, true);
      assert.equal(writer.stopped, null);
      const health = await app.inject('/api/health');
      assert.equal(health.statusCode, 200);
      assert.deepEqual(health.json(), { ok: true, reasons: [] });
    });

    await t.test('/api/health is public, so a stopped writer gives a fixed reason without its crash text', async () => {
      const real = store.writerHealth.bind(store);
      const crash = 'SQLITE_IOERR: disk I/O error at /srv/secret/index.db';
      store.writerHealth = () => ({ thread: true, ok: false, crashes: 5, lastCrash: crash, stopped: crash });
      try {
        const health = await app.inject('/api/health');
        assert.equal(health.statusCode, 503);
        assert.equal(health.json().ok, false);
        assert.doesNotMatch(health.body, /secret|SQLITE/);
        assert.deepEqual(health.json().reasons, ['the store writer stopped and does not restart']);
      } finally { store.writerHealth = real; }
    });

    await t.test('A wrong but non-empty token is rejected', async () => {
      // Only "no header" was checked; `tokenMatches` itself was not.
      const res = await app.inject({ method: 'GET', url: '/api/upload',
        headers: { authorization: 'Bearer wrong-token' } });
      assert.equal(res.statusCode, 401);
      const short = await app.inject({ method: 'GET', url: '/api/upload',
        headers: { authorization: 'Bearer test' } });
      assert.equal(short.statusCode, 401);
    });

    await t.test('GET /api/upload reports the number of embed slots as the ceiling for the uploader', async () => {
      const info = (await app.inject({ method: 'GET', url: '/api/upload', headers })).json();
      assert.equal(info.upload.embedConcurrency, cfg.server.embedConcurrency);
      assert.equal(info.upload.fingerprintVersion, 1);
    });

    await t.test('HTTP upload: the same URL in two sources stays two items', async () => {
      assert.equal((await upload('a', item())).new, 1);
      assert.equal((await upload('b', item())).new, 1);
      assert.equal(store.countPages('a'), 1);
      assert.equal(store.countPages('b'), 1);
      assert.equal((await upload('a', item({ id: '2', body: 'Another independent plugin item with the same URL.' }))).new, 1);
      assert.equal(store.countPages('a'), 2);
    });
    await t.test('HTTP upload: URL and date change without embedding again', async () => {
      const before = embeddings;
      const updated = item({ url: 'https://example.test/moved', lastUpdated: '2026-09-10T12:00:00Z' });
      assert.equal((await upload('a', updated)).updated, 1);
      assert.equal(embeddings, before);
      assert.equal((await upload('a', updated)).skipped, 1);
      const state = store.pageState({ source: 'a', externalId: '1' })!;
      assert.equal(state.url, updated.url);
      assert.equal(state.sourceUpdated, Date.parse(updated.lastUpdated));
      const chunks = [...store.getChunks(store.keywordSearch('plugins', 20, new Set(['a'])).map((x) => x.id)).values()];
      assert(chunks.some((c) => c.anchorUrl === 'https://example.test/moved#plugins'));
      assert.equal((await upload('a', updated, true)).updated, 1);
      assert(embeddings > before);
    });
    await t.test('HTTP upload: a duplicate id is reported and a failed move keeps the item', async () => {
      const duplicate = await upload('a', [item({ id: 'dup', url: 'https://example.test/dup1' }), item({ id: 'dup', url: 'https://example.test/dup2' })]);
      assert.equal(duplicate.new, 1); assert.equal(duplicate.failed, 1);
      assert.match(duplicate.results.find((r: { status: string }) => r.status === 'failed').reason, /duplicate id/);
      const before = store.pageState({ source: 'a', externalId: '1' });
      assert.equal((await upload('a', item({ url: 'https://example.test/empty-moved', format: 'html', body: '<script>nothing</script>' }))).failed, 1);
      assert.deepEqual(store.pageState({ source: 'a', externalId: '1' }), before);
      assert(store.pageState({ source: 'b', externalId: '1' }));
    });
    await t.test('A move also refreshes a title that was derived from the URL', async () => {
      const plain = { id: 'untitled', format: 'text',
        url: 'https://example.test/untitled-old', body: 'Content without an explicit title or main heading.' };
      await upload('a', plain);
      const before = embeddings;
      await upload('a', { ...plain, url: 'https://example.test/untitled-new' });
      assert.equal(store.pageState({ source: 'a', externalId: 'untitled' })?.title, 'https://example.test/untitled-new');
      assert(embeddings > before);
      await store.removePageAsync({ source: 'a', externalId: 'untitled' });
    });
    await t.test('DELETE requires a token, is repeatable and removes only that source plus id', async () => {
      assert.equal((await app.inject({ method: 'DELETE', url: '/api/upload/b/1' })).statusCode, 401);
      const deleted = await app.inject({ method: 'DELETE', url: '/api/upload/b/1', headers });
      assert.equal(deleted.json().status, 'deleted');
      assert.equal((await app.inject({ method: 'DELETE', url: '/api/upload/b/1', headers })).json().status, 'not_found');
      assert(store.pageState({ source: 'a', externalId: '2' }));
    });
    await t.test('Keyword-only HTTP upload, retrieval and statistics work without an embed server', async () => {
      const localCfg = { ...cfg, embed: null, dbPath: join(dir, 'keyword.db') };
      const local = await createApp(localCfg, 'test-token');
      try {
        const response = await local.app.inject({ method: 'POST', url: '/api/upload/a', headers,
          payload: item({ body: '## One\n\nManaging plugins.\n\n## Two\n\nInstalling plugins.\n\n## Three\n\nConfiguring plugins.' }) });
        assert.equal(response.json().new, 1);
        assert.equal(response.json().results[0].chunks, 3);
        const hits = (await local.app.inject('/api/search?q=plugins')).json().hits;
        assert.equal(hits.length, 3);
        const stats = (await local.app.inject('/api/stats')).json();
        assert.equal(stats.sources[0].withoutDate, 1);
        assert.equal(stats.index.embedModel, null);
        assert(stats.index.lastIndexedAt > 0);
      } finally { await local.app.close(); }
    });
    await t.test('Migration keeps the page id, chunks, metadata and vectors', async () => {
      const path = join(dir, 'legacy.db');
      const db = new DatabaseSync(path);
      // Column order of an older database, with the later columns appended.
      db.exec(`CREATE TABLE pages(id INTEGER PRIMARY KEY,url TEXT NOT NULL UNIQUE,source TEXT NOT NULL,
        title TEXT NOT NULL,description TEXT NOT NULL DEFAULT '',language TEXT,fetched_at INTEGER NOT NULL,
        embed_model TEXT NOT NULL DEFAULT '',source_updated INTEGER,content_hash TEXT,external_id TEXT);
        CREATE TABLE chunks(id INTEGER PRIMARY KEY,page_id INTEGER NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
        ordinal INTEGER NOT NULL,heading TEXT NOT NULL DEFAULT '',anchor_url TEXT NOT NULL,text TEXT NOT NULL,embedding BLOB);
        INSERT INTO pages VALUES(7,'https://example.test/old','a','Legacy','','nl',123,'embed',456,'hash','old');`);
      db.prepare("INSERT INTO chunks VALUES(9,7,0,'','https://example.test/old','Plugins preserved',?)")
        .run(new Uint8Array(new Float32Array([1, 0]).buffer));
      db.close();
      const migrated = new Store(path);
      try {
        assert.equal(migrated.getChunks([9]).get(9)?.pageId, 7);
        assert.equal(migrated.pageState({ source: 'a', externalId: 'old' })?.sourceUpdated, 456);
        assert.equal(migrated.pageState({ source: 'a', externalId: 'old' })?.hash, 'hash');
        assert.equal(migrated.vectorSearch(new Float32Array([1, 0]), 1, 'embed')[0]?.id, 9);
        assert.equal(migrated.stats().embedModel, 'embed');
      } finally { migrated.close(); }
      const verify = new DatabaseSync(path);
      assert.equal(verify.prepare('PRAGMA foreign_key_check').all().length, 0);
      verify.close();
    });
    await t.test('Migration survives the duplicate that UNIQUE(url) created itself', async () => {
      // Under the old index a renamed page produced a second row with the same
      // external_id. The unique index that enforces the new identity tripped
      // over that: the table rebuild committed, creating the index threw, and on
      // the next start the migration no longer saw UNIQUE(url) and failed
      // identically — permanently unstartable.
      const path = join(dir, 'legacy-duplicate.db');
      const db = new DatabaseSync(path);
      db.exec(`CREATE TABLE pages(id INTEGER PRIMARY KEY,url TEXT NOT NULL UNIQUE,source TEXT NOT NULL,
        title TEXT NOT NULL,description TEXT NOT NULL DEFAULT '',language TEXT,fetched_at INTEGER NOT NULL,
        embed_model TEXT NOT NULL DEFAULT '',source_updated INTEGER,content_hash TEXT,external_id TEXT);
        CREATE TABLE chunks(id INTEGER PRIMARY KEY,page_id INTEGER NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
        ordinal INTEGER NOT NULL,heading TEXT NOT NULL DEFAULT '',anchor_url TEXT NOT NULL,text TEXT NOT NULL,embedding BLOB);
        INSERT INTO pages VALUES(1,'https://example.test/old','a','Old title','','nl',100,'embed',null,null,'PROJ-1');
        INSERT INTO pages VALUES(2,'https://example.test/new','a','New title','','nl',200,'embed',null,null,'PROJ-1');`);
      db.close();
      // Opening it twice: the second round proves nothing was left half done.
      for (const round of [1, 2]) {
        const store = new Store(path);
        try {
          assert.equal(store.stats().pages, 1, `round ${round}`);
          // The newest row wins; that is what the source delivered last.
          assert.equal(store.pageState({ source: 'a', externalId: 'PROJ-1' })?.url, 'https://example.test/new');
        } finally { store.close(); }
      }
    });
    await t.test('The search worker sees changes and deletions without a restart', async () => {
      const worker = new SearchWorker(cfg);
      try {
        await worker.searchCandidates('plugins', new Float32Array([1, 0]), 20, 'embed', null);
        await upload('a', item({ id: 'worker', url: 'https://example.test/worker', body: 'Plugins have been updated for the worker check.' }));
        const after = await worker.searchCandidates('worker', new Float32Array([1, 0]), 20, 'embed', new Set(['a']));
        assert([...after.chunks.values()].some((c) => c.url.endsWith('/worker')));
        await store.removePageAsync({ source: 'a', externalId: 'worker' });
        const deleted = await worker.searchCandidates('worker', new Float32Array([1, 0]), 20, 'embed', null);
        assert(![...deleted.chunks.values()].some((c) => c.url.endsWith('/worker')));
        await assert.rejects(async () => worker.searchCandidates('plugins', null, 20, '', null, AbortSignal.abort()), { name: 'AbortError' });
      } finally { await worker.close(); }
    });
    await t.test('A different source filter re-asks; mode links keep the sources and the language', () => {
      // This used to live here as a source fragment run through
      // `vm.runInContext`, because `app.js` touches the DOM the moment it is
      // imported. The decision itself now lives in `route-state.js` and can
      // simply be called.
      const base = { question: 'plugins', mode: 'page' as const, answerSources: null,
        answerLanguage: 'nl', language: 'nl', view: 'results' };
      const url = { question: 'plugins', mode: 'page' as const, sources: null };
      assert.equal(shouldReask(base, url), false);
      // A different source filter must put the question to the model again.
      assert.equal(shouldReask(base, { ...url, sources: new Set(['a']) }), true);
      const link = new URL(questionUrl('/', 'plugins', 'refs', 'fr', new Set(['a'])), 'http://test');
      assert.equal(link.searchParams.get('sources'), 'a');
      assert.equal(link.searchParams.get('lang'), 'fr');
      assert.equal(link.searchParams.get('refs'), 'true');
      assert.equal(groupByPage([{ n: 1, pageId: 1, url: 'https://same' }, { n: 2, pageId: 2, url: 'https://same' }]).length, 2);
    });
    await t.test('The context reserves maxTokens and refuses an unusably small window', async () => {
      const hit = { id: 1, url: 'https://x', anchorUrl: 'https://x', pageTitle: 'P', heading: '',
        text: 'text '.repeat(10000), source: 'a', sourceTitle: 'A', sourceUpdated: null, score: 1,
        from: { keyword: 1, vector: 1 } };
      const small = await buildPrompt('Question', [hit], { ...cfg, chat: { ...cfg.chat, maxTokens: 1500 } }, 'page');
      const large = await buildPrompt('Question', [hit], { ...cfg, chat: { ...cfg.chat, maxTokens: 4000 } }, 'page');
      assert(large.used[0]!.text.length < small.used[0]!.text.length);
      await assert.rejects(buildPrompt('Question', [hit], { ...cfg, chat: { ...cfg.chat, numCtx: 1024 } }, 'page'), ContextBudgetError);
    });
    await t.test('The SSE route reports an aborted and a truncated answer as an error, without a global offline status', async () => {
      assert((await connectModels()).ok);
      for (const mode of ['truncated', 'length', 'complete']) {
        streamMode = mode;
        const response = await app.inject('/api/ask?q=plugins&refs=true&sources=a');
        if (mode === 'complete') assert.match(response.body, /event: done/);
        else { assert.match(response.body, /error.incomplete/); assert.doesNotMatch(response.body, /event: done/); }
        assert.equal((await app.inject('/api/status')).json().ollama.ok, true);
      }
    });
    await t.test('Both protocol parsers reject EOF without a closing message', async () => {
      const partial = http.createServer((req, res) => {
        if (req.url === '/v1/chat/completions') {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.end('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n');
        } else if (req.url === '/api/chat') {
          res.writeHead(200, { 'content-type': 'application/x-ndjson' });
          res.end('{"message":{"content":"partial"}}\n');
        } else res.writeHead(404).end();
      });
      const host = `http://127.0.0.1:${await listen(partial)}`;
      try {
        for (const protocol of ['openai', 'ollama']) {
          const slot = { promptTokens: null, reason: null };
          const stream = protocol === 'openai'
            ? openaiStream({ host, model: 'chat', temperature: 0, maxTokens: 10, foldSystem: false }, [], slot)
            : ollamaStream({ host, model: 'chat', temperature: 0, maxTokens: 10, numCtx: 8192, keepAlive: '10m', thinking: false }, [], slot);
          assert.deepEqual(await stream.next(), { value: 'partial', done: false });
          await assert.rejects(stream.next(), IncompleteAnswerError);
        }
      } finally { await close(partial); }
    });
    await t.test('Repeated questions share one embedding and irrelevant vectors are rejected', async () => {
      const before = embeddings;
      await Promise.all([search('identical question plugins', cfg, store), search('identical question plugins', cfg, store)]);
      assert.equal(embeddings - before, 1);
      await search('identical question plugins', cfg, store);
      assert.equal(embeddings - before, 1);
      assert.equal((await search('unrelated astronaut', cfg, store)).length, 0);
      assert((await search('plugins', cfg, store)).length > 0);
    });
    await t.test('Shared embedding: one cancellation lets the other readers through; the last cancellation stops the work', async () => {
      const cache = new QueryCache<number>();
      let calls = 0;
      const loader = async (signal: AbortSignal) => { calls++; await delay(15, undefined, { signal }); return 7; };
      const abort = new AbortController();
      const first = cache.get('key', loader, abort.signal);
      const second = cache.get('key', loader);
      abort.abort();
      await assert.rejects(first, { name: 'AbortError' });
      assert.equal(await second, 7); assert.equal(calls, 1);
      let stopped = false;
      const all = new AbortController();
      const last = cache.get('other', async (signal) => {
        try { await delay(1000, undefined, { signal }); } finally { stopped = signal.aborted; }
        return 1;
      }, all.signal);
      await delay(0); all.abort();
      await assert.rejects(last, { name: 'AbortError' });
      await delay(0); assert(stopped);
    });
    await t.test('The queue bounds the work, gives questions priority and drops cancelled work', async () => {
      const queue = new WorkQueue(1, 2);
      let release!: () => void;
      const active = queue.run(() => new Promise<void>((resolve) => { release = resolve; }));
      await delay(0);
      const order: string[] = [];
      const uploadJob = queue.run(async () => { order.push('upload'); }, undefined, 1);
      const questionJob = queue.run(async () => { order.push('question'); });
      await assert.rejects(queue.run(async () => {}), QueueFullError);
      release(); await Promise.all([active, uploadJob, questionJob]);
      assert.deepEqual(order, ['question', 'upload']);
      await assert.rejects(async () => queue.run(async () => {}, AbortSignal.abort()), { name: 'AbortError' });
    });
    await t.test('Concurrent HTTP updates and DELETE share the identity lock', async () => {
      const changes = await Promise.all([
        upload('a', item({ id: 'race', url: 'https://example.test/race', body: 'First version of the plugin configuration settings.' })),
        upload('a', item({ id: 'race', url: 'https://example.test/race', body: 'Second version of the plugin configuration settings.' })),
      ]);
      assert.equal(changes.reduce((n, r) => n + r.new, 0), 1);
      assert.equal(changes.reduce((n, r) => n + r.updated, 0), 1);
      const matches = store.getChunks(store.keywordSearch('Second', 20, new Set(['a'])).map((h) => h.id));
      assert.equal([...matches.values()].filter((c) => c.url === 'https://example.test/race').length, 1);
      const started = new Promise<void>((resolve) => { embeddingStarted = resolve; });
      const pending = upload('a', item({ id: 'race', url: 'https://example.test/race', body: 'Third version of the plugin configuration settings.' }));
      await started;
      embeddingStarted = null;
      await Promise.all([pending, app.inject({ method: 'DELETE', url: '/api/upload/a/race', headers })]);
      assert.equal(store.pageState({ source: 'a', externalId: 'race' }), null);
    });
    await t.test('The search evaluator checks paraphrases and unanswerable questions over HTTP', async () => {
      await upload('a', item({ id: 'eval', url: 'https://example.test/plugins' }));
      await app.listen({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
      const { stdout } = await promisify(execFile)(process.execPath, [
        new URL('../scripts/evaluate.js', import.meta.url).pathname,
        new URL('./fixtures/relevance.json', import.meta.url).pathname, base,
      ]);
      assert.match(stdout, /"correct": 4/);
      assert.match(stdout, /"unanswerableAccuracy": 1/);
    });
    await t.test('A closed HTTP search request stops the running model embedding', async () => {
      slowEmbeddings = true;
      const started = new Promise<void>((resolve) => { embeddingStarted = resolve; });
      const abort = new AbortController();
      const base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
      const response = fetch(`${base}/api/search?q=cancel-this-unique-question`, { signal: abort.signal });
      try {
        await Promise.race([started, delay(2000).then(() => { throw new Error('embedding did not start'); })]);
        abort.abort();
        await assert.rejects(response, { name: 'AbortError' });
        for (let i = 0; i < 50 && !cancelledEmbeddings; i++) await delay(10);
        assert.equal(cancelledEmbeddings, 1);
        assert.equal((await app.inject('/api/status')).json().ollama.ok, true);
      } finally { abort.abort(); slowEmbeddings = false; embeddingStarted = null; }
    });
  } finally {
    await app.close();
    model.closeAllConnections();
    await new Promise<void>((resolve) => model.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('An unusable embedding answer fails the item and leaves the model server online', async () => {
  // A vector count or a dimension that is off came out as a ModelError with
  // status null — the shape of a refused connection — so one item put the app
  // offline for every visitor and started a reconnect that fixed nothing.
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-mismatch-'));
  let mode: 'ok' | 'dims' | 'count' = 'ok';
  const model = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'embed' }, { id: 'chat' }] }));
    if (req.url === '/v1/embeddings') {
      const input: string[] = mode === 'count' ? body.input.slice(1) : body.input;
      return res.end(JSON.stringify({ data: input.map((_: string, index: number) => ({
        index, embedding: mode === 'dims' ? [1, 0] : [1, 0, 0] })) }));
    }
    res.end('{}');
  });
  await new Promise<void>((resolve) => model.listen(0, '127.0.0.1', resolve));
  const host = `http://127.0.0.1:${(model.address() as { port: number }).port}`;
  const configFile = join(dir, 'config.json');
  writeFileSync(configFile, JSON.stringify({
    sources: [{ id: 'a', title: 'A' }],
    chat: { host, protocol: 'openai', model: 'chat', warmup: false },
    embed: { host, protocol: 'openai', model: 'embed' }, dbPath: join(dir, 'app.db'),
  }));
  const cfg = await loadConfig(configFile);
  const { app, connectModels } = await createApp(cfg, 'test-token');
  const push = async (id: string) => (await app.inject({ method: 'POST', url: '/api/upload/a',
    headers: { authorization: 'Bearer test-token' },
    payload: { id, url: `https://example.test/${id}`, format: 'text', body: `Plugin ${id} is configured in the settings file.` } })).json();
  try {
    assert((await connectModels()).ok);
    assert.equal((await push('first')).new, 1);

    mode = 'dims';
    const dims = await push('second');
    assert.equal(dims.failed, 1);
    assert.match(dims.results[0].reason, /2 dimensions while the index contains 3/);
    assert.equal((await app.inject('/api/status')).json().ollama.ok, true, 'a dimension mismatch put the app offline');

    mode = 'count';
    const count = await push('third');
    assert.equal(count.failed, 1);
    assert.match(count.results[0].reason, /0 embeddings for 1 texts/);
    assert.equal((await app.inject('/api/status')).json().ollama.ok, true, 'a count mismatch put the app offline');
  } finally {
    await app.close();
    model.closeAllConnections();
    await new Promise<void>((resolve) => model.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('A port in use at startup closes the store before exiting, so no WAL stays behind', async () => {
  // `listen()` failing with EADDRINUSE was a bare `throw` at the top level of
  // `server.ts`: `createApp` had already opened the store, the writer and the
  // search worker, so the process exited 1 with `index.db-wal` next to the index.
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-eaddrinuse-'));
  const taken = http.createServer();
  await new Promise<void>((resolve) => taken.listen(0, '127.0.0.1', resolve));
  const port = (taken.address() as { port: number }).port;
  try {
    const dbPath = join(dir, 'index.db');
    const configFile = join(dir, 'config.json');
    writeFileSync(configFile, JSON.stringify({
      sources: [{ id: 'a', title: 'A' }],
      chat: { host: 'http://127.0.0.1:9', protocol: 'openai', model: 'chat', warmup: false },
      embed: { host: 'http://127.0.0.1:9', protocol: 'openai', model: 'embed' },
      server: { port, host: '127.0.0.1' }, dbPath,
    }));
    const env = Object.fromEntries(Object.entries(process.env)
      .filter(([key]) => !key.startsWith('SITEMIND_') && !key.startsWith('AI_SITE_') && !key.startsWith('KEYCLOAK')));
    const result = await new Promise<{ code: number | null; stderr: string }>((resolve) => {
      const child = execFile(process.execPath, [
        '--import', import.meta.resolve('tsx'), new URL('../src/server.ts', import.meta.url).pathname,
      ], {
        // `dir` as the working directory: no `.env` of the developer's gets loaded.
        cwd: dir, timeout: 60_000,
        env: { ...env, SITEMIND_CONFIG: configFile, SITEMIND_ACCESS_TOKEN: 'test-token' },
      }, (_err, _stdout, stderr) => resolve({ code: child.exitCode, stderr }));
    });
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stderr, /EADDRINUSE/);
    assert(existsSync(dbPath), 'the store was never opened');
    assert(!existsSync(`${dbPath}-wal`), 'the WAL was left behind');
  } finally {
    await new Promise<void>((resolve) => taken.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});
