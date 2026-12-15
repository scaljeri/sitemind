/**
 * The Ollama protocol path, which no test ever ran through.
 *
 * Every suite embeds against an OpenAI-shaped stub, so `ollama.embed` and
 * `ollama.chatProbe` had been executed literally zero times — while a local
 * Ollama is the default setup of this project. The probe is moreover the place
 * that catches a chat model giving a 500 on *every* request; that half was
 * therefore unguarded.
 *
 * This is not a unit test: there is a real HTTP server on the other side. That
 * is the point here — what is being checked *is* the protocol.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.js';
import { chatStream, connect, embed, detectProtocol, preloadChat } from '../src/provider.js';
import { chatProbe } from '../src/ollama.js';
import { setTimeout as delay } from 'node:timers/promises';
import { ModelError, REQUEST_TIMEOUT_MS } from '../src/model.js';
import { close, listen } from './helpers.mjs';

interface Options {
  /** Makes `/api/chat` fail, like a model that cannot be loaded. */
  chatStatus?: number;
  /** Delivers embeddings of this length; 0 means an empty vector. */
  dims?: number;
  /** Gives back fewer embeddings than there were texts going in. */
  tooFew?: boolean;
  /** Puts a non-finite number into the vector. */
  broken?: boolean;
  /** Sends the headers of `/api/chat` and then never finishes the body. */
  hangingBody?: boolean;
  /** `/api/tags` without capabilities, like an older Ollama; `/api/show` has them. */
  noTagCapabilities?: boolean;
  /** The stream thinks and ends with this reason, without a word of answer. */
  thinkingOnly?: 'stop' | 'length';
  /** The stream sends an `{"error": …}` line instead of tokens. */
  streamError?: boolean;
}

