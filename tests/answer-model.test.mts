/**
 * The answer path against a model server that behaves like Ollama: queues,
 * first-token budget, preloading and the SSE writes.
 *
 * Over real HTTP where the socket matters (the SSE write count) and via
 * `app.inject` elsewhere. The stub keeps its streaming answers open on a gate,
 * so a test can hold two answers "in generation" for as long as it needs.
 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/app.js';
import { chatStream } from '../src/provider.js';
import { IDLE_TIMEOUT_MS, ModelError } from '../src/model.js';
import { close, listen } from './helpers.mjs';
import net from 'node:net';
import { once } from 'node:events';
import Fastify from 'fastify';
import { askRoutes } from '../src/routes/ask.js';
import { instanceOptions } from '../src/request.js';
import type { AppContext } from '../src/routes/context.js';

type ChatMode = 'gate' | 'burst' | 'stall';

function fakeOllama() {
  const state = {
    mode: 'burst' as ChatMode,
    /** Streaming chat requests that are waiting on `release()`. */
    waiting: [] as (() => void)[],
    preloads: 0,
    streams: 0,
    burstTokens: 50,
  };
  const server = http.createServer((req, res) => {
    const url = req.url ?? '';
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (url === '/api/version') return void res.end(JSON.stringify({ version: '0.9.0' }));
      if (url === '/api/tags') {
        return void res.end(JSON.stringify({ models: [{ name: 'chat:latest', capabilities: [] }, { name: 'embed:latest' }] }));
      }
      const body = raw ? JSON.parse(raw) : {};
      if (url === '/api/embed') {
        return void res.end(JSON.stringify({ embeddings: (body.input as string[]).map(() => [1, 0]) }));
      }
      if (url !== '/api/chat') { res.statusCode = 404; return void res.end('{}'); }
      if (Array.isArray(body.messages) && body.messages.length === 0) {
        state.preloads++;
        return void res.end(JSON.stringify({ done: true, done_reason: 'load' }));
      }
      if (!body.stream) return void res.end(JSON.stringify({ message: { content: 'ok' }, done: true }));
      state.streams++;
      const line = (o: unknown) => `${JSON.stringify(o)}\n`;
      const finish = (tokens: number) => {
        res.setHeader('content-type', 'application/x-ndjson');
        let out = '';
        for (let i = 0; i < tokens; i++) out += line({ message: { content: `t${i} ` }, done: false });
        out += line({ message: { content: '' }, done: true, done_reason: 'stop' });
        res.end(out);
      };
      // Ollama sends no headers before the first token: a stalled stream is silent.
      if (state.mode === 'stall') return;
      if (state.mode === 'gate') return void state.waiting.push(() => finish(3));
      finish(state.burstTokens);
    });
  });
  const release = () => state.waiting.splice(0).forEach((go) => go());
  return { server, state, release };
}

/** "Eventually": generous, and a passing check returns as soon as it holds. */
async function until(condition: () => boolean, ms = 30_000): Promise<void> {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) throw new Error('timed out waiting for a condition');
    await delay(10);
  }
}

function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  return Promise.race([
    promise,
    delay(ms).then(() => { throw new Error(`${what} did not finish within ${ms} ms`); }),
  ]);
}

/**
 * An OpenAI-compatible server whose behavior depends on the model name:
 * `gemma` refuses a system role, `tgi` ends on `eos_token`, `slow` sends its
 * headers and a role-only delta at once and then evaluates "forever".
 */
