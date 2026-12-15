/**
 * `src/routes/upload.ts`: the upload protocol as the app speaks it — the
 * streamed answer, what a disconnect and a shutdown do to started items, the
 * position of a validation failure, the 429 estimate and the id rule shared by
 * upload, check and DELETE.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { Store } from '../src/store.js';
import { DatabaseSync } from 'node:sqlite';
import { readItems, inputHash } from '../src/upload.js';
import { normalizeItemId } from '../src/item-id.js';
import { busyEstimator, retryAfterSeconds, sharedRelease, validationOutcome, wantsNdjson } from '../src/routes/upload.js';
import { close, closedPort, listen } from './helpers.mjs';
import net from 'node:net';

test('Upload route — decisions', async (t) => {
  await t.test('only an explicit application/x-ndjson gets the stream', () => {
    assert.equal(wantsNdjson('application/x-ndjson'), true);
    assert.equal(wantsNdjson('application/x-ndjson, application/json'), true);
    assert.equal(wantsNdjson('application/json;q=0.9, Application/X-NDJSON;q=1'), true);
    // An older uploader or a hand-written script keeps its one JSON document.
    for (const accept of [undefined, '', '*/*', 'application/json', 'application/x-ndjsonx']) {
      assert.equal(wantsNdjson(accept), false, String(accept));
    }
  });

  await t.test('a validation failure keeps its index and url, so an API client can find it', () => {
    assert.deepEqual(validationOutcome({ index: 3, url: 'https://x.test/3', reason: 'field "id" is missing' }),
      { index: 3, url: 'https://x.test/3', status: 'failed', reason: 'field "id" is missing' });
    // Without an id or url the index is all there is.
    assert.deepEqual(validationOutcome({ index: 0, reason: 'item is not an object' }),
      { index: 0, status: 'failed', reason: 'item is not an object' });
  });

  await t.test('Retry-After grows with the queue and the observed duration, within bounds', () => {
    assert.equal(retryAfterSeconds(16, 4, null), 1, 'no observation yet: one second');
    // 16 waiting over 4 slots plus the running one: five request durations.
    assert.equal(retryAfterSeconds(16, 4, 2000), 10);
    assert.equal(retryAfterSeconds(0, 4, 2000), 2);
    assert.equal(retryAfterSeconds(16, 4, 10 * 60_000), 120, 'capped: an average is a guess');
    assert.equal(retryAfterSeconds(16, 4, 1), 1, 'never below one second');
    assert.equal(retryAfterSeconds(16, 0, 2000), 34, 'zero slots does not divide by zero');
  });

  await t.test('Retry-After reads the queue as it is now, not its capacity', () => {
    let queued = 16;
    const busy = busyEstimator(() => queued, 4);
    busy.observe(2000);
    assert.equal(busy.retryAfter(), 10);
    queued = 0;
    assert.equal(busy.retryAfter(), 2, 'an empty queue was estimated as a full one');
  });

  await t.test('admitted bytes are released once every holder let go, once', () => {
    let released = 0;
    const admission = sharedRelease(() => { released++; });
    const socket = admission.hold();
    const job = admission.hold();
    socket(); socket();
    assert.equal(released, 0, 'released while the job still held the body');
    job();
    assert.equal(released, 1);
    admission.hold()();
    assert.equal(released, 1, 'a hold after the release charged nothing and must release nothing');
  });

  await t.test('readItems trims an id exactly as normalizeItemId does', () => {
    const { items } = readItems({ id: '  pad \t', url: 'https://x.test/p', body: 'Padded.' });
    assert.equal(items[0]!.id, normalizeItemId('  pad \t'));
    assert.equal(normalizeItemId('  pad \t'), 'pad');
  });
});

