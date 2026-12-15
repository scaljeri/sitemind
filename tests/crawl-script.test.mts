import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { baseConfig, close, listen } from './helpers.mjs';
import { createApp } from '../src/app.js';
import { crawl, crawlHeaders, crawlSettings, decodeHtml, scopedUrl } from '../scripts/crawl.js';
import { sourceIdProblem } from '../scripts/run-settings.js';

test('Crawler settings prefer flags over the saved source record and validate both', () => {
  const saved = { startUrl: 'https://docs.test/guide/', title: 'Guide', maxPages: 20, timeout: 5 };
  assert.deepEqual(crawlSettings({ source: ' docs ' }, [], saved), {
    source: 'docs', title: 'Guide', startUrl: 'https://docs.test/guide/', maxPages: 20, timeout: 5 });
  assert.deepEqual(crawlSettings({ source: 'docs', title: 'New', 'max-pages': '3',
    timeout: '9' }, ['https://docs.test/v2/#x'], saved), {
    source: 'docs', title: 'New', startUrl: 'https://docs.test/v2/', maxPages: 3, timeout: 9 });
  assert.equal(crawlSettings({ source: 'docs' }, ['https://docs.test/']).maxPages, 500);
  assert.throws(() => crawlSettings({ source: 'docs' }, []), /No saved starting URL/);
  assert.throws(() => crawlSettings({}, ['https://docs.test/']), /--source/);
  assert.throws(() => crawlSettings({ source: 'docs' }, [], { ...saved, maxPages: 0 }), /max-pages/);
});

test('Crawler website credentials are optional and invalid tokens are never echoed', () => {
  assert.equal(crawlHeaders().authorization, undefined);
  assert.equal(crawlHeaders('  ').authorization, undefined);
  assert.equal(crawlHeaders(' website-token ').authorization, 'Bearer website-token');
  for (const token of ['secret with spaces', 'secret\r\nInjected: value', 'Bearer secret']) {
    assert.throws(() => crawlHeaders(token), (error: Error) => {
      assert.match(error.message, /CRAWL_TOKEN/);
      assert.doesNotMatch(error.message, /secret|Injected/);
      return true;
    });
  }
});

test('Crawler scope keeps query strings but excludes fragments, siblings and foreign origins', () => {
  const root = new URL('https://docs.example/guide/');
  assert.equal(scopedUrl('next?q=1#heading', root, root), 'https://docs.example/guide/next?q=1');
  for (const href of ['/guidebook/page', '/elsewhere', 'https://other.example/guide/', 'mailto:a@example.com', 'https://u:p@docs.example/guide/']) {
    assert.equal(scopedUrl(href, root, root), null);
  }
  // A start URL naming a file scopes to its directory; `/docs/index.html/` crawled one page.
  const file = new URL('https://docs.example/docs/index.html');
  assert.equal(scopedUrl('other.html', file, file), 'https://docs.example/docs/other.html');
  assert.equal(scopedUrl('/docs/sub/page', file, file), 'https://docs.example/docs/sub/page');
  assert.equal(scopedUrl('/elsewhere.html', file, file), null);
  // A last segment without a dot is still a directory.
  const bare = new URL('https://docs.example/guide');
  assert.equal(scopedUrl('/guide/next', bare, bare), 'https://docs.example/guide/next');
  assert.equal(scopedUrl('/guidebook', bare, bare), null);
});

test('Crawler decodes a page in its declared charset', () => {
  const latin1 = Buffer.from('<p>Caf\xe9 \x80</p>', 'latin1');
  assert.equal(decodeHtml(latin1, 'text/html; charset=windows-1252'), '<p>Café €</p>');
  assert.equal(decodeHtml(latin1, 'text/html; charset="ISO-8859-1"'), '<p>Café €</p>');
  const meta = Buffer.concat([Buffer.from('<meta charset="windows-1252"><p>'), Buffer.from('Caf\xe9', 'latin1')]);
  assert.match(decodeHtml(meta, 'text/html'), /Café/);
  const equiv = Buffer.concat([Buffer.from('<meta http-equiv="Content-Type" content="text/html; charset=iso-8859-1"><p>'),
    Buffer.from('Caf\xe9', 'latin1')]);
  assert.match(decodeHtml(equiv, 'text/html'), /Café/);
  // An unknown label falls back to UTF-8 instead of failing the page.
  assert.equal(decodeHtml(Buffer.from('<p>Café</p>'), 'text/html; charset=x-made-up'), '<p>Café</p>');
  assert.equal(decodeHtml(Buffer.from('\ufeff<p>Café</p>'), 'text/html; charset=windows-1252'), '<p>Café</p>');
  assert.equal(decodeHtml(Buffer.from('<p>Café</p>')), '<p>Café</p>');
});

