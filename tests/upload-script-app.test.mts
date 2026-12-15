import '../scripts/isolate-fixture-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { inputHash, readItems } from '../src/upload.js';
import { embedDocuments } from '../src/embed-batcher.js';
import { close, fastBackoffPreload, listen as listenPort } from './helpers.mjs';

const child = promisify(execFile);
test('The upload benchmark ignores database and model settings from the invoking shell', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-benchmark-isolation-'));
  try {
    const sentinel = join(dir, 'operator.db');
    writeFileSync(sentinel, 'not a benchmark database');
    const { stdout } = await child(process.execPath, ['--import', 'tsx',
      new URL('../scripts/benchmark-upload.mts', import.meta.url).pathname, '20'], {
      env: { ...process.env, SITEMIND_DB_PATH: sentinel, SITEMIND_EMBED_HOST: 'http://127.0.0.1:9' },
      timeout: 60_000,
    });
    assert.match(stdout, /"mode":"bulk-repeat"/);
    assert.equal(readFileSync(sentinel, 'utf8'), 'not a benchmark database');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

const script = new URL('../scripts/upload.js', import.meta.url).pathname;
const listen = async (server: http.Server) => `http://127.0.0.1:${await listenPort(server)}`;
const rawVector = (text: string) => [1 + [...text].reduce((sum, char) => sum + char.charCodeAt(0), 0) % 29, 1, 2, 3];

test('Upload script against the real app', async (t) => {
  console.log('\nBulk upload from script to storage');
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-bulk-'));
  // SIGKILL: the script traps SIGTERM for its interrupt summary, so a SIGTERM
  // timeout only ends it if its own shutdown finishes.
  const invoke = (base: string, path: string, args: string[] = [], nodeArgs: string[] = []) => child(process.execPath,
    [...nodeArgs, script, '--source', 'a', path, '--url', base, '--token', 'test', '--yes', '--quiet', ...args],
    { cwd: dir, timeout: 60_000, killSignal: 'SIGKILL' });
  let embedCalls: string[][] = [];
  let slow = false;
  let onStart: (() => void) | null = null;
  /** Answers the embed request a `slow` model is holding. */
  let releaseSlow: () => void = () => {};
  let cancelled = 0;
  const model = http.createServer(async (req, res) => {
    let raw = ''; for await (const c of req) raw += c;
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'embed' }] }));
    if (req.url !== '/v1/embeddings') { res.statusCode = 404; return res.end('{}'); }
    const input: string[] = JSON.parse(raw).input;
    embedCalls.push(input);
    if (input.some((s) => s.includes('POISON'))) { res.statusCode = 400; return res.end('{"error":{"message":"Invalid input"}}'); }
    if (slow) {
      await new Promise<void>((resolve) => {
        releaseSlow = resolve;
        res.once('close', () => { if (!res.writableFinished) cancelled++; resolve(); });
        onStart?.();
      });
    } else await delay(10);
    if (!res.destroyed) res.end(JSON.stringify({ data: input.map((text, index) => ({ index, embedding: rawVector(text) })).reverse() }));
  });
  const modelHost = await listen(model);
  const cfgFile = join(dir, 'config.json');
  writeFileSync(cfgFile, JSON.stringify({ sources: [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }],
    dbPath: join(dir, 'app.db'), embed: { host: modelHost, protocol: 'openai', model: 'embed' },
    server: { embedBatchBytes: 2048 } }));
  const cfg = await loadConfig(cfgFile);
  const { app, store } = await createApp(cfg, 'test');
  let uploads = 0, checks = 0;
  // Items per request, next to the request counts. How *many* requests a run
  // makes depends on timing: the uploader sends a partial batch after 25 ms
  // without a new file, so on a loaded machine 80 files arrive in more, smaller
  // batches. `checks < 10` failed that way in two full runs. What batching
  // promises does not depend on the clock: every item exactly once, and at
  // least one request carrying more than one.
  let uploadedItems: number[] = [], checkedItems: number[] = [];
  app.addHook('preHandler', async (req) => {
    if (req.method !== 'POST') return;
    const size = Array.isArray(req.body) ? req.body.length : 1;
    if (req.url.endsWith('/check')) { checks++; checkedItems.push(size); } else { uploads++; uploadedItems.push(size); }
  });
  const batched = (sizes: number[], total: number) => {
    assert.equal(sizes.reduce((sum, n) => sum + n, 0), total, `items per request: ${sizes.join(', ')}`);
    assert(Math.max(...sizes) > 1, `no request carried more than one item: ${sizes.join(', ')}`);
  };
  const base = await app.listen({ host: '127.0.0.1', port: 0 });
  const headers = { authorization: 'Bearer test' };
  const upload = async (body: object, force = false, source = 'a') =>
    (await app.inject({ method: 'POST', url: `/api/upload/${source}${force ? '?force=1' : ''}`, headers, payload: body })).json();
  const folder = join(dir, 'items'); mkdirSync(folder);
  const items = Array.from({ length: 80 }, (_, i) => ({ id: String(i), url: `https://example.test/${i}`, title: `Page ${i}`,
    format: 'text', body: `Unique content for document ${i}, describing plugin configuration and workspace permissions in detail.` }));
  items.forEach((item, i) => writeFileSync(join(folder, `${i}.json`), JSON.stringify(item)));
  try {
    await t.test('The real script batches files; vectors stay with the right items', async () => {
      const result = await invoke(base, folder);
      assert.match(result.stdout, /80 new/); assert.match(result.stdout, /items\/s/);
      batched(uploadedItems, 80);
      assert(embedCalls.length < 40, `${embedCalls.length} model requests`);
      assert(embedCalls.some((batch) => batch.length > 1));
      assert(embedCalls.every((batch) => batch.length <= 32 && batch.reduce((sum, text) => sum + Buffer.byteLength(text), 0) <= 2048));
      for (const item of items) {
        const stored = store.reusableEmbeddings({ source: 'a', externalId: item.id }, 'embed');
        assert.equal(stored.size, 1);
        for (const [text, vector] of stored) {
          const expected = rawVector(text); const length = Math.hypot(...expected);
          expected.forEach((v, i) => assert(Math.abs(vector[i]! - v / length) < 1e-6));
        }
      }
    });
    await t.test('A repeat run sends only fingerprints; force bypasses the checks and vector reuse', async () => {
      uploads = 0; checks = 0; embedCalls = []; checkedItems = [];
      const result = await invoke(base, folder);
      assert.match(result.stdout, /80 skipped/);
      assert.equal(uploads, 0); batched(checkedItems, 80); assert.equal(embedCalls.length, 0);
      checks = 0;
      const forced = await invoke(base, join(folder, '0.json'), ['--force']);
      assert.match(forced.stdout, /1 updated/); assert.equal(checks, 0); assert.equal(embedCalls.length, 1);
    });
    await t.test('The fingerprint check is authorized, source-bound and checks URL, date and model', async () => {
      const normalized = readItems(items[0]).items[0]!;
      const fingerprint = { id: '0', url: normalized.url, hash: inputHash(normalized), lastUpdated: null };
      const request = async (source: string, body: object, auth = true) => app.inject({ method: 'POST',
        url: `/api/upload/${source}/check`, headers: auth ? headers : {}, payload: [body] });
      assert.equal((await request('a', fingerprint, false)).statusCode, 401);
      assert.equal((await request('a', fingerprint)).json().results[0].needed, false);
      // The upload stores the url trimmed; a padded url is the same item, not a change.
      assert.equal((await request('a', { ...fingerprint, url: ` ${normalized.url} ` })).json().results[0].needed, false);
      assert.equal((await request('b', fingerprint)).json().results[0].needed, true);
      assert.equal((await request('a', { ...fingerprint, url: 'https://example.test/moved' })).json().results[0].needed, true);
      assert.equal((await request('a', { ...fingerprint, lastUpdated: Date.now() })).json().results[0].needed, true);
      cfg.embed!.model = 'other';
      try { assert.equal((await request('a', fingerprint)).json().results[0].needed, true); }
      finally { cfg.embed!.model = 'embed'; }
    });
    await t.test('Fingerprints also work with guessed formats, Unicode and date changes', async () => {
      const mixed = [
        { id: 'unicode', url: 'https://example.test/unicode', title: 'Référence 😀', body: '## Information\n\nThis manual contains enough information about café settings and plug-ins.' },
        { id: 'guessed-html', url: 'https://example.test/html', body: '<h1>HTML manual</h1><p>Configure plugin permissions and workspace settings using this detailed manual.</p>' },
        { id: 'guessed-text', url: 'https://example.test/text', body: 'This document contains plain text instructions for configuring plugins in your workspace.' },
      ];
      const file = join(dir, 'mixed.json'); writeFileSync(file, JSON.stringify(mixed));
      assert.match((await invoke(base, file)).stdout, /3 new/);
      uploads = 0; embedCalls = [];
      assert.match((await invoke(base, file)).stdout, /3 skipped/);
      assert.equal(uploads, 0); assert.equal(embedCalls.length, 0);
      writeFileSync(file, JSON.stringify(mixed.map((item) => ({ ...item, lastUpdated: '2026-09-11T10:00:00Z' }))));
      assert.match((await invoke(base, file)).stdout, /3 updated/);
      assert.equal(embedCalls.length, 0);
      assert.equal(store.pageState({ source: 'a', externalId: 'unicode' })?.sourceUpdated, Date.parse('2026-09-11T10:00:00Z'));
    });
    await t.test('A rerun asks about each item once, while counting, and sends only what changed', async () => {
      // One changed file among 80, and one changed item in the middle of an
      // array: the survey's verdicts must land on exactly those, by position,
      // and the upload pass must not check them a second time.
      writeFileSync(join(folder, '7.json'), JSON.stringify({ ...items[7], body: `${items[7]!.body} Revised.` }));
      const list = join(dir, 'list.json');
      const listItems = Array.from({ length: 5 }, (_, i) => ({ id: `list-${i}`, url: `https://example.test/list/${i}`,
        format: 'text', body: `List entry ${i} explains the plugin settings of the workspace in some detail.` }));
      writeFileSync(list, JSON.stringify(listItems));
      assert.match((await invoke(base, list)).stdout, /5 new/);
      uploads = 0; checks = 0; checkedItems = []; uploadedItems = [];
      const rerun = await invoke(base, folder);
      assert.match(rerun.stdout, /0 new, 1 updated, 79 skipped, 0 failed/);
      assert.deepEqual(uploadedItems, [1]); assert.equal(checkedItems.reduce((sum, n) => sum + n, 0), 80);
      writeFileSync(list, JSON.stringify(listItems.map((item, i) => (i === 3 ? { ...item, body: `${item.body} Changed.` } : item))));
      uploads = 0; checks = 0; checkedItems = []; uploadedItems = []; embedCalls = [];
      const partial = await invoke(base, list);
      assert.match(partial.stdout, /0 new, 1 updated, 4 skipped, 0 failed/);
      assert.deepEqual(uploadedItems, [1]); assert.deepEqual(checkedItems, [5]);
      // The item sent is the one that changed, not its neighbour by position.
      const embedded = embedCalls.flat().join('\n');
      assert.match(embedded, /List entry 3 .*Changed\./s); assert.doesNotMatch(embedded, /List entry [0124]/);
    });
    await t.test('A small text change reuses the unchanged chunk, a title change does not', async () => {
      const page = { id: 'sections', url: 'https://example.test/sections', title: 'Manual', format: 'markdown',
        body: '## Installation\n\nInstall the plugin using the workspace settings. Follow the installation instructions carefully.\n\n' +
          '## Permissions\n\nAdministrators can change project permissions using the access control panel for their workspace.' };
      assert.equal((await upload(page)).new, 1);
      const edited = { ...page, body: page.body.replace('Install the plugin', 'Download and install the plugin') };
      const result = (await upload(edited)).results[0];
      assert.equal(result.embeddedChunks, 1); assert.equal(result.reusedChunks, 1);
      const renamed = (await upload({ ...edited, title: 'New manual' })).results[0];
      assert.equal(renamed.embeddedChunks, 2); assert.equal(renamed.reusedChunks, 0);
    });
    await t.test('An invalid embedding input lets the other items succeed and keeps the old version', async () => {
      const original = { id: 'bad', url: 'https://example.test/bad', title: 'Original', format: 'text', body: 'This original document remains available after a rejected update.' };
      await upload(original);
      const result = await upload([{ ...original, body: 'POISON invalid model input which must not replace the stored original.' },
        { ...original, id: 'good', url: 'https://example.test/good', body: 'A valid independent document must still be stored successfully.' }]);
      assert.equal(result.failed, 1); assert.equal(result.new, 1);
      assert.equal(store.pageState({ source: 'a', externalId: 'bad' })?.title, 'Original');
      assert([...store.reusableEmbeddings({ source: 'a', externalId: 'bad' }, 'embed').keys()].some((s) => s.includes('original document')));
    });
    await t.test('Cancelling a shared document batch only stops once every consumer is gone', async () => {
      slow = true;
      const started = new Promise<void>((resolve) => { onStart = resolve; });
      const a = new AbortController(), b = new AbortController();
      const first = embedDocuments(cfg, ['cancel first'], a.signal);
      const firstRejected = assert.rejects(first, { name: 'AbortError' });
      const second = embedDocuments(cfg, ['keep second'], b.signal);
      try {
        await started; a.abort(); await firstRejected;
        releaseSlow();
        assert.equal((await second).length, 1); assert.equal(cancelled, 0);
        const again = new Promise<void>((resolve) => { onStart = resolve; });
        const c = new AbortController();
        const last = embedDocuments(cfg, ['cancel last'], c.signal);
        const lastRejected = assert.rejects(last, { name: 'AbortError' });
        await again; c.abort(); await lastRejected;
        for (let i = 0; i < 100 && !cancelled; i++) await delay(10);
        assert.equal(cancelled, 1);
      } finally { a.abort(); b.abort(); releaseSlow(); slow = false; onStart = null; }
    });
    await t.test('The script bounds parallel work, splits on 413 and respects 429 with Retry-After', async () => {
      let active = 0, maximum = 0, overloaded = false, splits = 0, held = false;
      const accepted: string[] = [];
      // The first accepted request is held until another request arrives, so
      // two batches really are in flight at once — a gate, not a fixed delay
      // that a loaded machine can outrun or fall behind.
      let releaseHeld = () => {};
      const secondArrived = new Promise<void>((resolve) => { releaseHeld = resolve; });
      const stub = http.createServer(async (req, res) => {
        res.setHeader('content-type', 'application/json');
        if (req.method === 'GET') return res.end(JSON.stringify({ sources: [{ id: 'a', title: 'A', pages: 0 }] }));
        active++; maximum = Math.max(maximum, active);
        if (held) releaseHeld();
        try {
          let raw = ''; for await (const part of req) raw += part;
          if (!overloaded) { overloaded = true; res.statusCode = 429; res.setHeader('retry-after', '0'); return res.end('{}'); }
          const parsed = JSON.parse(raw); const batch = Array.isArray(parsed) ? parsed : [parsed];
          if (batch.length > 3) { splits++; res.statusCode = 413; return res.end('{}'); }
          // Bounded, so a script that never sends a second request fails the
          // concurrency assert below instead of hanging.
          if (!held) { held = true; await Promise.race([secondArrived, delay(10_000, undefined, { ref: false })]); }
          accepted.push(...batch.map((i: { id: string }) => i.id));
          res.end(JSON.stringify({ results: batch.map((i: { id: string }) => ({ id: i.id,
            status: i.id === '3' ? 'failed' : 'new', reason: i.id === '3' ? 'rejected item 3' : undefined })).reverse() }));
        } catch { res.destroy(); } finally { active--; }
      });
      const host = await listen(stub);
      const file = join(dir, 'retry.json'); writeFileSync(file, JSON.stringify(items.slice(0, 20)));
      try {
        let result = '';
        await assert.rejects(invoke(host, file, ['--batch-size', '8', '--concurrency', '2'],
          ['--import', fastBackoffPreload(dir)]), (err: unknown) => {
          result = (err as { stdout: string }).stdout;
          return (err as { code: number }).code === 1;
        });
        assert.match(result, /19 new/); assert.match(result, /1 failed/); assert.match(result, /1 retries/);
        assert.match(result, /retry.json#3 \(https:\/\/example.test\/3\): rejected item 3/);
        assert.equal(accepted.length, 20); assert.equal(new Set(accepted).size, 20);
        assert(splits > 0); assert(maximum > 1 && maximum <= 2);
      } finally { await close(stub); }
    });
    await t.test('The byte limit bounds UTF-8 batches even when the item limit is higher', async () => {
      const sizes: number[] = [];
      const lengths: number[] = [];
      const stub = http.createServer(async (req, res) => {
        res.setHeader('content-type', 'application/json');
        if (req.method === 'GET') return res.end(JSON.stringify({ sources: [{ id: 'a', title: 'A', pages: 0 }] }));
        let raw = ''; for await (const part of req) raw += part;
        const parsed = JSON.parse(raw), batch = Array.isArray(parsed) ? parsed : [parsed];
        sizes.push(Buffer.byteLength(raw)); lengths.push(batch.length);
        res.end(JSON.stringify({ results: batch.map((i: { id: string }) => ({ id: i.id, status: 'new' })) }));
      });
      const host = await listen(stub);
      const file = join(dir, 'bytes.json');
      writeFileSync(file, JSON.stringify(items.slice(0, 20).map((item) => ({ ...item, body: 'é😀'.repeat(50) }))));
      try {
        assert.match((await invoke(host, file, ['--batch-size', '100', '--batch-bytes', '1000'])).stdout, /20 new/);
        assert(sizes.length > 1); assert(sizes.every((n) => n <= 1000));
        assert.equal(lengths.reduce((sum, n) => sum + n, 0), 20);
      } finally { await close(stub); }
    });
  } finally { await app.close(); await close(model); rmSync(dir, { recursive: true, force: true }); }
});
