import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import vm from 'node:vm';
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
import { sameSources, questionUrl } from '../public/route-state.js';
import { groupByPage } from '../public/citations.js';
import { search } from '../src/search.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { runner } from './harness.mjs';

type Check = (name: string, ok: boolean, detail?: string) => void;

export async function testReview(check: Check) {
  console.log('\nIntegratie na de app-review');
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
        index, embedding: /unrelated|astronaut|mars|voetbal/i.test(text) ? [0, 1] : [1, 0],
      })) }));
    }
    if (req.url === '/v1/chat/completions') {
      if (!body.stream) return res.end('{}');
      res.setHeader('content-type', 'text/event-stream');
      res.write('data: {"choices":[{"delta":{"content":"Plugins werken [1]."}}]}\n\n');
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
    format: 'markdown', body: '## Plugins {#plugins}\n\nJe kunt plugins instellen en gebruiken voor de documentatie.', ...extra });
  const upload = async (source: string, payload: object, force = false) =>
    (await app.inject({ method: 'POST', url: `/api/upload/${source}${force ? '?force=1' : ''}`, headers, payload })).json();
  const run = runner(check);
  try {
    await run('Zonder token bestaan de upload-routes niet', async () => {
      // De duurste ongedekte invariant: elke bestaande test geeft een token mee,
      // dus niets toetste dat `createApp(cfg, null)` de routes wéglaat. Een
      // regressie naar `accessToken ?? ''` of een onvoorwaardelijke registratie
      // haalde de hele suite — terwijl dit het enige schrijfpad van de app is.
      const zonder = await createApp(cfg, null);
      try {
        for (const [method, url] of [
          ['GET', '/api/upload'],
          ['POST', '/api/upload/a'],
          ['POST', '/api/upload/a/check'],
          ['DELETE', '/api/upload/a/1'],
        ] as const) {
          const res = await zonder.app.inject({ method, url, payload: method === 'GET' ? undefined : {} });
          assert.equal(res.statusCode, 404, `${method} ${url}`);
        }
        // Lezen blijft wél werken; uit is niet hetzelfde als kapot.
        assert.equal((await zonder.app.inject({ method: 'GET', url: '/api/status' })).statusCode, 200);
      } finally { await zonder.app.close(); }
    });

    await run('Een fout maar niet-leeg token wordt geweigerd', async () => {
      // Alleen "geen header" werd getoetst; `tokenKlopt` zelf niet.
      const res = await app.inject({ method: 'GET', url: '/api/upload',
        headers: { authorization: 'Bearer fout-token' } });
      assert.equal(res.statusCode, 401);
      const kort = await app.inject({ method: 'GET', url: '/api/upload',
        headers: { authorization: 'Bearer test' } });
      assert.equal(kort.statusCode, 401);
    });

    await run('GET /api/upload meldt het aantal embed-slots als plafond voor de uploader', async () => {
      const info = (await app.inject({ method: 'GET', url: '/api/upload', headers })).json();
      assert.equal(info.upload.embedConcurrency, cfg.server.embedConcurrency);
      assert.equal(info.upload.fingerprintVersion, 1);
    });

    await run('HTTP-upload: dezelfde URL in twee bronnen blijft twee items', async () => {
      assert.equal((await upload('a', item())).new, 1);
      assert.equal((await upload('b', item())).new, 1);
      assert.equal(store.countPages('a'), 1);
      assert.equal(store.countPages('b'), 1);
      assert.equal((await upload('a', item({ id: '2', body: 'Een tweede onafhankelijk plugin-item met dezelfde URL.' }))).new, 1);
      assert.equal(store.countPages('a'), 2);
    });
    await run('HTTP-upload: URL en datum veranderen zonder opnieuw embedden', async () => {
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
    await run('HTTP-upload: dubbele ID wordt gemeld en een mislukte verhuizing bewaart het item', async () => {
      const duplicate = await upload('a', [item({ id: 'dup', url: 'https://example.test/dup1' }), item({ id: 'dup', url: 'https://example.test/dup2' })]);
      assert.equal(duplicate.new, 1); assert.equal(duplicate.failed, 1);
      assert.match(duplicate.results.find((r: { status: string }) => r.status === 'failed').reason, /duplicate id/);
      const before = store.pageState({ source: 'a', externalId: '1' });
      assert.equal((await upload('a', item({ url: 'https://example.test/empty-moved', format: 'html', body: '<script>nothing</script>' }))).failed, 1);
      assert.deepEqual(store.pageState({ source: 'a', externalId: '1' }), before);
      assert(store.pageState({ source: 'b', externalId: '1' }));
    });
    await run('Een verhuizing vernieuwt ook een titel die uit de URL was afgeleid', async () => {
      const plain = { id: 'untitled', format: 'text',
        url: 'https://example.test/untitled-old', body: 'Inhoud zonder expliciete titel of hoofdkop.' };
      await upload('a', plain);
      const before = embeddings;
      await upload('a', { ...plain, url: 'https://example.test/untitled-new' });
      assert.equal(store.pageState({ source: 'a', externalId: 'untitled' })?.title, 'https://example.test/untitled-new');
      assert(embeddings > before);
      store.removePage({ source: 'a', externalId: 'untitled' });
    });
    await run('DELETE vereist een token, is herhaalbaar en verwijdert alleen source plus ID', async () => {
      assert.equal((await app.inject({ method: 'DELETE', url: '/api/upload/b/1' })).statusCode, 401);
      const deleted = await app.inject({ method: 'DELETE', url: '/api/upload/b/1', headers });
      assert.equal(deleted.json().status, 'deleted');
      assert.equal((await app.inject({ method: 'DELETE', url: '/api/upload/b/1', headers })).json().status, 'not_found');
      assert(store.pageState({ source: 'a', externalId: '2' }));
    });
    await run('Keyword-only HTTP-upload, retrieval en statistieken werken zonder embedserver', async () => {
      const localCfg = { ...cfg, embed: null, dbPath: join(dir, 'keyword.db') };
      const local = await createApp(localCfg, 'test-token');
      try {
        const response = await local.app.inject({ method: 'POST', url: '/api/upload/a', headers,
          payload: item({ body: '## Een\n\nPlugins beheren.\n\n## Twee\n\nPlugins installeren.\n\n## Drie\n\nPlugins configureren.' }) });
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
    await run('Migratie behoudt pagina-ID, fragmenten, metadata en vectoren', async () => {
      const path = join(dir, 'legacy.db');
      const db = new DatabaseSync(path);
      // Kolomvolgorde van een oudere database met later toegevoegde kolommen.
      db.exec(`CREATE TABLE pages(id INTEGER PRIMARY KEY,url TEXT NOT NULL UNIQUE,source TEXT NOT NULL,
        title TEXT NOT NULL,description TEXT NOT NULL DEFAULT '',language TEXT,fetched_at INTEGER NOT NULL,
        embed_model TEXT NOT NULL DEFAULT '',source_updated INTEGER,content_hash TEXT,external_id TEXT);
        CREATE TABLE chunks(id INTEGER PRIMARY KEY,page_id INTEGER NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
        ordinal INTEGER NOT NULL,heading TEXT NOT NULL DEFAULT '',anchor_url TEXT NOT NULL,text TEXT NOT NULL,embedding BLOB);
        INSERT INTO pages VALUES(7,'https://example.test/old','a','Legacy','','nl',123,'embed',456,'hash','old');`);
      db.prepare("INSERT INTO chunks VALUES(9,7,0,'','https://example.test/old','Plugins behouden',?)")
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
    await run('Migratie overleeft het dubbel dat UNIQUE(url) zelf maakte', async () => {
      // Onder de oude index leverde een hernoemde pagina een twééde rij op met
      // dezelfde external_id. De unieke index die de nieuwe identiteit afdwingt
      // struikelde daarover: de tabelherbouw committeerde, de index-aanmaak
      // gooide, en bij de volgende start zag de migratie geen UNIQUE(url) meer
      // en faalde identiek — permanent onstartbaar.
      const path = join(dir, 'legacy-dubbel.db');
      const db = new DatabaseSync(path);
      db.exec(`CREATE TABLE pages(id INTEGER PRIMARY KEY,url TEXT NOT NULL UNIQUE,source TEXT NOT NULL,
        title TEXT NOT NULL,description TEXT NOT NULL DEFAULT '',language TEXT,fetched_at INTEGER NOT NULL,
        embed_model TEXT NOT NULL DEFAULT '',source_updated INTEGER,content_hash TEXT,external_id TEXT);
        CREATE TABLE chunks(id INTEGER PRIMARY KEY,page_id INTEGER NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
        ordinal INTEGER NOT NULL,heading TEXT NOT NULL DEFAULT '',anchor_url TEXT NOT NULL,text TEXT NOT NULL,embedding BLOB);
        INSERT INTO pages VALUES(1,'https://example.test/oud','a','Oude titel','','nl',100,'embed',null,null,'PROJ-1');
        INSERT INTO pages VALUES(2,'https://example.test/nieuw','a','Nieuwe titel','','nl',200,'embed',null,null,'PROJ-1');`);
      db.close();
      // Twee keer openen: de tweede beurt bewijst dat het niet half bleef staan.
      for (const beurt of [1, 2]) {
        const store = new Store(path);
        try {
          assert.equal(store.stats().pages, 1, `beurt ${beurt}`);
          // De nieuwste rij wint; dat is wat de bron het laatst leverde.
          assert.equal(store.pageState({ source: 'a', externalId: 'PROJ-1' })?.url, 'https://example.test/nieuw');
        } finally { store.close(); }
      }
    });
    await run('Zoekworker ziet wijzigingen en verwijderingen zonder herstart', async () => {
      const worker = new SearchWorker(cfg);
      try {
        await worker.searchCandidates('plugins', new Float32Array([1, 0]), 20, 'embed', null);
        await upload('a', item({ id: 'worker', url: 'https://example.test/worker', body: 'Plugins zijn bijgewerkt voor worker controle.' }));
        const after = await worker.searchCandidates('worker', new Float32Array([1, 0]), 20, 'embed', new Set(['a']));
        assert([...after.chunks.values()].some((c) => c.url.endsWith('/worker')));
        store.removePage({ source: 'a', externalId: 'worker' });
        const deleted = await worker.searchCandidates('worker', new Float32Array([1, 0]), 20, 'embed', null);
        assert(![...deleted.chunks.values()].some((c) => c.url.endsWith('/worker')));
        await assert.rejects(async () => worker.searchCandidates('plugins', null, 20, '', null, AbortSignal.abort()), { name: 'AbortError' });
      } finally { await worker.close(); }
    });
    await run('Bronfilter start opnieuw; moduslinks behouden bronnen en taal', () => {
      const ui = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
      const routing = ui.slice(ui.indexOf('function currentQuery()'), ui.indexOf('/* ---------------- vraag stellen'));
      let asks = 0;
      const state = { question: 'plugins', sources: new Set(['a']), antwoordSources: null, mode: 'page', antwoordTaal: 'nl', taal: 'nl' };
      const location = { pathname: '/', search: '?q=plugins&lang=nl' };
      const context = { state, location, sameSources, questionUrl, URLSearchParams, isTaal: () => true,
        history: { replaceState(_s: unknown, _t: unknown, url: string) { location.search = url.slice(url.indexOf('?')); } },
        els: { body: { dataset: { view: 'results' } } }, ask() { asks++; } };
      vm.createContext(context);
      vm.runInContext(routing + '\nnavigate(state.question, {replace: true, sources: state.sources});', context);
      assert.equal(asks, 1);
      const link = new URL(questionUrl('/', 'plugins', 'refs', 'fr', new Set(['a'])), 'http://test');
      assert.equal(link.searchParams.get('sources'), 'a');
      assert.equal(link.searchParams.get('lang'), 'fr');
      assert.equal(link.searchParams.get('refs'), 'true');
      assert.equal(groupByPage([{ n: 1, pageId: 1, url: 'https://same' }, { n: 2, pageId: 2, url: 'https://same' }]).length, 2);
    });
    await run('Context reserveert maxTokens en weigert een onbruikbaar klein venster', async () => {
      const hit = { id: 1, url: 'https://x', anchorUrl: 'https://x', pageTitle: 'P', heading: '',
        text: 'tekst '.repeat(10000), source: 'a', sourceTitle: 'A', sourceUpdated: null, score: 1,
        from: { keyword: 1, vector: 1 } };
      const small = await buildPrompt('Vraag', [hit], { ...cfg, chat: { ...cfg.chat, maxTokens: 1500 } }, 'page');
      const large = await buildPrompt('Vraag', [hit], { ...cfg, chat: { ...cfg.chat, maxTokens: 4000 } }, 'page');
      assert(large.used[0]!.text.length < small.used[0]!.text.length);
      await assert.rejects(buildPrompt('Vraag', [hit], { ...cfg, chat: { ...cfg.chat, numCtx: 1024 } }, 'page'), ContextBudgetError);
    });
    await run('SSE-route meldt afgebroken en afgekapt antwoord als fout, zonder globale offline-status', async () => {
      assert((await connectModels()).ok);
      for (const mode of ['truncated', 'length', 'complete']) {
        streamMode = mode;
        const response = await app.inject('/api/ask?q=plugins&refs=true&sources=a');
        if (mode === 'complete') assert.match(response.body, /event: done/);
        else { assert.match(response.body, /fout.onvolledig/); assert.doesNotMatch(response.body, /event: done/); }
        assert.equal((await app.inject('/api/status')).json().ollama.ok, true);
      }
    });
    await run('Beide protocolparsers weigeren EOF zonder afsluitbericht', async () => {
      const original = globalThis.fetch;
      try {
        for (const protocol of ['openai', 'ollama']) {
          globalThis.fetch = async () => new Response(protocol === 'openai'
            ? 'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'
            : '{"message":{"content":"partial"}}\n');
          const slot = { promptTokens: null, reden: null };
          const stream = protocol === 'openai'
            ? openaiStream({ host, model: 'chat', temperature: 0, maxTokens: 10, vouwSysteem: false }, [], slot)
            : ollamaStream({ host, model: 'chat', temperature: 0, maxTokens: 10, numCtx: 8192, keepAlive: '10m', denkt: false }, [], slot);
          await assert.rejects(async () => { for await (const _ of stream) { /* consume */ } }, IncompleteAnswerError);
        }
      } finally { globalThis.fetch = original; }
    });
    await run('Herhaalde vragen delen één embedding en irrelevante vectoren worden geweigerd', async () => {
      const before = embeddings;
      await Promise.all([search('identieke vraag plugins', cfg, store), search('identieke vraag plugins', cfg, store)]);
      assert.equal(embeddings - before, 1);
      await search('identieke vraag plugins', cfg, store);
      assert.equal(embeddings - before, 1);
      assert.equal((await search('unrelated astronaut', cfg, store)).length, 0);
      assert((await search('plugins', cfg, store)).length > 0);
    });
    await run('Gedeelde embedding: één annulering laat andere lezers door; laatste annulering stopt werk', async () => {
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
    await run('Wachtrij begrenst werk, geeft vragen voorrang en verwijdert geannuleerd werk', async () => {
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
    await run('Gelijktijdige HTTP-updates en DELETE delen de identiteit-lock', async () => {
      const changes = await Promise.all([
        upload('a', item({ id: 'race', url: 'https://example.test/race', body: 'Eerste versie van de plugininstellingen.' })),
        upload('a', item({ id: 'race', url: 'https://example.test/race', body: 'Tweede versie van de plugininstellingen.' })),
      ]);
      assert.equal(changes.reduce((n, r) => n + r.new, 0), 1);
      assert.equal(changes.reduce((n, r) => n + r.updated, 0), 1);
      const matches = store.getChunks(store.keywordSearch('Tweede', 20, new Set(['a'])).map((h) => h.id));
      assert.equal([...matches.values()].filter((c) => c.url === 'https://example.test/race').length, 1);
      const started = new Promise<void>((resolve) => { embeddingStarted = resolve; });
      const pending = upload('a', item({ id: 'race', url: 'https://example.test/race', body: 'Derde versie van de plugininstellingen.' }));
      await started;
      embeddingStarted = null;
      await Promise.all([pending, app.inject({ method: 'DELETE', url: '/api/upload/a/race', headers })]);
      assert.equal(store.pageState({ source: 'a', externalId: 'race' }), null);
    });
    await run('Zoekevaluator toetst parafrases en onbeantwoordbare vragen via HTTP', async () => {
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
    await run('Een gesloten HTTP-zoekverzoek stopt de lopende model-embedding', async () => {
      slowEmbeddings = true;
      const started = new Promise<void>((resolve) => { embeddingStarted = resolve; });
      const abort = new AbortController();
      const base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
      const response = fetch(`${base}/api/search?q=annuleer-deze-unieke-vraag`, { signal: abort.signal });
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
}
