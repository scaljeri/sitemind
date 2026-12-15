import './isolate-fixture-env.mjs';
import http from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';

// Temporary data and a model stub only. Measures the pipeline, not GPU speed.
const count = Number(process.argv[2] ?? 200);
if (!Number.isInteger(count) || count < 20 || count > 20000) throw new Error('Choose 20–20000 items.');
const dir = mkdtempSync(join(tmpdir(), 'sitemind-upload-benchmark-'));
const files = join(dir, 'items'); mkdirSync(files);
for (let i = 0; i < count; i++) writeFileSync(join(files, `${String(i).padStart(6, '0')}.json`), JSON.stringify({
  id: String(i), url: `https://example.test/${i}`, title: `Page ${i}`, format: 'text',
  body: `Document ${i}. ` + 'Documentation for configuring plugins and workspace permissions. '.repeat(30),
}));
let embeds = 0, chunks = 0;
const model = http.createServer(async (req, res) => {
  let raw = ''; for await (const part of req) raw += part;
  res.setHeader('content-type', 'application/json');
  if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'bench' }] }));
  if (req.url !== '/v1/embeddings') { res.statusCode = 404; return res.end('{}'); }
  const input: string[] = JSON.parse(raw).input;
  embeds++; chunks += input.length;
  await delay(25);
  res.end(JSON.stringify({ data: input.map((_, index) => ({ index, embedding: new Array(1024).fill(1 / 32) })) }));
});
await new Promise<void>((resolve) => model.listen(0, '127.0.0.1', resolve));
const host = `http://127.0.0.1:${(model.address() as { port: number }).port}`;
const config = join(dir, 'config.json');
writeFileSync(config, JSON.stringify({ sources: [{ id: 'bench', title: 'Benchmark' }],
  dbPath: join(dir, 'index.db'), embed: { host, protocol: 'openai', model: 'bench' } }));
const cfg = await loadConfig(config);
const { app } = await createApp(cfg, 'benchmark');
let requests = 0;
app.addHook('onRequest', async (req) => { if (req.method === 'POST') { requests++; await delay(20); } });
const base = await app.listen({ host: '127.0.0.1', port: 0 });
const run = promisify(execFile);
try {
  for (const mode of ['serial-new', 'bulk-new', 'bulk-repeat']) {
    if (mode === 'bulk-new') {
      // Nieuwe identiteit, zodat beide nieuwe imports evenveel indexeerwerk doen.
      for (let i = 0; i < count; i++) writeFileSync(join(files, `${String(i).padStart(6, '0')}.json`), JSON.stringify({
        id: `bulk-${i}`, url: `https://example.test/bulk-${i}`, title: `Page ${i}`, format: 'text',
        body: `Document ${i}. ` + 'Documentation for configuring plugins and workspace permissions. '.repeat(30),
      }));
    }
    embeds = 0; chunks = 0; requests = 0;
    const start = performance.now();
    const result = await run(process.execPath, [new URL('./upload.js', import.meta.url).pathname,
      '--source', 'bench', files, '--url', base, '--token', 'benchmark', '--yes', '--quiet',
      ...(mode === 'serial-new' ? ['--batch-size', '1', '--concurrency', '1', '--no-check'] : [])], { cwd: dir });
    const ms = performance.now() - start;
    if (!result.stdout.includes(`${count} ${mode === 'bulk-repeat' ? 'skipped' : 'new'}`)) throw new Error(result.stdout);
    console.log(JSON.stringify({ mode, items: count, ms: Math.round(ms), itemsPerSecond: +(count * 1000 / ms).toFixed(1),
      requests, embeddingRequests: embeds, embeddedChunks: chunks, modelDelayMs: 25, requestDelayMs: 20 }));
  }
} finally {
  await app.close(); model.closeAllConnections();
  await new Promise<void>((resolve) => model.close(() => resolve()));
  rmSync(dir, { recursive: true, force: true });
}