function fakeOpenAi() {
  const bodies: { model: string; messages: { role: string }[] }[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      if (req.url === '/v1/models') {
        res.setHeader('content-type', 'application/json');
        return void res.end(JSON.stringify({ data: [{ id: 'gemma' }, { id: 'plain' }, { id: 'tgi' }, { id: 'slow' }] }));
      }
      const body = JSON.parse(raw || '{}');
      bodies.push(body);
      if (body.model === 'gemma' && body.messages.some((m: { role: string }) => m.role === 'system')) {
        res.statusCode = 400;
        res.setHeader('content-type', 'application/json');
        return void res.end(JSON.stringify({ error: { message: 'System role not supported' } }));
      }
      res.setHeader('content-type', 'text/event-stream');
      const data = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`;
      res.write(data({ choices: [{ delta: { role: 'assistant' } }] }));
      if (body.model === 'slow') return; // prompt evaluation that never ends
      res.write(data({ choices: [{ delta: { content: 'Hi' } }] }));
      res.write(data({ choices: [{ delta: {}, finish_reason: body.model === 'tgi' ? 'eos_token' : 'stop' }] }));
      res.end('data: [DONE]\n\n');
    });
  });
  return { server, bodies };
}

test('Answer path — queues, first token, preload, SSE frames', async (t) => {
  await testOpenAiSide(t);
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-answer-'));
  const fake = fakeOllama();
  const port = await listen(fake.server);
  const host = `http://127.0.0.1:${port}`;
  const configFile = join(dir, 'config.json');
  writeFileSync(configFile, JSON.stringify({
    sources: [{ id: 'a', title: 'A' }],
    chat: { host, protocol: 'ollama', model: 'chat', warmup: false, firstTokenTimeoutMs: 400 },
    embed: { host, protocol: 'ollama', model: 'embed' },
    dbPath: join(dir, 'app.db'),
  }));
  const cfg = await loadConfig(configFile);
  const { app, connectModels } = await createApp(cfg, 'token');
  try {
    assert((await connectModels()).ok, 'connect');
    const pushed = await app.inject({
      method: 'POST', url: '/api/upload/a', headers: { authorization: 'Bearer token' },
      payload: { id: '1', url: 'https://example.test/plugins', title: 'Plugins', format: 'markdown',
        body: '## Plugins\n\nYou can configure and use plugins for the documentation site.' },
    });
    assert.equal(pushed.json().new, 1, pushed.body);

    await t.test('A search completes while two answers are streaming', async () => {
      // The `questions` slot was held for the whole generation: with two
      // answers of a few minutes each, /api/search and every MCP call waited
      // minutes for a retrieval of milliseconds.
      fake.state.mode = 'gate';
      const before = fake.state.streams;
      const asks = [app.inject('/api/ask?q=plugins&refs=true'), app.inject('/api/ask?q=plugins&refs=true')];
      try {
        await until(() => fake.state.streams - before === 2 && fake.state.waiting.length === 2);
        // Both answers are held on the stub's gate until `release()` in the
        // `finally`, so a search that waited for an answer slot could never
        // finish here: the bound only turns that hang into a failure, and is
        // not a speed limit. 3 s was, and a correct search on a loaded Pi
        // missed it.
        const found = await within(app.inject('/api/search?q=plugins'), 60_000, '/api/search');
        assert.equal(found.statusCode, 200, found.body);
        assert(found.json().hits.length > 0);
      } finally {
        fake.release();
        fake.state.mode = 'burst';
      }
      for (const done of await Promise.all(asks)) assert.match(done.body, /event: done/);
    });

    await t.test('A question starts loading the chat model while it searches, unless preload is off', async () => {
      // An Ollama model unloaded after keepAlive was only loaded after the
      // search, adding the load time to every first question.
      const before = fake.state.preloads;
      const answer = await app.inject('/api/ask?q=plugins&refs=true');
      assert.match(answer.body, /event: done/);
      // The preload is fire-and-forget on a connection of its own, so it races
      // the answer stream: asserting right after the answer failed on Node 26.
      await until(() => fake.state.preloads - before >= 1);
      assert.equal(fake.state.preloads - before, 1);
      cfg.chat.preload = false;
      try {
        await app.inject('/api/ask?q=plugins&refs=true');
        await delay(100);
        assert.equal(fake.state.preloads - before, 1);
      } finally { cfg.chat.preload = true; }
    });

    await t.test('A missing first token is a timeout error, not an outage while the server answers', async () => {
      // On a CPU a long prompt takes minutes before Ollama sends its first
      // token (and with it the headers). That was a null-status timeout after
      // 120 s, and it put the app offline for every visitor while the server
      // was simply busy.
      fake.state.mode = 'stall';
      try {
        let caught: unknown;
        try {
          for await (const _ of chatStream(cfg, [{ role: 'user', content: 'hi' }])) { /* drain */ }
        } catch (err) { caught = err; }
        assert(caught instanceof ModelError && caught.timedOut, String(caught));
        const answer = await app.inject('/api/ask?q=plugins&refs=true');
        assert.match(answer.body, /event: error/);
        assert.doesNotMatch(answer.body, /event: done/);
        // The liveness check runs in the background; give it the time.
        await delay(300);
        assert.equal((await app.inject('/api/status')).json().ollama.ok, true);
      } finally { fake.state.mode = 'burst'; }
    });

    await t.test('A reader that stops reading is a gone client, not an unexpected error', async () => {
      // After the SSE write timeout `openSse` destroys the socket, but `close`
      // (and with it the abort signal) fires a tick later: the catch in
      // `/api/ask` saw a live signal and logged the AbortError at error level
      // as "unexpected", and reported it to the connection as a failure.
      const failures: unknown[] = [];
      const described: unknown[] = [];
      let answered!: () => void;
      const done = new Promise<void>((resolve) => { answered = resolve; });
      const hit = { id: 1, pageId: 1, url: 'https://x.test/p', anchorUrl: 'https://x.test/p', pageTitle: 'P',
        heading: '', text: 'Plugins are configured in the settings.', source: 'a', sourceTitle: 'A',
        sourceUpdated: null, score: 1, from: { keyword: 1, vector: null } };
      const ctx = {
        cfg: { ...cfg, chat: { ...cfg.chat, preload: false } },
        store: { sources: () => [{ id: 'a', title: 'A' }], hasChunks: () => true, countPages: () => 1 },
        questions: { run: async () => [hit] },
        answers: { run: async (fn: () => Promise<void>) => { try { await fn(); } finally { setImmediate(answered); } } },
        connection: { generation: 0, status: { ok: true }, noteProgress() {}, noteFailure: (err: unknown) => failures.push(err) },
        describe: (err: unknown) => { described.push(err); return { message: 'x' }; },
        sendError: () => { throw new Error('not used'); },
        accessToken: null,
      } as unknown as AppContext;
      const options = instanceOptions('debug');
      let logs = '';
      const own = Fastify({ ...options, logger: { ...options.logger, stream: { write(line: string) { logs += line; } } } });
      await own.register(askRoutes(ctx, { sseWriteTimeoutMs: 200 }));
      const address = new URL(await own.listen({ port: 0, host: '127.0.0.1' }));
      fake.state.burstTokens = 400_000;
      const socket = net.connect(Number(address.port), '127.0.0.1');
      try {
        await once(socket, 'connect');
        socket.write('GET /api/ask?q=private-ticket-description&refs=true HTTP/1.1\r\nhost: x\r\n\r\n');
        socket.pause();
        await within(done, 20_000, 'the answer');
        await delay(50);
        assert.deepEqual(described, [], 'logged as an unexpected error');
        assert.deepEqual(failures, [], 'reported to the connection as a failure');
        assert.match(logs, /ask: received/);
        assert.doesNotMatch(logs, /private-ticket-description/);
      } finally {
        fake.state.burstTokens = 50;
        socket.destroy();
        await own.close();
      }
    });

    await t.test('ask: failed debug log omits raw error messages and stacks', async () => {
      const ctx = {
        cfg: { ...cfg, chat: { ...cfg.chat, preload: false } },
        store: { sources: () => [{ id: 'a', title: 'A' }], hasChunks: () => true, countPages: () => 1 },
        questions: { run: async () => { throw new Error('secret-upstream-detail'); } },
        answers: { run: async (fn: () => Promise<void>) => fn() },
        connection: { generation: 0, status: { ok: true }, noteProgress() {}, noteFailure() {} },
        describe: () => ({ message: 'Something went wrong internally.', code: 'error.internal' }),
        sendError: () => { throw new Error('not used'); },
        accessToken: null,
      } as unknown as AppContext;
      const options = instanceOptions('debug');
      let logs = '';
      const own = Fastify({ ...options, logger: { ...options.logger, stream: { write(line: string) { logs += line; } } } });
      await own.register(askRoutes(ctx));
      try {
        const res = await own.inject('/api/ask?q=plugins&refs=true');
        assert.match(res.body, /event: error/);
        assert.match(logs, /ask: failed/);
        assert.match(logs, /"errorName":"Error"/);
        assert.match(logs, /"code":"error\.internal"/);
        assert.doesNotMatch(logs, /secret-upstream-detail/);
      } finally { await own.close(); }
    });

    await t.test('Tokens from one read of the model stream leave as one SSE frame, in order', async () => {
      // One `token` event per token: ~40 bytes of frame around a token of
      // four, 200 times, and 200 events for the browser to parse.
      const address = await app.listen({ port: 0, host: '127.0.0.1' });
      fake.state.burstTokens = 200;
      try {
        const res = await fetch(`${address}/api/ask?q=plugins&refs=true`);
        const body = await res.text();
        const frames = [...body.matchAll(/event: token\ndata: (.*)\n/g)].map((m) => JSON.parse(m[1]!).text as string);
        assert(frames.length >= 1 && frames.length <= 3, `${frames.length} token frames for 200 tokens`);
        assert.equal(frames.join(''), Array.from({ length: 200 }, (_, i) => `t${i} `).join(''));
        // The order of events stays sources → tokens → done.
        assert(body.indexOf('event: sources') < body.indexOf('event: token'));
        assert(body.indexOf('event: token') < body.indexOf('event: done'));
      } finally { fake.state.burstTokens = 50; }
    });
  } finally {
    await app.close();
    await close(fake.server);
    rmSync(dir, { recursive: true, force: true });
  }
});

