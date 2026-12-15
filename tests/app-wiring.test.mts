/**
 * The Fastify wiring around the decisions in `src/request.ts`: which hook runs
 * before the body, which route takes how large a body, and whether the second
 * instance gets the same protection as the first.
 *
 * Every case here is a hole that was open: the pure functions were right, but
 * the wiring applied them in the wrong hook, on the wrong instance, or not at
 * all.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/app.js';
import { listen, close, fakeModel } from './helpers.mjs';

test('App wiring — guards, body limits, machine instance', async (t) => {
  console.log('\nApp wiring: hooks, body limits and the machine instance');
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-wiring-'));
  const model = fakeModel();
  const host = `http://127.0.0.1:${await listen(model)}`;
  const base = {
    sources: [{ id: 'handbook', title: 'Handbook' }],
    chat: { host, protocol: 'openai', model: 'chat', warmup: false },
    embed: { host, protocol: 'openai', model: 'embed' },
  };
  const configFile = join(dir, 'config.json');
  writeFileSync(configFile, JSON.stringify({ ...base, dbPath: join(dir, 'app.db'),
    // Small, so the admission counter can be filled with two sockets.
    server: { maxUploadBytes: 3 * 1024 * 1024, uploadConcurrency: 1 } }));
  const cfg = await loadConfig(configFile);
  const { app } = await createApp(cfg, 'write-token', 'read-token');
  const broken = { 'content-type': 'application/json' };
  let listeningOn: number | null = null;
  const port = async () => (listeningOn ??= await listenFastify(app));

  try {
    await t.test('failed session database setup closes the index and its workers', () => {
      const path = join(dir, 'failed-start.db');
      mkdirSync(`${path}.sessions`);
      const code = `
        import { createApp } from ${JSON.stringify(new URL('../src/app.ts', import.meta.url).href)};
        import assert from 'node:assert/strict';
        await assert.rejects(createApp(${JSON.stringify({ ...cfg, dbPath: path })}, 'write', null, null,
          { issuerUrl: 'https://login.example', redirectUri: 'https://example.test/auth/callback' }), /database/i);
        import { existsSync } from 'node:fs';
        assert.equal(existsSync(${JSON.stringify(path + '-wal')}), false, 'index WAL remained open');
      `;
      execFileSync(process.execPath, ['--import', 'tsx', '-e', code], { timeout: 15_000 });
    });
    await t.test('POST /mcp without a token and with a broken body is 401, not 400', async () => {
      // The MCP guard sat in preHandler, after the body parser: an anonymous
      // client got its body buffered and parsed, and a broken one answered 400.
      for (const url of ['/mcp', '/mcp?x=1']) {
        const res = await app.inject({ method: 'POST', url, headers: broken, payload: '{not json' });
        assert.equal(res.statusCode, 401, `${url}: ${res.body}`);
      }
      const wrong = await app.inject({ method: 'POST', url: '/mcp',
        headers: { ...broken, authorization: 'Bearer write-token' }, payload: '{not json' });
      assert.equal(wrong.statusCode, 401, 'the write token opened /mcp');
      const right = await app.inject({ method: 'POST', url: '/mcp',
        headers: { ...broken, authorization: 'Bearer read-token' }, payload: '{not json' });
      assert.equal(right.statusCode, 400, 'with the token the parser does get to see the body');
    });

    await t.test('Every upload route stays behind its token with a query string or a trailing slash', async () => {
      // The /mcp guard once compared `req.url` and walked past the token on
      // `?x=1`; only /mcp had a test for that. Each upload route writes into
      // the index, so each one is asked here, with and without decoration.
      const routes: ['GET' | 'POST' | 'DELETE', string][] = [
        ['GET', '/api/upload'], ['POST', '/api/upload'], ['POST', '/api/upload/handbook'],
        ['POST', '/api/upload/handbook/check'], ['DELETE', '/api/upload/handbook/some-id'],
        ['DELETE', '/api/upload/handbook'],
      ];
      for (const [method, path] of routes) {
        for (const url of [path, `${path}?x=1`, `${path}?`, `${path}/`, `${path}/?x=1`]) {
          for (const authorization of [undefined, 'Bearer read-token', 'Bearer wrong']) {
            const headers: Record<string, string> = method === 'POST' ? { ...broken } : {};
            if (authorization) headers.authorization = authorization;
            const res = await app.inject({ method, url, headers, payload: method === 'POST' ? '{}' : undefined });
            assert.ok(res.statusCode === 401 || res.statusCode === 404,
              `${method} ${url} with ${authorization ?? 'no token'}: ${res.statusCode} ${res.body}`);
          }
        }
      }
    });

    await t.test('POST /api/ollama/reconnect without a token and with a broken body is 401, not 400', async () => {
      const res = await app.inject({ method: 'POST', url: '/api/ollama/reconnect', headers: broken, payload: '{not json' });
      assert.equal(res.statusCode, 401, res.body);
      const read = await app.inject({ method: 'POST', url: '/api/ollama/reconnect',
        headers: { ...broken, authorization: 'Bearer read-token' }, payload: '{}' });
      assert.equal(read.statusCode, 401, 'the read token may not reconnect');
    });

    await t.test('A 2 MB body to a route that takes none is 413; the upload routes still take it', async () => {
      // The instance-wide bodyLimit of maxUploadBytes applied to every route,
      // 404s on the public port included.
      const big = JSON.stringify({ padding: 'x'.repeat(2 * 1024 * 1024) });
      for (const url of ['/api/nothing-here', '/api/ollama/reconnect']) {
        const res = await app.inject({ method: 'POST', url,
          headers: { ...broken, authorization: 'Bearer write-token' }, payload: big });
        assert.equal(res.statusCode, 413, `${url}: ${res.statusCode}`);
      }
      // Without a url the item fails validation: the route took the body, and
      // nothing spends a second extracting and indexing 2 MB of text.
      const upload = await app.inject({ method: 'POST', url: '/api/upload/handbook',
        headers: { ...broken, authorization: 'Bearer write-token' },
        payload: JSON.stringify({ id: 'big', body: 'x'.repeat(2 * 1024 * 1024) }) });
      assert.notEqual(upload.statusCode, 413, 'the upload route lost its larger limit');
      const check = await app.inject({ method: 'POST', url: '/api/upload/handbook/check',
        headers: { ...broken, authorization: 'Bearer write-token' }, payload: big });
      assert.equal(check.statusCode, 400, 'the check route should parse a large body, then reject its shape');
      // Over real HTTP: the MCP transport writes on the raw socket, which an
      // injected request does not fully provide.
      const mcp = await fetch(`http://127.0.0.1:${await port()}/mcp`, { method: 'POST',
        headers: { ...broken, accept: 'application/json, text/event-stream', authorization: 'Bearer read-token' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {}, padding: 'x'.repeat(2 * 1024 * 1024) }) });
      await mcp.arrayBuffer();
      assert.notEqual(mcp.status, 413, '/mcp lost its larger limit');
    });

    await t.test('/mcp is charged to the admission byte counter', async () => {
      // /mcp takes bodies of maxUploadBytes too, and walked past the counter.
      // Two stalled /mcp requests fill it (maxUploadBytes x (uploadConcurrency + 1));
      // an upload after that must get the 429.
      const listening = await port();
      let res: Awaited<ReturnType<typeof app.inject>> | undefined;
      // The two stalls fill the counter to the byte, so a probe that lands
      // between them takes 2 bytes of room and the *second stall* gets the
      // 429; after that the counter holds one stall and every probe is a 200,
      // however long the test polls. Seen under load (logged on the counter):
      // the counter was right, the test raced itself. A stall that gets any
      // answer is that case, and the setup is done again.
      for (let attempt = 1; attempt <= 5; attempt++) {
        const stalled = await Promise.all([0, 1].map(() => stall(listening, '/mcp', 'read-token', cfg.server.maxUploadBytes)));
        let turnedAway = false;
        for (const socket of stalled) socket.once('data', () => { turnedAway = true; });
        try {
          // The hook runs as soon as the headers are in; give the server a
          // moment to see them. "Eventually 429", so the deadline is generous
          // and a passing run returns at the first 429: ~1 s (50 x 20 ms) was
          // not enough on a Pi under a load of 14. It stays well below the
          // 60 s `requestTimeout`, which drops the stalled sockets and would
          // empty the counter again.
          const deadline = Date.now() + 30_000;
          while (Date.now() < deadline && !turnedAway) {
            res = await app.inject({ method: 'POST', url: '/api/upload/handbook',
              headers: { ...broken, authorization: 'Bearer write-token' }, payload: '[]' });
            if (res.statusCode === 429) break;
            await new Promise((r) => setTimeout(r, 20));
          }
        } finally {
          for (const socket of stalled) socket.destroy();
        }
        if (res?.statusCode === 429 || !turnedAway) break;
        // Let the destroyed stalls' `close` empty the counter before the next try.
        await new Promise((r) => setTimeout(r, 200));
      }
      assert.equal(res!.statusCode, 429, res!.body);
      // An estimate from the uploads seen so far (see `retryAfterSeconds`),
      // not a fixed second; what matters here is that there is one.
      assert.match(String(res!.headers['retry-after']), /^[1-9]\d*$/);
    });

    await t.test('A wrong-typed top-level field and a crossed pair of fields do not load', async () => {
      const bad = join(dir, 'bad.json');
      for (const [extra, message] of [
        [{ dbPath: 42 }, /"dbPath" in .* must be text/],
        [{ title: ['x'] }, /"title" in .* must be text/],
        [{ answerLanguage: false }, /"answerLanguage" in .* must be text/],
        [{ chunk: { overlapChars: 2000 } }, /overlapChars \(2000\) .* must be smaller than chunk\.targetChars/],
        [{ search: { topK: 100 } }, /search\.topK \(100\) .* must not exceed search\.candidates \(60\)/],
        [{ search: { toString: 1 } }, /Unknown key "search\.toString"/],
      ] as const) {
        writeFileSync(bad, JSON.stringify({ ...base, ...extra }));
        await assert.rejects(loadConfig(bad), message as RegExp, JSON.stringify(extra));
      }
    });
  } finally {
    await app.close();
  }

  await t.test('The machine instance gets the same timeouts, body limit and security headers', async () => {
    const split = await createApp({ ...cfg, dbPath: join(dir, 'split.db') }, 'write-token', 'read-token', 0);
    try {
      assert(split.machine, 'no machine instance');
      for (const [name, instance] of [['app', split.app], ['machine', split.machine]] as const) {
        // It had requestTimeout 0: the stalled-body lockout the main port was
        // fixed for, on the port that takes uploads.
        assert.equal(instance.server.requestTimeout, 60_000, `${name} requestTimeout`);
        // No socket inactivity timeout: it cut off every upload that embedded
        // for longer than 60 s, with an empty reply. See `instanceOptions`.
        assert.equal(instance.server.timeout, 0, `${name} socket inactivity timeout`);
        assert.equal(instance.initialConfig.connectionTimeout, 0, `${name} connectionTimeout`);
        assert.equal(instance.initialConfig.forceCloseConnections, true, `${name} forceCloseConnections`);
        assert.equal(instance.initialConfig.bodyLimit, 1024 * 1024, `${name} bodyLimit is instance-wide again`);
      }
      // Headers on a route of the machine instance, on its 401 and on its 404.
      for (const req of [
        { method: 'GET' as const, url: '/api/upload', headers: { authorization: 'Bearer write-token' } },
        { method: 'GET' as const, url: '/api/upload' },
        { method: 'GET' as const, url: '/nothing' },
      ]) {
        const res: { statusCode: number; headers: Record<string, unknown> } = await split.machine.inject(req);
        assert.match(String(res.headers['content-security-policy']), /frame-ancestors 'none'/, `${req.url} ${res.statusCode}`);
        assert.equal(res.headers['x-content-type-options'], 'nosniff');
        assert.equal(res.headers['referrer-policy'], 'no-referrer');
      }
      const site = await split.app.inject({ method: 'GET', url: '/api/config' });
      assert.equal(site.headers['x-content-type-options'], 'nosniff', 'the main instance lost its headers');
      // And the machine routes on it still require their tokens ahead of the body.
      const mcp = await split.machine.inject({ method: 'POST', url: '/mcp', headers: broken, payload: '{not json' });
      assert.equal(mcp.statusCode, 401);
    } finally {
      await split.machine?.close();
      await split.app.close();
    }
  });

  await close(model);
  // Retries: `close()` waits for the store writer only `WRITER_CLOSE_MS`, and
  // with the SD card saturated by fsyncs it ran out ("The store writer did not
  // close in time") — the thread then closes its database a moment later and
  // removes `-wal`/`-shm` while this deletes the directory: ENOTEMPTY. That is
  // the shutdown budget doing its job, not something this file tests.
  rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

async function listenFastify(app: { listen(o: { port: number; host: string }): Promise<string>; server: { address(): unknown } }): Promise<number> {
  await app.listen({ port: 0, host: '127.0.0.1' });
  return (app.server.address() as { port: number }).port;
}

/** A POST that announces a body and never sends it. */
function stall(port: number, path: string, token: string, bytes: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.write(`POST ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${token}\r\n` +
        `Content-Type: application/json\r\nAccept: application/json, text/event-stream\r\n` +
        `Content-Length: ${bytes}\r\n\r\n`);
      resolve(socket);
    });
    socket.on('error', reject);
  });
}
