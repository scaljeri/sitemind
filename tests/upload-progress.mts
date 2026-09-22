import assert from 'node:assert/strict';
import vm from 'node:vm';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';

export async function testUploadProgress(check: (name: string, ok: boolean, detail?: string) => void) {
  console.log('\nVaste uploadvoortgang');
  const run = async (name: string, fn: () => void | Promise<void>) => {
    try { await fn(); check(name, true); }
    catch (err) { check(name, false, (err as Error).stack); }
  };
  const script = new URL('../scripts/upload.js', import.meta.url).pathname;
  const source = readFileSync(script, 'utf8');
  const reporting = source.slice(source.indexOf('/* ---------------- reporting'), source.indexOf('/* ---------------- main'));
  await run('TTY: balk en tellers blijven op vaste regels, ook bij verbose en smalle terminals', () => {
    const writes: string[] = [];
    let now = 1000;
    const stream = { isTTY: true, columns: 80, write: (text: string) => writes.push(text) };
    const context = vm.createContext({ process: { stdout: stream, env: {} }, Date });
    vm.runInContext(`${reporting}\nglobalThis.createProgress = progress;`, context);
    const display = context.createProgress(false, stream, () => now);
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
  await run('Quiet blijft stil en omgeleide output bevat geen cursorcodes', () => {
    const writes: string[] = [];
    const stream = { isTTY: false, columns: 80, write: (text: string) => writes.push(text) };
    const context = vm.createContext({ process: { stdout: stream, env: {} }, Date });
    vm.runInContext(`${reporting}\nglobalThis.createProgress = progress;`, context);
    const quiet = context.createProgress(true, stream);
    quiet.counting(0, 2); quiet.update(2, 2, { skipped: 0, failed: 0, updated: 0, new: 2 }); quiet.log('hidden'); quiet.finish();
    assert.equal(writes.length, 0);
    const normal = context.createProgress(false, stream);
    normal.update(2, 2, { skipped: 0, failed: 0, updated: 0, new: 2 }); normal.finish();
    assert.match(writes.join(''), /100% \(2 out of 2\)/);
    assert(!writes.join('').includes('\x1b'));
  });
  await run('Meerdere items per bestand en lokale fouten tellen exact mee; standaard geen losse itemregels', async () => {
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
        '--token', 'test', '--yes'], { timeout: 15000 }), (err: unknown) => {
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
}