test('Source ID prompts apply the app\'s ID rule', () => {
  assert.equal(sourceIdProblem('docs.v2_x-1'), undefined);
  for (const id of ['my docs', 'docs/x', 'café', '.', '..', 'x'.repeat(129)]) assert.ok(sourceIdProblem(id), id);
});

test('Crawler uploads recursive HTML with stable IDs and separates website and API tokens', async (t) => {
  const requests: string[] = [];
  const items: { id: string; url: string; format: string; body: string }[] = [];
  let base = '';
  let failUpload = false;
  let denyToken = false;
  let denyRegistration = false;
  let siteAuthorization: string | undefined;
  let localRedirect = false;
  const registrations: { id: string; title: string; url: string }[] = [];
  const source = http.createServer((req, res) => {
    assert.equal(req.headers.authorization, siteAuthorization);
    requests.push(req.url!);
    res.setHeader('content-type', 'text/html');
    if (req.url === '/guide/') return res.end('<h1>Start</h1><a href="next?q=1#x">Next</a><a href="next?q=1#y">Duplicate</a><a href="/guidebook/">Outside</a><a href="asset.pdf">PDF</a><a href="redirect">Redirect</a>');
    if (req.url === '/guide/next?q=1') return res.end('<base href="http://["><h1>Next</h1><a href="/guide/">Back</a>');
    if (req.url === '/guide/redirect') {
      res.writeHead(302, { location: localRedirect ? 'next?q=1' : `${base}/private` });
      return res.end();
    }
    if (req.url === '/guide/fail') {
      res.statusCode = 500;
      return res.end('Source failed');
    }
    if (req.url === '/guide/denied') {
      res.statusCode = 401;
      return res.end('Unauthorized');
    }
    if (req.url === '/guide/large') return res.end('x'.repeat(1000));
    if (req.url === '/guide/slow') {
      res.write('<h1>Never finishes</h1>');
      return;
    }
    if (req.url === '/guide/download') {
      res.setHeader('content-type', 'application/pdf');
      return res.end('Not HTML');
    }
    res.statusCode = 404;
    res.end('Missing');
  });

  const api = http.createServer(async (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer test-token');
    res.setHeader('content-type', 'application/json');
    if (denyToken) {
      res.statusCode = 401;
      return res.end('{"message":"Invalid token"}');
    }
    if (req.url === '/api/upload') {
      if (req.method === 'POST') {
        let raw = '';
        for await (const chunk of req) raw += chunk;
        if (denyRegistration) {
          res.statusCode = 400;
          return res.end('{"message":"Invalid source metadata"}');
        }
        const source = JSON.parse(raw);
        registrations.push(source);
        res.statusCode = 201;
        return res.end(JSON.stringify({ source, created: true }));
      }
      return res.end(JSON.stringify({ sources: [{ id: 'docs', title: 'Documentation' }] }));
    }
    assert.equal(req.url, '/api/upload/docs');
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const parsed = JSON.parse(raw);
    const batch = Array.isArray(parsed) ? parsed : [parsed];
    items.push(...batch);
    if (failUpload) {
      return res.end(JSON.stringify({ results: batch.map((item) => ({ id: item.id, status: 'failed', reason: 'No text left' })) }));
    }
    res.setHeader('content-type', 'application/x-ndjson');
    res.end(batch.map((item) => `${JSON.stringify({ type: 'item', id: item.id, status: 'new' })}\n`).join('') +
      `{"type":"summary","new":${batch.length},"failed":0}\n`);
  });
  const sourceBase = `http://127.0.0.1:${await listen(source)}`;
  base = `http://127.0.0.1:${await listen(api)}`;
  const options = { startUrl: `${sourceBase}/guide/`, source: 'docs', base, token: 'test-token', timeoutMs: 1000 };
  const log = () => {};
  try {
    await t.test('follows in-scope links once, uploads HTML and blocks foreign redirects', async () => {
      const result = await crawl(options, log);
      assert.equal(result.new, 2);
      assert.equal(result.failed, 0);
      assert.equal(result.limited, false);
      assert.deepEqual(requests, ['/guide/', '/guide/next?q=1', '/guide/redirect']);
      assert.equal(items.length, 2);
      assert.equal(items[0]!.format, 'html');
      assert.match(items[0]!.body, /<h1>Start/);
      const ids = items.map((item) => item.id);
      await crawl(options, log);
      assert.deepEqual(items.slice(2).map((item) => item.id), ids);
    });
    await t.test('keeps the website token on scoped pages and redirects, separate from the API token', async () => {
      siteAuthorization = 'Bearer website-only-secret';
      try {
        for (const redirect of [true, false]) {
          localRedirect = redirect;
          const result = await crawl({ ...options, siteToken: 'website-only-secret' }, log);
          assert.equal(result.new, 2);
          assert.equal(result.failed, 0);
        }
        assert.doesNotMatch(JSON.stringify({ registrations, items }), /website-only-secret/);
      } finally {
        siteAuthorization = undefined;
        localRedirect = false;
      }
    });
    await t.test('validates token and registration failures before fetching any pages', async () => {
      const before = requests.length;
      denyRegistration = true;
      await assert.rejects(crawl({ ...options, source: 'unknown' }, log), /Invalid source metadata/);
      denyRegistration = false;
      denyToken = true;
      await assert.rejects(crawl(options, log), /401|token/i);
      denyToken = false;
      assert.equal(requests.length, before);
    });
    await t.test('registers new source metadata before uploading', async () => {
      // Stop after registration: the fake upload handler accepts only "docs".
      const previous = requests.length;
      const empty = await crawl({ ...options, source: 'new-docs', sourceTitle: 'New docs',
        startUrl: `${sourceBase}/guide/download` }, log);
      assert.equal(empty.skipped, 1);
      assert.equal(requests.length, previous + 1);
      assert.deepEqual(registrations.at(-1), { id: 'new-docs', title: 'New docs', url: `${sourceBase}/guide/download` });
    });
    await t.test('reports a crawl limit rather than silently claiming full coverage', async () => {
      const result = await crawl({ ...options, maxPages: 1 }, log);
      assert.equal(result.limited, true);
      assert.equal(result.new, 1);
    });
    await t.test('a refused website token names the setting without printing the credential', async () => {
      const messages: string[] = [];
      siteAuthorization = 'Bearer website-only-secret';
      try {
        const result = await crawl({ ...options, startUrl: `${sourceBase}/guide/denied`,
          siteToken: 'website-only-secret' }, message => messages.push(message));
        assert.equal(result.failed, 1);
        assert.match(messages.join('\n'), /HTTP 401.*CRAWL_TOKEN/);
        assert.doesNotMatch(messages.join('\n'), /website-only-secret/);
      } finally {
        siteAuthorization = undefined;
      }
    });
    await t.test('reports failed fetches, oversized pages, idle bodies and non-HTML responses', async () => {
      for (const path of ['fail', 'large', 'slow']) {
        const result = await crawl({ ...options, startUrl: `${sourceBase}/guide/${path}`, timeoutMs: 200, maxBytes: 512 }, log);
        assert.equal(result.failed, 1, path);
      }
      const skipped = await crawl({ ...options, startUrl: `${sourceBase}/guide/download` }, log);
      assert.equal(skipped.skipped, 1);
      assert.equal(skipped.new, 0);
    });
    await t.test('a failed page is one failure, and the crawl goes on', async () => {
      // One broken item is one `failed`, not the end of the crawl.
      failUpload = true;
      const messages: string[] = [];
      const before = requests.length;
      const result = await crawl(options, (message) => messages.push(message));
      assert.equal(result.failed, 2);
      assert.equal(result.new, 0);
      assert.deepEqual(requests.slice(before), ['/guide/', '/guide/next?q=1', '/guide/redirect']);
      assert.match(messages.join('\n'), /failed .*No text left/);
      failUpload = false;
    });
    await t.test('a refused upload token ends the crawl', async () => {
      let calls = 0;
      const refusing = http.createServer(async (req, res) => {
        res.setHeader('content-type', 'application/json');
        if (req.url === '/api/upload') return res.end(JSON.stringify({ sources: [{ id: 'docs', title: 'Docs' }] }));
        calls++;
        for await (const _ of req) { /* drain */ }
        res.statusCode = 401;
        res.end('{"message":"Invalid token"}');
      });
      const refusingBase = `http://127.0.0.1:${await listen(refusing)}`;
      try {
        await assert.rejects(crawl({ ...options, base: refusingBase, batchSize: 1, concurrency: 1 }, log),
          /refused the upload.*Invalid token.*SITEMIND_ACCESS_TOKEN/);
        assert.equal(calls, 1);
      } finally {
        await close(refusing);
      }
    });
  } finally {
    await close(source);
    await close(api);
  }
});