async function testOpenAiSide(t: TestContext): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-openai-'));
  const fake = fakeOpenAi();
  const port = await listen(fake.server);
  // The first-token budget is also the header deadline. Only the `slow` case
  // is about that budget; for the others 300 ms was a race the stub's headers
  // lost on a loaded Pi ("did not answer within 0.3s"), so they get room.
  const configFor = async (model: string, firstTokenTimeoutMs = 30_000) => {
    const file = join(dir, `${model}-${Math.random().toString(36).slice(2)}.json`);
    writeFileSync(file, JSON.stringify({
      sources: [{ id: 'a', title: 'A' }],
      chat: { host: `http://127.0.0.1:${port}`, protocol: 'openai', model, warmup: false, firstTokenTimeoutMs },
      embed: null,
      dbPath: join(dir, 'x.db'),
    }));
    return loadConfig(file);
  };
  const talk = async (cfg: Awaited<ReturnType<typeof configFor>>) => {
    let text = '';
    for await (const token of chatStream(cfg, [{ role: 'system', content: 'Be brief.' }, { role: 'user', content: 'hi' }])) text += token;
    return text;
  };
  try {
    await t.test('Folding the system role is remembered per endpoint, not for the whole process', async () => {
      // One 400 from a Gemma template switched folding on process-wide, so
      // every other endpoint lost its system role too.
      assert.equal(await talk(await configFor('gemma')), 'Hi');
      const before = fake.bodies.length;
      assert.equal(await talk(await configFor('plain')), 'Hi');
      const sent = fake.bodies.slice(before);
      assert.equal(sent.length, 1);
      assert(sent[0]!.messages.some((m) => m.role === 'system'), JSON.stringify(sent[0]!.messages));
    });

    await t.test('A TGI answer ending on eos_token is complete, not error.incomplete', async () => {
      assert.equal(await talk(await configFor('tgi')), 'Hi');
    });

    await t.test('The first-token budget keeps running after early headers and a role-only delta', async () => {
      // vLLM sends its headers at once and evaluates the prompt afterwards: the
      // wait for the first token must be bounded by the first-token budget,
      // not by a fresh idle clock that starts at the headers.
      // A relationship, not a speed: the budget has to beat the idle clock by
      // a wide margin. The budget is 5 s, not 300 ms, because the headers must
      // arrive within it for this path to run at all, and under load they did
      // not always; the idle clock it is compared against is 60 s.
      const cfg = await configFor('slow', 5_000);
      const started = Date.now();
      await assert.rejects(talk(cfg), (err: unknown) =>
        err instanceof ModelError && err.timedOut && /first token/.test(err.message));
      assert(Date.now() - started < IDLE_TIMEOUT_MS / 2, `took ${Date.now() - started} ms`);
    });
  } finally {
    await close(fake.server);
    rmSync(dir, { recursive: true, force: true });
  }
}
