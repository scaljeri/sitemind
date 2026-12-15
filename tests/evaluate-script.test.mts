/**
 * `scripts/evaluate.js` as a separate process against the real app: it reads
 * `/api/search`, so a renamed hit field or query parameter would turn every
 * case into a FAIL without a single error.
 */
import '../scripts/isolate-fixture-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';

const script = new URL('../scripts/evaluate.js', import.meta.url).pathname;

test('Evaluate script', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-evaluate-'));
  const cfgFile = join(dir, 'config.json');
  writeFileSync(cfgFile, JSON.stringify({
    sources: [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }],
    dbPath: join(dir, 'index.db'),
    embed: null,
  }));
  const { app } = await createApp(await loadConfig(cfgFile), 'token');
  const run = (cases: unknown, base: string) => {
    const file = join(dir, `cases-${Math.random().toString(36).slice(2)}.json`);
    writeFileSync(file, JSON.stringify(cases));
    return new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
      execFile(process.execPath, [script, file, base], { cwd: dir, timeout: 30_000 }, (err, stdout, stderr) => {
        resolve({ code: err ? (err as { code?: number }).code ?? 1 : 0, stdout, stderr });
      });
    });
  };
  const summary = (stdout: string) => JSON.parse(stdout.slice(stdout.indexOf('{')));
  try {
    // A heading gives the hit an anchor, so `url` and `pageUrl` differ and the
    // script has to read the right one.
    for (const [source, id, body] of [
      ['a', 'plugins', '## Plugins {#plugins}\n\nPlugins are not supported since version three.'],
      ['b', 'pricing', 'Pricing tiers for the enterprise licence.'],
    ]) {
      const res = await app.inject({
        method: 'POST', url: `/api/upload/${source}`, headers: { authorization: 'Bearer token' },
        payload: { id, url: `https://example.test/${id}`, title: id, body, format: 'markdown' },
      });
      assert.equal(res.statusCode, 200, res.body);
    }
    await app.listen({ port: 0, host: '127.0.0.1' });
    const base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;

    await t.test('every case met: PASS lines, full recall and exit 0', async () => {
      const out = await run([
        { question: 'plugins supported', expectedUrls: ['https://example.test/plugins'] },
        { question: 'zebracrossing', expectedUrls: [] },
      ], base);
      assert.equal(out.code, 0, out.stderr + out.stdout);
      assert.match(out.stdout, /^PASS plugins supported$/m);
      assert.match(out.stdout, /^PASS zebracrossing$/m);
      assert.deepEqual(
        { ...summary(out.stdout), meanRetrievalMs: 0 },
        { cases: 2, correct: 2, recallAtK: 1, unanswerableAccuracy: 1, meanRetrievalMs: 0 },
      );
    });

    await t.test('a missed page and an answered unanswerable are FAILs with exit 1', async () => {
      const out = await run([
        { question: 'plugins', expectedUrls: ['https://example.test/plugins', 'https://example.test/missing'] },
        { question: 'pricing', expectedUrls: [] },
      ], base);
      assert.equal(out.code, 1);
      assert.match(out.stdout, /^FAIL plugins$/m);
      assert.match(out.stdout, /^FAIL pricing$/m);
      const s = summary(out.stdout);
      assert.equal(s.correct, 0);
      assert.equal(s.recallAtK, 0.5);
      assert.equal(s.unanswerableAccuracy, 0);
    });

    await t.test('sources narrows the search the way the UI does', async () => {
      const out = await run([{ question: 'pricing', expectedUrls: [], sources: ['a'] }], base);
      assert.equal(out.code, 0, out.stdout);
    });

    await t.test('a malformed case and a failing search stop with a message', async () => {
      const malformed = await run([{ question: 'plugins' }], base);
      assert.notEqual(malformed.code, 0);
      assert.match(malformed.stderr, /needs question and expectedUrls/);
      const failed = await run([{ question: '', expectedUrls: [] }], base);
      assert.notEqual(failed.code, 0);
      assert.match(failed.stderr, /Search failed: HTTP 400/);
    });
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
