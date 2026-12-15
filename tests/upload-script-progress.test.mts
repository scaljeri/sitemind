import '../scripts/isolate-fixture-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { progress } from '../scripts/upload.js';

test('Upload script — progress display and reachability', async (t) => {
  console.log('\nFixed upload progress');
  const script = new URL('../scripts/upload.js', import.meta.url).pathname;
  // Imported directly. This used to be a source fragment run through
  // `vm.runInContext`, because the script called `main()` on load and so could
  // not be imported — and then the test broke on every move of a function.
  // Since `main()` sits behind an entry-point guard this can just be an import.
  await t.test('TTY: the bar and the tallies stay on fixed lines, with verbose output and narrow terminals too', () => {
    const writes: string[] = [];
    let now = 1000;
    const stream = { isTTY: true, columns: 80, write: (text: string) => writes.push(text) };
    const display = progress(false, stream, () => now);
    display.update(23, 12312312, { skipped: 3, failed: 0, updated: 10, new: 10 });
    assert.match(writes.join(''), /0% \(23 out of 12312312\)\nSkipped: +3   Failed: +0   Updated: +10   New: +10/);
    now += 200;
    display.update(24, 12312312, { skipped: 3, failed: 1, updated: 10, new: 10 });
    assert(writes.some((s) => s === '\r\x1b[2K' + '\x1b[1A\r\x1b[2K'.repeat(2)));
    display.log('Verbose item detail');
    assert(writes.some((s) => s === 'Verbose item detail\n'));
    stream.columns = 40; now += 200;
    display.update(24, 25, { skipped: 3, failed: 1, updated: 10, new: 10 });
    assert(writes.at(-1)!.split('\n').every((line) => line.length < 40));
    now += 200;
    display.update(9999, 10000, { skipped: 9999, failed: 0, updated: 0, new: 0 });
    assert(!writes.at(-1)!.includes('100%'));
    display.finish();
    assert.equal(writes.at(-1), '\n');
  });
  await t.test('Quiet stays silent and redirected output contains no cursor codes', () => {
    const writes: string[] = [];
    const stream = { isTTY: false, columns: 80, write: (text: string) => writes.push(text) };
    const quiet = progress(true, stream);
    quiet.counting(0, 2); quiet.update(2, 2, { skipped: 0, failed: 0, updated: 0, new: 2 }); quiet.log('hidden'); quiet.finish();
    assert.equal(writes.length, 0);
    const normal = progress(false, stream);
    normal.update(2, 2, { skipped: 0, failed: 0, updated: 0, new: 2 }); normal.finish();
    assert.match(writes.join(''), /100% \(2 out of 2\)/);
    assert(!writes.join('').includes('\x1b'));
  });
  await t.test('Several items per file and local errors count exactly; no separate item lines by default', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sitemind-progress-'));
    let requests = 0;
    const server = http.createServer(async (req, res) => {
      res.setHeader('content-type', 'application/json');
      if (req.method === 'GET') return res.end(JSON.stringify({ sources: [{ id: 'a', title: 'A', pages: 0 }] }));
      let raw = ''; for await (const part of req) raw += part;
      const parsed = JSON.parse(raw); const items = Array.isArray(parsed) ? parsed : [parsed];
      requests++;
      await delay(30);
      res.end(JSON.stringify({ results: items.map((item: { id: string }) => ({ id: item.id,
        status: item.id === '1' ? 'updated' : item.id === '2' ? 'skipped' : 'new' })) }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const item = (id: string) => ({ id, url: `https://example.test/${id}`, body: 'A valid document.' });
    writeFileSync(join(dir, 'a.json'), JSON.stringify([item('1'), item('2'), item('3')]));
    writeFileSync(join(dir, 'b.json'), JSON.stringify([item('4'), item('4'), { id: 'bad' }]));
    try {
      let output = '';
      await assert.rejects(promisify(execFile)(process.execPath, [script, '--source', 'a', dir, '--url', base,
        '--token', 'test', '--yes'], { cwd: dir, timeout: 15000 }), (err: unknown) => {
        output = (err as { stdout: string }).stdout;
        return (err as { code: number }).code === 1;
      });
      assert.match(output, /0% \(0 out of 6\)/);
      assert.match(output, /100% \(6 out of 6\)/);
      assert.match(output, /Skipped: 1   Failed: 2   Updated: 1   New: 2/);
      assert(!output.includes('~ updated'));
      assert(output.indexOf('duplicate id') > output.indexOf('100% (6 out of 6)'));
      assert(requests > 0 && requests < 4);
    } finally { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); rmSync(dir, { recursive: true, force: true }); }
  });
  await t.test('An app that stops answering ends the run after three silent batches, with a summary', async () => {
    // Each batch retries for about twelve seconds. Without a stop, 200,000
    // items against an app that is down meant some three hours of failures.
    const dir = mkdtempSync(join(tmpdir(), 'sitemind-unreachable-'));
    let posts = 0;
    const server = http.createServer((req, res) => {
      if (req.method === 'GET') {
        res.setHeader('content-type', 'application/json');
        return res.end(JSON.stringify({ sources: [{ id: 'a', title: 'A', pages: 0 }] }));
      }
      // The app went away after the probe: no status line at all.
      posts++;
      req.socket.destroy();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const items = Array.from({ length: 40 }, (_, i) => ({ id: `I-${i}`, url: `https://example.test/${i}`, body: 'A valid document.' }));
    writeFileSync(join(dir, 'items.json'), JSON.stringify(items));
    try {
      let output = '';
      await assert.rejects(promisify(execFile)(process.execPath, [script, '--source', 'a', dir, '--url', base,
        '--token', 'test', '--yes', '--batch-size', '1', '--concurrency', '2'], { cwd: dir, timeout: 90_000 }), (err: unknown) => {
        output = (err as { stdout: string }).stdout;
        return (err as { code: number }).code === 1;
      });
      assert.match(output, /Stopped in \d+s/);
      assert.match(output, new RegExp(`App unreachable at ${base.replace(/[.]/g, '\\.')}: 3 batches in a row got no response`));
      // Three or four batches, four attempts each; never all forty.
      assert(posts <= 4 * 4, `${posts} requests`);
      const notSent = /(\d+) not sent/.exec(output);
      assert(notSent && Number(notSent[1]) >= 36, output);
    } finally { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); rmSync(dir, { recursive: true, force: true }); }
  });
});