test('Crawler stores real pages through the SiteMind API and skips an unchanged rerun', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-crawl-api-'));
  const cfg = await baseConfig();
  cfg.dbPath = join(dir, 'index.db');
  cfg.embed = null;
  cfg.sources = [];
  const { app, store } = await createApp(cfg, 'crawl-test-token');
  const source = http.createServer((req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(req.url === '/' ?
      '<main><h1>Documentation</h1><p>Instructions for using the documentation.</p><a href="/setup">Setup</a></main>' :
      '<main><h1>Setup</h1><h2>Installation</h2><p>Run the installation command to start the application.</p></main>');
  });
  try {
    const startUrl = `http://127.0.0.1:${await listen(source)}/`;
    const base = await app.listen({ port: 0, host: '127.0.0.1' });
    const options = { startUrl, base, source: 'docs', sourceTitle: 'Documentation', token: 'crawl-test-token' };
    const first = await crawl(options, () => {});
    assert.equal(first.new, 2);
    assert.equal(store.countPages('docs'), 2);
    assert.deepEqual(store.sources(), [{ id: 'docs', title: 'Documentation', url: startUrl }]);
    const second = await crawl(options, () => {});
    assert.equal(second.skipped, 2);
    assert.equal(second.new, 0);
    assert.equal(store.countPages('docs'), 2);
  } finally {
    await close(source);
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Crawler CLI reads separate website and API tokens from .env without leaking either', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-crawl-'));
  let siteAuthorization: string | undefined;
  let followPage = false;
  let failUploadAfter: number | undefined;
  let uploads = 0;
  let stallUploads = false;
  let stalled = 0;
  const source = http.createServer((req, res) => {
    siteAuthorization = req.headers.authorization;
    res.setHeader('content-type', 'text/html');
    res.end('<h1>Example</h1><p>A public page.</p>' + (followPage ? '<a href="/second">Second</a>' : ''));
  });
  let authorized = false;
  const api = http.createServer(async (req, res) => {
    authorized = req.headers.authorization === 'Bearer from-env';
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/upload') return res.end('{"sources":[{"id":"docs"},{"id":"other"}]}');
    let raw = '';
    for await (const part of req) raw += part;
    if (stallUploads) { stalled++; return; }
    const parsed = JSON.parse(raw);
    res.end(JSON.stringify({ results: (Array.isArray(parsed) ? parsed : [parsed]).map((item: { id: string }) => {
      uploads++;
      return { id: item.id, status: failUploadAfter !== undefined && uploads > failUploadAfter ? 'failed' : 'new' };
    }) }));
  });
  const sourceUrl = `http://127.0.0.1:${await listen(source)}/`;
  const base = `http://127.0.0.1:${await listen(api)}`;
  const script = new URL('../scripts/crawl.js', import.meta.url).pathname;
  const run = (args: string[], env: Record<string, string> = {}) => new Promise<{ code: number; output: string }>((resolve) => {
    execFile(process.execPath, [script, ...args], {
      cwd: dir, timeout: 10_000,
      env: { ...process.env, SITEMIND_ACCESS_TOKEN: undefined, SITEMIND_URL: undefined,
        CRAWL_TOKEN: undefined, ...env },
    }, (error, stdout, stderr) => resolve({ code: error ? 1 : 0, output: stdout + stderr }));
  });
  try {
    writeFileSync(join(dir, '.env'), `SITEMIND_ACCESS_TOKEN=from-env\nSITEMIND_URL=${base}\n`);
    const result = await run(['--source', 'docs', sourceUrl]);
    assert.equal(result.code, 0, result.output);
    assert.equal(authorized, true);
    assert.equal(siteAuthorization, undefined);
    assert.match(result.output, /1 new/);
    assert.doesNotMatch(result.output, /from-env/);
    const statsFile = join(dir, '.crawl.json');
    const firstRecord = JSON.parse(readFileSync(statsFile, 'utf8')).sources.docs;
    assert.equal(firstRecord.startUrl, sourceUrl);
    assert.equal(firstRecord.title, 'docs');
    assert.equal(firstRecord.maxPages, 500);
    assert.equal(JSON.parse(readFileSync(statsFile, 'utf8')).url, undefined, 'no --url, no saved default');
    const firstStats = firstRecord.lastRun;
    assert.equal(firstStats.status, 'completed');
    assert.equal(firstStats.new, 1);
    assert.equal(firstStats.failed, 0);
    assert.equal(firstStats.limited, false);
    assert.ok(Date.parse(firstStats.finishedAt) >= Date.parse(firstStats.startedAt));
    assert.ok(firstStats.durationMs >= 0);
    const other = await run(['--source', 'other', sourceUrl]);
    assert.equal(other.code, 0, other.output);
    const otherStats = JSON.parse(readFileSync(statsFile, 'utf8')).sources.other;
    writeFileSync(join(dir, '.env'),
      `SITEMIND_ACCESS_TOKEN=from-env\nSITEMIND_URL=${base}\nCRAWL_TOKEN=website-from-env\n`);
    const authenticated = await run(['--source', 'docs', sourceUrl]);
    assert.equal(authenticated.code, 0, authenticated.output);
    assert.equal(authorized, true);
    assert.equal(siteAuthorization, 'Bearer website-from-env');
    assert.doesNotMatch(authenticated.output, /from-env/);
    const overridden = await run(['--source', 'docs', sourceUrl], { CRAWL_TOKEN: 'website-override' });
    assert.equal(overridden.code, 0, overridden.output);
    assert.equal(siteAuthorization, 'Bearer website-override');
    assert.doesNotMatch(overridden.output, /website-override/);
    const latest = JSON.parse(readFileSync(statsFile, 'utf8'));
    assert.equal(latest.sources.docs.lastRun.new, 1, 'counts are replaced, not accumulated');
    assert.deepEqual(latest.sources.other, otherStats);
    assert.doesNotMatch(readFileSync(statsFile, 'utf8'), /from-env|website-override|A public page/);
    followPage = true;
    failUploadAfter = 1;
    uploads = 0;
    const partial = await run(['--source', 'docs', sourceUrl]);
    assert.equal(partial.code, 1, partial.output);
    const partialStats = JSON.parse(readFileSync(statsFile, 'utf8')).sources.docs.lastRun;
    assert.equal(partialStats.status, 'failed');
    assert.equal(partialStats.new, 1);
    assert.equal(partialStats.failed, 1);
    failUploadAfter = undefined;
    const limited = await run(['--source', 'docs', '--max-pages', '1', sourceUrl]);
    assert.equal(limited.code, 1, limited.output);
    const limitedStats = JSON.parse(readFileSync(statsFile, 'utf8')).sources.docs.lastRun;
    assert.equal(limitedStats.status, 'limited');
    assert.equal(limitedStats.limited, true);
    assert.equal(limitedStats.new, 1);
    followPage = false;
    const badToken = await run(['--source', 'docs', sourceUrl], { CRAWL_TOKEN: 'private invalid-token' });
    assert.equal(badToken.code, 1);
    assert.match(badToken.output, /CRAWL_TOKEN/);
    assert.doesNotMatch(badToken.output, /private invalid-token/);
    const invalid = await run(['--source', 'docs', sourceUrl, '--max-pages', '0']);
    assert.equal(invalid.code, 1);
    assert.match(invalid.output, /max-pages/);
    const saved = await run(['--source', 'docs', '--max-pages', '500']);
    assert.equal(saved.code, 0, saved.output);
    assert.match(saved.output, /1 new/, 'only --source reuses the saved starting URL');
    writeFileSync(join(dir, '.env'), 'SITEMIND_ACCESS_TOKEN=from-env\nSITEMIND_URL=http://127.0.0.1:9\n');
    const explicit = await run(['--source', 'docs', '--url', `${base}/`]);
    assert.equal(explicit.code, 0, explicit.output);
    assert.equal(JSON.parse(readFileSync(statsFile, 'utf8')).url, base, '--url is saved as the default');
    const remembered = await run(['--source', 'docs']);
    assert.equal(remembered.code, 0, `the saved url beats SITEMIND_URL: ${remembered.output}`);
    const unknown = await run(['--source', 'nowhere']);
    assert.equal(unknown.code, 1);
    assert.match(unknown.output, /No saved starting URL for source "nowhere".*run without arguments/s);
    const noTerminal = await run([]);
    assert.equal(noTerminal.code, 1);
    assert.match(noTerminal.output, /No terminal to ask/);
    writeFileSync(join(dir, '.env'), `SITEMIND_ACCESS_TOKEN=from-env\nSITEMIND_URL=${base}\n`);
    const stats = JSON.parse(readFileSync(statsFile, 'utf8'));
    writeFileSync(statsFile, JSON.stringify({ ...stats.sources, other: { url: sourceUrl, new: 1, status: 'completed' } }));
    const legacy = await run(['--source', 'other']);
    assert.equal(legacy.code, 0, legacy.output);
    assert.equal(JSON.parse(readFileSync(statsFile, 'utf8')).sources.docs.startUrl, sourceUrl,
      'a file without a sources key is read as the sources');
    const migrated = JSON.parse(readFileSync(statsFile, 'utf8')).sources.other;
    assert.equal(migrated.startUrl, sourceUrl, 'a statistics-only record still names its starting URL');
    assert.equal(migrated.status, undefined);
    assert.equal(migrated.lastRun.status, 'completed');

    // SIGTERM while an upload is in flight: a summary, exit 128 + 15, and the
    // run saved as interrupted.
    stallUploads = true;
    const child = spawn(process.execPath, [script, '--source', 'docs', sourceUrl], {
      cwd: dir, env: { ...process.env, SITEMIND_ACCESS_TOKEN: undefined, SITEMIND_URL: undefined, CRAWL_TOKEN: undefined },
    });
    let output = '';
    child.stdout.on('data', (data) => { output += data; });
    child.stderr.on('data', (data) => { output += data; });
    const exited = new Promise<number | null>((resolve) => child.on('close', (code) => resolve(code)));
    for (let i = 0; i < 200 && !stalled; i++) await new Promise((resolve) => setTimeout(resolve, 25));
    assert.ok(stalled, output);
    child.kill('SIGTERM');
    assert.equal(await exited, 143, output);
    assert.match(output, /Interrupted: 0 new/);
    assert.match(output, /1 in flight/);
    assert.equal(JSON.parse(readFileSync(statsFile, 'utf8')).sources.docs.lastRun.status, 'interrupted');
    assert.equal(existsSync(join(dir, '.crawl.json.lock')), false);
  } finally {
    await close(source);
    await close(api);
    rmSync(dir, { recursive: true, force: true });
  }
});