test('Upload route — over HTTP', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-routes-upload-'));
  /** Embed calls wait for this while set; each started call is announced. */
  let hold: Promise<void> | null = null;
  let started: (() => void) | null = null;
  const model = http.createServer(async (req, res) => {
    let raw = ''; for await (const c of req) raw += c;
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/models') return void res.end(JSON.stringify({ data: [{ id: 'embed' }] }));
    const input: string[] = JSON.parse(raw || '{}').input ?? [];
    started?.();
    if (hold) await Promise.race([hold, new Promise((r) => res.once('close', r))]);
    if (!res.destroyed) res.end(JSON.stringify({ data: input.map((text, index) => ({ index, embedding: [text.length % 7, 1, 0] })) }));
  });
  const modelHost = `http://127.0.0.1:${await listen(model)}`;
  const cfgFile = join(dir, 'config.json');
  writeFileSync(cfgFile, JSON.stringify({ sources: [{ id: 'a', title: 'A' }], dbPath: join(dir, 'app.db'),
    embed: { host: modelHost, protocol: 'openai', model: 'embed' },
    // One item at a time, so "started" and "not started" are unambiguous.
    server: { uploadItemConcurrency: 1 } }));
  const cfg = await loadConfig(cfgFile);
  // A short lock wait: the busy-timeout case below waits it out once.
  let { app } = await createApp(cfg, 'tok', null, null, null, { busyTimeoutMs: 200 });
  let base = await app.listen({ host: '127.0.0.1', port: 0 });
  const headers = { authorization: 'Bearer tok', 'content-type': 'application/json' };
  const item = (id: string, body = `Content for ${id}, long enough to be kept as a chunk of text.`) =>
    ({ id, url: `https://x.test/${id.trim()}`, title: `Item ${id.trim()}`, format: 'text', body });
  const stored = (id: string) => {
    const store = new Store(cfg.dbPath);
    try { return store.pageState({ source: 'a', externalId: id }) ?? undefined; } finally { store.close(); }
  };
  try {
    await t.test('with accept: application/x-ndjson the answer is a line per item and a summary', async () => {
      const res = await fetch(`${base}/api/upload/a`, { method: 'POST', headers: { ...headers, accept: 'application/x-ndjson' },
        body: JSON.stringify([item('s1'), item('s2'), { url: 'https://x.test/bad', body: 'No id.' }]) });
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type') ?? '', /^application\/x-ndjson/);
      const lines = (await res.text()).trim().split('\n').map((l) => JSON.parse(l));
      const items = lines.filter((l) => l.type === 'item');
      assert.deepEqual(items.map((l) => l.id ?? `#${l.index}`).sort(), ['#2', 's1', 's2']);
      assert.equal(lines.at(-1).type, 'summary');
      assert.equal(lines.at(-1).new, 2); assert.equal(lines.at(-1).failed, 1);
      assert.equal(lines.at(-1).results, undefined, 'the items were already streamed');
    });

    await t.test('a write lock held past the busy timeout fails the item as "the database is locked", not internal', async () => {
      // Through the writer thread: SQLite's result code has to cross the
      // thread boundary, or the uploader prints "Something went wrong internally".
      const other = new DatabaseSync(cfg.dbPath);
      try {
        other.exec('BEGIN IMMEDIATE');
        const res = await fetch(`${base}/api/upload/a`, { method: 'POST', headers, body: JSON.stringify([item('locked')]) });
        const body = await res.json() as { results: { id?: string; status: string; reason?: string }[] };
        assert.equal(body.results[0]!.status, 'failed');
        assert.match(body.results[0]!.reason ?? '', /^the database is locked: another process held its write lock/);
      } finally {
        if (other.isTransaction) other.exec('ROLLBACK');
        other.close();
      }
      // The same writer carries on once the lock is gone.
      const again = await fetch(`${base}/api/upload/a`, { method: 'POST', headers, body: JSON.stringify([item('locked')]) });
      assert.equal(((await again.json()) as { results: { status: string }[] }).results[0]!.status, 'new');
    });

    await t.test('without that header the answer stays one JSON document, failures with their index', async () => {
      const res = await fetch(`${base}/api/upload/a`, { method: 'POST', headers,
        body: JSON.stringify([item('j1'), { id: 'j2', url: 'https://x.test/j2', body: '' }]) });
      assert.match(res.headers.get('content-type') ?? '', /^application\/json/);
      const body = await res.json() as { results: { id?: string; index?: number; url?: string; status: string }[] };
      const failed = body.results.find((r) => r.status === 'failed')!;
      assert.equal(failed.index, 1); assert.equal(failed.id, 'j2'); assert.equal(failed.url, 'https://x.test/j2');
    });

    await t.test('a padded id can be checked and deleted by the id it was uploaded with', async () => {
      const padded = item(' pad ');
      await fetch(`${base}/api/upload/a`, { method: 'POST', headers, body: JSON.stringify(padded) });
      assert(stored('pad'), 'stored under the trimmed id');
      const check = await fetch(`${base}/api/upload/a/check`, { method: 'POST', headers, body: JSON.stringify([{ id: ' pad ',
        url: padded.url, hash: inputHash(readItems(padded).items[0]!), lastUpdated: null }]) });
      const [result] = (await check.json() as { results: { id: string; needed: boolean; exists: boolean }[] }).results;
      // Answered by the id as sent, so the client can match it; found by the trimmed one.
      assert.deepEqual(result, { id: ' pad ', exists: true, needed: false });
      const del = await fetch(`${base}/api/upload/a/${encodeURIComponent(' pad ')}`, { method: 'DELETE', headers: { authorization: 'Bearer tok' } });
      assert.equal((await del.json() as { status: string }).status, 'deleted');
      assert.equal(stored('pad'), undefined);
    });

    await t.test('a client that hangs up: the started item is committed, the next one never starts', async () => {
      let release!: () => void;
      hold = new Promise((r) => { release = r; });
      const embedding = new Promise<void>((r) => { started = r; });
      const client = new AbortController();
      const request = fetch(`${base}/api/upload/a`, { method: 'POST', headers: { ...headers, accept: 'application/x-ndjson' },
        body: JSON.stringify([item('d1'), item('d2')]), signal: client.signal }).then((r) => r.text()).catch(() => null);
      await embedding;
      client.abort();
      await request;
      await delay(100);
      release(); hold = null; started = null;
      for (let i = 0; i < 100 && !stored('d1'); i++) await delay(20);
      assert(stored('d1'), 'the item whose embedding was under way was thrown away');
      await delay(200);
      assert.equal(stored('d2'), undefined, 'an item that had not started was started after the client left');
    });

    await t.test('shutdown still aborts a started item, and waits for it before the store closes', async () => {
      hold = new Promise(() => {});
      const embedding = new Promise<void>((r) => { started = r; });
      const request = fetch(`${base}/api/upload/a`, { method: 'POST', headers: { ...headers, accept: 'application/x-ndjson' },
        body: JSON.stringify([item('x1')]) }).then((r) => r.text()).catch(() => null);
      await embedding;
      // The claim is "close aborts the started item instead of sitting out the
      // drain budget", not "close is fast": closing also checkpoints the store,
      // an fsync that took 7.5 s on a loaded SD card and failed a 5 s bound.
      // The drain timing out is what says so, so that is what is checked; the
      // 60 s bound only catches a hang.
      const warnings: string[] = [];
      const warn = console.warn;
      console.warn = (...args: unknown[]) => { warnings.push(args.join(' ')); };
      const closing = Date.now();
      try {
        await app.close();
      } finally {
        console.warn = warn;
      }
      assert(!warnings.some((w) => w.includes('still writing')), `close sat out the drain budget: ${warnings.join(' | ')}`);
      assert(Date.now() - closing < 60_000, `close took ${Date.now() - closing} ms`);
      await request;
      hold = null; started = null;
      assert.equal(stored('x1'), undefined);
      ({ app } = await createApp(cfg, 'tok'));
      base = await app.listen({ host: '127.0.0.1', port: 0 });
    });

    await t.test('a full queue is still a 429 on the streamed route, before any 200', async () => {
      // One slot, no waiting room: a second request has nowhere to go.
      await app.close();
      const tight = { ...cfg, server: { ...cfg.server, uploadConcurrency: 1, maxQueuedRequests: 0 } };
      ({ app } = await createApp(tight, 'tok'));
      base = await app.listen({ host: '127.0.0.1', port: 0 });
      let release!: () => void;
      hold = new Promise((r) => { release = r; });
      const embedding = new Promise<void>((r) => { started = r; });
      const first = fetch(`${base}/api/upload/a`, { method: 'POST', headers: { ...headers, accept: 'application/x-ndjson' },
        body: JSON.stringify(item('q1')) }).then((r) => r.text());
      await embedding;
      const second = await fetch(`${base}/api/upload/a`, { method: 'POST', headers: { ...headers, accept: 'application/x-ndjson' },
        body: JSON.stringify(item('q2')) });
      assert.equal(second.status, 429);
      assert.match(second.headers.get('retry-after') ?? '', /^[1-9]\d*$/);
      const body = await second.json() as { message: string; code: string };
      assert.equal(body.code, 'error.busy');
      // Refused before the body is read: a broken body is a 429, not a 400.
      for (const url of ['/api/upload/a', '/api/upload/a/check']) {
        const res = await fetch(`${base}${url}`, { method: 'POST', headers, body: '{not json' });
        assert.equal(res.status, 429, `${url}: ${await res.text()}`);
        assert.match(res.headers.get('retry-after') ?? '', /^[1-9]\d*$/);
      }
      release(); hold = null; started = null;
      assert.match(await first, /"type":"summary"/);
    });

    await t.test('an unknown source is a 404 before the body is parsed', async () => {
      const res = await fetch(`${base}/api/upload/nope`, { method: 'POST', headers, body: '{not json' });
      assert.equal(res.status, 404, await res.clone().text());
      assert.deepEqual((await res.json() as { sources: string[] }).sources, ['a']);
      const none = await fetch(`${base}/api/upload/nope`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      assert.equal(none.status, 401, 'the token is still checked first');
    });

    await t.test('/check: a model server that cannot be resolved is a 502, an explicit model name needs none', async () => {
      await app.close();
      const dead = `http://127.0.0.1:${await closedPort()}`;
      ({ app } = await createApp({ ...cfg, embed: { ...cfg.embed!, host: dead, model: '' } }, 'tok'));
      const check = (body: unknown) => app.inject({ method: 'POST', url: '/api/upload/a/check', headers, payload: JSON.stringify(body) });
      const fingerprint = [{ id: 'c1', url: 'https://x.test/c1', hash: 'a'.repeat(64), lastUpdated: null }];
      const res = await check(fingerprint);
      assert.equal(res.statusCode, 502, res.body);
      assert.notEqual(res.json().message, undefined);
      await app.close();
      ({ app } = await createApp({ ...cfg, embed: { ...cfg.embed!, host: dead, model: 'embed' } }, 'tok'));
      const named = await check(fingerprint);
      assert.equal(named.statusCode, 200, named.body);
      assert.equal(named.json().results[0].needed, true);
      await app.close();
      ({ app } = await createApp(cfg, 'tok'));
    });

    await t.test('a client that hangs up keeps its bytes charged until its started items settle', async () => {
      await app.close();
      // Two full bodies fill the admission counter (maxUploadBytes x (uploadConcurrency + 1)).
      const max = 4096;
      ({ app } = await createApp({ ...cfg, server: { ...cfg.server, maxUploadBytes: max, uploadConcurrency: 1 } }, 'tok'));
      base = await app.listen({ host: '127.0.0.1', port: 0 });
      const port = Number(new URL(base).port);
      let release!: () => void;
      hold = new Promise((r) => { release = r; });
      const embedding = new Promise<void>((r) => { started = r; });
      const one = JSON.stringify({ ...item('h1'), pad: '' });
      const body = one.replace('"pad":""', `"pad":"${'x'.repeat(max - one.length)}"`);
      assert.equal(Buffer.byteLength(body), max);
      const raw = (bytes: number, payload = '') => new Promise<net.Socket>((resolve, reject) => {
        const socket = net.connect(port, '127.0.0.1', () => {
          socket.write(`POST /api/upload/a HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer tok\r\n` +
            `Content-Type: application/json\r\nContent-Length: ${bytes}\r\n\r\n${payload}`);
          resolve(socket);
        });
        socket.on('error', reject);
      });
      const uploading = await raw(max, body);
      const stalled = await raw(max);
      try {
        await embedding;
        uploading.destroy();
        await delay(100);
        const busy = await fetch(`${base}/api/upload/a`, { method: 'POST', headers, body: '[]' });
        await busy.arrayBuffer();
        assert.equal(busy.status, 429, 'the departed client\'s bytes were freed while its item still ran');
      } finally {
        stalled.destroy();
        release(); hold = null; started = null;
      }
      for (let i = 0; i < 100 && !stored('h1'); i++) await delay(20);
      assert(stored('h1'));
      const after = await fetch(`${base}/api/upload/a`, { method: 'POST', headers, body: '[]' });
      await after.arrayBuffer();
      assert.equal(after.status, 200, 'the bytes were never released');
    });
  } finally {
    hold = null;
    await app.close();
    await close(model);
    rmSync(dir, { recursive: true, force: true });
  }
});
