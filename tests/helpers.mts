/**
 * What every test file needs. This lived in five copies (`run`), three
 * (`listen` and `close`) and three (the fake model server), and copies drift:
 * one suite got a cancellable stub, another did not.
 *
 * Not a test file itself (no `.test.` in the name), so `npm test` does not run
 * it. The databases deliberately stay per test: test data belongs in tmp and
 * belongs apart. Only the tooling around it is shared.
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { loadConfig, type AppConfig } from '../src/config.js';

/** One named yes/no outcome; `detail` is what a failure prints. */
export type Check = (name: string, ok: boolean, detail?: string) => void;

/**
 * A test written as a list of named checks. Every `check(name, ok)` becomes a
 * subtest of its own, so each keeps its name and its count, and a failing one
 * does not stop the ones after it.
 */
export function checkedTest(name: string, fn: (check: Check, t: TestContext) => void | Promise<void>): void {
  test(name, async (t) => {
    const pending: Promise<void>[] = [];
    const check: Check = (checkName, ok, detail = '') => {
      pending.push(t.test(checkName, () => {
        if (!ok) assert.fail(detail ? `${checkName}\n${detail}` : checkName);
      }));
    };
    try {
      await fn(check, t);
    } finally {
      // A subtest still outstanding when its parent returns is cancelled.
      await Promise.all(pending);
    }
  });
}

/**
 * The config the tests start from, apart from `sitemind.config.json`. Earlier
 * every test loaded the project config, and then a test failed as soon as
 * someone changed `chunk.minChars` in their own config — for a reason that has
 * nothing to do with the code.
 */
export async function baseConfig(): Promise<AppConfig> {
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-testconfig-'));
  try {
    const path = join(dir, 'config.json');
    writeFileSync(path, JSON.stringify({ sources: [{ id: 'example', title: 'Example' }] }));
    return await loadConfig(path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A port nothing listens on: bound by the OS, then released again. */
export async function closedPort(): Promise<number> {
  const server = http.createServer();
  const port = await listen(server);
  await close(server);
  return port;
}

export async function listen(server: http.Server, port = 0): Promise<number> {
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  return (server.address() as { port: number }).port;
}

export async function close(server: http.Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

export interface FakeModelOptions {
  /** Delay per response, for cancellation and deadline tests. */
  slowMs?: number;
  /** Does this text produce an HTTP 400? For splitting embed batches. */
  poisonous?: (text: string) => boolean;
}

/**
 * An OpenAI-compatible model server that does just enough to run the app:
 * `/v1/models` and `/v1/embeddings` with vectors that sort by index, so a test
 * can verify that the wiring is right.
 */
export function fakeModel(options: FakeModelOptions = {}): http.Server {
  return http.createServer((req, res) => {
    const url = req.url ?? '';
    res.setHeader('content-type', 'application/json');
    if (url === '/v1/models') {
      return void res.end(JSON.stringify({ data: [{ id: 'embed' }, { id: 'chat' }] }));
    }
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const parsed = JSON.parse(body || '{}') as { input?: string[] };
      const input = parsed.input ?? [];
      if (options.poisonous && input.some(options.poisonous)) {
        res.statusCode = 400;
        return void res.end(JSON.stringify({ error: { message: 'input too long' } }));
      }
      const respond = () => res.end(JSON.stringify({
        data: input.map((text, index) => ({ index, embedding: [text.length % 7, 1, 0] })),
      }));
      if (options.slowMs) setTimeout(respond, options.slowMs);
      else respond();
    });
  });
}

/**
 * Is `got` the same top-K as the full-sort `reference`, up to float noise?
 *
 * The wasm kernel sums in f32 and a reference in f64, so scores differ in the
 * last bits and two hits that are nearly tied may swap. What must *not* happen
 * is a missing hit: so every position has to carry a score within `eps` of the
 * reference at that position, and the id there has to be one whose own
 * reference score is that close too. A dropped correct hit fails both.
 */
export function assertSameTopK(
  got: readonly { id: number; score: number }[],
  reference: readonly { id: number; score: number }[],
  limit: number,
  eps = 1e-5,
  message = '',
): void {
  const byId = new Map(reference.map((hit) => [hit.id, hit.score]));
  const sorted = [...reference].sort((a, b) => b.score - a.score).slice(0, limit);
  if (got.length !== sorted.length) throw new Error(`${message}: ${got.length} hits, expected ${sorted.length}`);
  if (new Set(got.map((hit) => hit.id)).size !== got.length) throw new Error(`${message}: an id appears twice`);
  got.forEach((hit, i) => {
    const want = sorted[i]!.score;
    const own = byId.get(hit.id);
    if (own === undefined || Math.abs(own - want) > eps || Math.abs(hit.score - want) > eps) {
      throw new Error(`${message}: position ${i} holds ${hit.id} (${own}), expected ${sorted[i]!.id} (${want})`);
    }
  });
}
