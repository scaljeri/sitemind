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
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.js';
import { connect, embed, detectProtocol } from '../src/provider.js';
import { ModelError } from '../src/model.js';
import { type Check, close, listen, runner } from './harness.mjs';

interface Options {
  /** Makes `/api/chat` fail, like a model that cannot be loaded. */
  chatStatus?: number;
  /** Delivers embeddings of this length; 0 means an empty vector. */
  dims?: number;
  /** Gives back fewer embeddings than there were texts going in. */
  tooFew?: boolean;
  /** Puts a non-finite number into the vector. */
  broken?: boolean;
}

/** A server that behaves like Ollama: `/api/version` exists, `/v1` does not. */
function fakeOllama(options: Options = {}) {
  const seen: string[] = [];
  const server = http.createServer((req, res) => {
    const url = req.url ?? '';
    seen.push(url);
    res.setHeader('content-type', 'application/json');
    if (url === '/api/version') return void res.end(JSON.stringify({ version: '0.5.7' }));
    if (url === '/api/tags') {
      return void res.end(JSON.stringify({ models: [
        { name: 'qwen2.5:7b', capabilities: ['thinking'] },
        { name: 'bge-m3:latest', capabilities: [] },
      ] }));
    }
    if (url.startsWith('/v1')) { res.statusCode = 404; return void res.end('{}'); }
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (url === '/api/chat') {
        if (options.chatStatus) {
          res.statusCode = options.chatStatus;
          return void res.end(JSON.stringify({ error: 'model could not be loaded' }));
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
  return { server, seen };
}

export async function testOllamaProtocol(check: Check): Promise<void> {
  const run = runner(check);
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
    await run('detectProtocol picks ollama because /api/version comes before /v1/models', async () => {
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

    await run('ollama.embed delivers normalized vectors through the provider', async () => {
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

    await run('ollama.embed rejects a response that does not add up', async () => {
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

    await run('connect runs the Ollama probe and reports the version', async () => {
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

    await run('connect catches a chat model that fails on every request', async () => {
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

    await run('An unknown tag is rejected before the first question', async () => {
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
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