/** A server that behaves like Ollama: `/api/version` exists, `/v1` does not. */
function fakeOllama(options: Options = {}) {
  const seen: string[] = [];
  /** The parsed bodies of every `/api/chat` request, in order. */
  const chats: Record<string, unknown>[] = [];
  /** How many `/api/chat` responses the client closed before they ended. */
  let abandoned = 0;
  const server = http.createServer((req, res) => {
    const url = req.url ?? '';
    seen.push(url);
    res.setHeader('content-type', 'application/json');
    if (url === '/api/version') return void res.end(JSON.stringify({ version: '0.5.7' }));
    if (url === '/api/tags') {
      return void res.end(JSON.stringify({ models: options.noTagCapabilities
        ? [{ name: 'qwen2.5:7b' }, { name: 'bge-m3:latest' }]
        : [{ name: 'qwen2.5:7b', capabilities: ['thinking'] }, { name: 'bge-m3:latest', capabilities: [] }] }));
    }
    if (url.startsWith('/v1')) { res.statusCode = 404; return void res.end('{}'); }
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (url === '/api/show') {
        return void res.end(JSON.stringify({ capabilities: ['completion', 'thinking'] }));
      }
      if (url === '/api/chat') {
        const parsed = JSON.parse(body || '{}') as Record<string, unknown>;
        chats.push(parsed);
        if (options.chatStatus) {
          res.statusCode = options.chatStatus;
          return void res.end(JSON.stringify({ error: 'model could not be loaded' }));
        }
        if (options.hangingBody) {
          res.on('close', () => { if (!res.writableFinished) abandoned++; });
          return void res.write('{"message":{"content":"o');
        }
        if (parsed.stream && options.streamError) {
          res.setHeader('content-type', 'application/x-ndjson');
          return void res.end(`${JSON.stringify({ error: 'an error was encountered while running the model' })}\n`);
        }
        if (parsed.stream && options.thinkingOnly) {
          res.setHeader('content-type', 'application/x-ndjson');
          res.write(`${JSON.stringify({ message: { content: '', thinking: 'Let me weigh this' }, done: false })}\n`);
          return void res.end(`${JSON.stringify({ message: { content: '' }, done: true, done_reason: options.thinkingOnly })}\n`);
        }
        if (parsed.stream) {
          res.setHeader('content-type', 'application/x-ndjson');
          res.write(`${JSON.stringify({ message: { content: 'ok' }, done: false })}\n`);
          return void res.end(`${JSON.stringify({ message: { content: '' }, done: true, done_reason: 'stop' })}\n`);
        }
        return void res.end(JSON.stringify({ message: { content: 'ok' }, done: true }));
      }
      if (url === '/api/embed') {
        const input = (JSON.parse(body || '{}').input ?? []) as string[];
        const dims = options.dims ?? 3;
        const texts = options.tooFew ? input.slice(0, -1) : input;
        const embeddings = texts.map((t, i) => {
          const v = Array.from({ length: dims }, (_, k) => (k === 0 ? t.length + i + 1 : 1));
          if (options.broken) v[0] = Number.NaN;
          return v;
        });
        return void res.end(JSON.stringify({ embeddings }));
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });
  return { server, seen, chats, abandoned: () => abandoned };
}

test('Ollama protocol', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-ollama-'));

  const configFor = async (host: string, extra: Record<string, unknown> = {}) => {
    const configPath = join(dir, `config-${Math.random().toString(36).slice(2)}.json`);
    writeFileSync(configPath, JSON.stringify({
      sources: [{ id: 'a', title: 'A' }],
      chat: { host, protocol: 'ollama', model: 'qwen2.5:7b', warmup: false, ...extra },
      embed: { host, protocol: 'ollama', model: 'bge-m3' },
      dbPath: join(dir, 'x.db'),
    }, null, 2));
    return loadConfig(configPath);
  };

  try {
    await t.test('detectProtocol picks ollama because /api/version comes before /v1/models', async () => {
      // Ollama serves an OpenAI layer as well. If detection guesses "openai"
      // there, nothing breaks — only `keep_alive` and the thinking capability
      // disappear, and nobody notices that until a reasoning model leaves the
      // page empty for minutes on end.
      const { server, seen } = fakeOllama();
      const port = await listen(server);
      try {
        assert.equal(await detectProtocol(`http://127.0.0.1:${port}`), 'ollama');
        assert.equal(seen[0], '/api/version');
      } finally { await close(server); }
    });

    await t.test('ollama.embed delivers normalized vectors through the provider', async () => {
      const { server, seen } = fakeOllama({ dims: 3 });
      const port = await listen(server);
      try {
        const cfg = await configFor(`http://127.0.0.1:${port}`);
        const vectors = await embed(cfg, ['one', 'two']);
        assert.equal(vectors.length, 2);
        assert.equal(vectors[0]!.length, 3);
        // `normalize` turns them into unit vectors; otherwise cosine is not cosine.
        for (const v of vectors) {
          const length = Math.hypot(...v);
          assert(Math.abs(length - 1) < 1e-5, `length ${length}`);
        }
        assert(seen.includes('/api/embed'), `seen: ${seen.join(', ')}`);
        // And *not* through the OpenAI layer of the same server.
        assert(!seen.some((u) => u.startsWith('/v1/embeddings')));
      } finally { await close(server); }
    });

    await t.test('ollama.embed rejects a response that does not add up', async () => {
      // Fewer vectors than texts would shift the chunks: every chunk then gets
      // the vector of its neighbor.
      for (const options of [{ tooFew: true }, { broken: true }, { dims: 0 }]) {
        const { server } = fakeOllama(options);
        const port = await listen(server);
        try {
          const cfg = await configFor(`http://127.0.0.1:${port}`);
          await assert.rejects(embed(cfg, ['one', 'two']), ModelError, JSON.stringify(options));
        } finally { await close(server); }
      }
    });

    await t.test('connect runs the Ollama probe and reports the version', async () => {
      const { server, seen } = fakeOllama();
      const port = await listen(server);
      try {
        const cfg = await configFor(`http://127.0.0.1:${port}`, { warmup: true });
        const status = await connect(cfg, () => {});
        assert.equal(status.ok, true);
        assert.equal(status.version, '0.5.7');
        assert.equal(status.chatProtocol, 'ollama');
        assert.equal(status.searchMode, 'hybrid');
        assert(seen.includes('/api/chat'), 'the probe did not run');
      } finally { await close(server); }
    });

    await t.test('connect catches a chat model that fails on every request', async () => {
      // Without the probe that only surfaces at the first visitor, and by then
      // the status bar is green.
      const { server } = fakeOllama({ chatStatus: 500 });
      const port = await listen(server);
      try {
        const cfg = await configFor(`http://127.0.0.1:${port}`, { warmup: true });
        // `connect` does not throw on a model problem: it delivers a not-ok
        // status, because the site has to stay reachable.
        const status = await connect(cfg, () => {});
        assert.equal(status.ok, false);
        assert.match(status.message, /model could not be loaded|500/);
        // If the server answered with a status, then it *is* running: in that
        // case "start `ollama serve`" is the wrong next step.
        assert.doesNotMatch(status.hint ?? '', /ollama serve/);
      } finally { await close(server); }
    });

    await t.test('Probe, preload and answer send the same num_ctx, so Ollama does not reload the model', async () => {
      // The probe left `num_ctx` out: Ollama loaded the model with its default
      // window at startup, reloaded it with ours at the first real question,
      // and again after every reconnect.
      const { server, chats } = fakeOllama();
      const port = await listen(server);
      try {
        const cfg = await configFor(`http://127.0.0.1:${port}`, { numCtx: 12288, keepAlive: '30m', warmup: true });
        assert.equal((await connect(cfg, () => {})).ok, true);
        await preloadChat(cfg);
        for await (const _ of chatStream(cfg, [{ role: 'user', content: 'hi' }])) { /* drain */ }
        assert.equal(chats.length, 3, JSON.stringify(chats));
        const [probe, preload, answer] = chats as { options?: { num_ctx?: number }; keep_alive?: unknown; messages?: unknown[]; stream?: boolean }[];
        for (const sent of [probe, preload, answer]) {
          assert.equal(sent!.options?.num_ctx, 12288, JSON.stringify(sent));
          assert.equal(sent!.keep_alive, '30m');
        }
        // A preload is a load-only request: no messages, nothing generated.
        assert.deepEqual(preload!.messages, []);
        assert.equal(answer!.stream, true);
      } finally { await close(server); }
    });

    await t.test('connect asks /api/version and /api/tags once, even with chat and embed on one host', async () => {
      // Detection read the version and `connect` asked again; the model check,
      // the thinking capability and the embed check each fetched the tags.
      const { server, seen } = fakeOllama();
      const port = await listen(server);
      try {
        const cfg = await configFor(`http://127.0.0.1:${port}`);
        const status = await connect(cfg, () => {});
        assert.equal(status.ok, true);
        assert.equal(status.version, '0.5.7');
        assert.equal(seen.filter((u) => u === '/api/version').length, 1, seen.join(', '));
        assert.equal(seen.filter((u) => u === '/api/tags').length, 1, seen.join(', '));
      } finally { await close(server); }
    });

    await t.test('A probe releases the response body instead of leaving it hanging', async () => {
      // The probe only needs the status. Its unread body kept the connection
      // out of the pool until the garbage collector got to it.
      const fake = fakeOllama({ hangingBody: true });
      const port = await listen(fake.server);
      try {
        await chatProbe(`http://127.0.0.1:${port}`, 'qwen2.5:7b', '10m', 8192, 5_000);
        for (let i = 0; i < 50 && fake.abandoned() === 0; i++) await delay(20);
        assert.equal(fake.abandoned(), 1, 'the probe left the body open');
      } finally { await close(fake.server); }
    });

    await t.test('A JSON call clears its deadline instead of leaving a 120 s timer behind', async () => {
      // Every embed batch left a timer plus an `AbortSignal.any` alive for the
      // full deadline; during a bulk upload that was thousands of them.
      const { server } = fakeOllama();
      const port = await listen(server);
      const pending = new Set<unknown>();
      const originalSet = globalThis.setTimeout;
      const originalClear = globalThis.clearTimeout;
      try {
        const cfg = await configFor(`http://127.0.0.1:${port}`);
        await embed(cfg, ['warm']); // endpoint resolution out of the way
        globalThis.setTimeout = ((fn: () => void, ms?: number) => {
          const timer = originalSet(fn, ms);
          if (ms === REQUEST_TIMEOUT_MS) pending.add(timer);
          return timer;
        }) as typeof setTimeout;
        globalThis.clearTimeout = ((timer: Parameters<typeof clearTimeout>[0]) => {
          pending.delete(timer);
          return originalClear(timer);
        }) as typeof clearTimeout;
        for (let i = 0; i < 5; i++) await embed(cfg, [`text ${i}`]);
        assert.equal(pending.size, 0, `${pending.size} deadline timer(s) still pending`);
      } finally {
        globalThis.setTimeout = originalSet;
        globalThis.clearTimeout = originalClear;
        await close(server);
      }
    });

    await t.test('An unknown tag is rejected before the first question', async () => {
      // `qwen2.5:32b` must not be approved by the requested `qwen2.5:7b`.
      const { server } = fakeOllama();
      const port = await listen(server);
      try {
        const cfg = await configFor(`http://127.0.0.1:${port}`, { model: 'qwen2.5:32b' });
        const status = await connect(cfg, () => {});
        assert.equal(status.ok, false);
        assert.match(status.message, /qwen2\.5:32b/);
        assert.match(status.hint ?? '', /ollama pull/);
      } finally { await close(server); }
    });

    await t.test('Reasoning without an answer is named, not a silent empty answer', async () => {
      // `message.thinking` was ignored and `contentChars` never set, so a
      // thinking-only `stop` ended as an empty answer and `length` as "ask a
      // shorter question".
      for (const [reason, pattern] of [['stop', /characters of reasoning/], ['length', /chat\.maxTokens/]] as const) {
        const { server } = fakeOllama({ thinkingOnly: reason });
        const port = await listen(server);
        try {
          const cfg = await configFor(`http://127.0.0.1:${port}`);
          let text = '';
          await assert.rejects(async () => {
            for await (const token of chatStream(cfg, [{ role: 'user', content: 'hi' }])) text += token;
          }, pattern, reason);
          assert.equal(text, '');
        } finally { await close(server); }
      }
    });

    await t.test('Without capabilities in /api/tags, /api/show decides think: false', async () => {
      // An older Ollama lists no capabilities in /api/tags; reading that as
      // "cannot think" sent a thinking model no `think: false`.
      const { server, chats, seen } = fakeOllama({ noTagCapabilities: true });
      const port = await listen(server);
      try {
        const cfg = await configFor(`http://127.0.0.1:${port}`);
        for await (const _ of chatStream(cfg, [{ role: 'user', content: 'hi' }])) { /* drain */ }
        for await (const _ of chatStream(cfg, [{ role: 'user', content: 'hi' }])) { /* drain */ }
        assert.equal(chats.at(-1)!.think, false, JSON.stringify(chats.at(-1)));
        assert.equal(seen.filter((u) => u === '/api/show').length, 1, seen.join(', '));
      } finally { await close(server); }
    });

    await t.test('An error line in the stream is a server error, not a refused connection', async () => {
      const { server } = fakeOllama({ streamError: true });
      const port = await listen(server);
      try {
        const cfg = await configFor(`http://127.0.0.1:${port}`);
        await assert.rejects(async () => {
          for await (const _ of chatStream(cfg, [{ role: 'user', content: 'hi' }])) { /* drain */ }
        }, (err: unknown) => err instanceof ModelError && err.status === 500 && !/ollama serve/.test(err.hint ?? ''));
      } finally { await close(server); }
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
