/**
 * Unit tests for `scripts/upload.js`.
 *
 * The process tests (`upload-script*.test.mts`) run the script against a fake
 * app and exercise the whole chain, never a single decision: a bug in
 * `retryDelay` or in the bound of `--batch-size` did not surface there. This
 * file imports the script — it only calls `main()` when it is the entry point
 * itself — and tests those decisions one by one. That the script imports
 * nothing from `src/` is checked elsewhere.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, renameSync, utimesSync, statSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  BatchUploader, UNREACHABLE_AFTER, collectFiles, describeNetworkError, fingerprint, formatDuration, newSeen, normalizeBase,
  parseArgs, parseJsonItems, pickSource, probeError, progress, reachability, report, retryDelay,
  snapshotDue, validate, mayRetry, RETRIES, errorText, parseLastUpdated, recoveredStatus, slices,
  interruptLine, timeoutHint, idleDeadline, Survey, VERDICT, verdictOf, existedOf, isNeeded, fileAction,
  fileStamp, replayFile, readOneFile, countItems, textItems, readSmallFile, registerSource, probeUpload,
} from '../scripts/upload.js';
import http from 'node:http';
import { close, listen } from './helpers.mjs';

/** A stream that remembers what was written to it, instead of a terminal. */
function fakeStream(options: { isTTY?: boolean; columns?: number } = {}) {
  const pieces: string[] = [];
  return {
    isTTY: options.isTTY ?? false,
    columns: options.columns ?? 80,
    write(text: string) { pieces.push(text); return true; },
    text: () => pieces.join(''),
    /** Only the written blocks, without the bare cursor codes in between. */
    blocks: () => pieces.filter((part) => !/^[\r\n\x1b[0-9;A-Za-z]*$/.test(part)),
  };
}

const valid = () => ({ id: 'a1', url: 'https://example.test/a', body: 'Content that is there.' });

test('Unit — scripts/upload.js', async (t) => {
  await t.test('importing the script does not load .env; only main() does', async () => {
    // pipeline.test.mts imports it, and the developer's .env (model hosts)
    // then turned every config fixture of that process into an error.
    const dir = mkdtempSync(join(tmpdir(), 'sitemind-dotenv-'));
    try {
      writeFileSync(join(dir, '.env'), 'SITEMIND_DOTENV_PROBE=loaded\n');
      const script = `await import(${JSON.stringify(new URL('../scripts/upload.js', import.meta.url).href)});
        console.log(process.env.SITEMIND_DOTENV_PROBE ?? 'absent');`;
      const env = { ...process.env };
      delete env.SITEMIND_DOTENV_PROBE;
      const stdout = await new Promise<string>((resolve, reject) => execFile(process.execPath,
        ['--input-type=module', '-e', script], { cwd: dir, env, timeout: 20_000 },
        (err, out) => (err ? reject(err) : resolve(out))));
      assert.equal(stdout.trim(), 'absent');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });


  await t.test('describeNetworkError: names the cause that "fetch failed" hides', async () => {
    // The app listened on 4190 and the script said only "fetch failed": that
    // port is on fetch's blocked-port list, which curl does not have.
    const blocked = await fetch('http://127.0.0.1:4190/').catch((err: Error) => err);
    assert(blocked instanceof Error);
    assert.match(describeNetworkError(blocked), /fetch failed \(bad port: .*another port\)/);
    const refused = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) });
    assert.equal(describeNetworkError(refused), 'fetch failed (ECONNREFUSED)');
    const internalCa = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('self-signed certificate in certificate chain'), { code: 'SELF_SIGNED_CERT_IN_CHAIN' }) });
    assert.match(describeNetworkError(internalCa), /SELF_SIGNED_CERT_IN_CHAIN: .*--ca <ca.pem>.*NODE_USE_SYSTEM_CA=1.*NODE_EXTRA_CA_CERTS/);
    assert.equal(describeNetworkError(new Error('plain')), 'plain');
  });

  /* ---------------- parseArgs ---------------- */

  await t.test('parseArgs: the defaults are fixed', () => {
    const args = parseArgs([]);
    assert.deepEqual(args.paths, []);
    assert.equal(args.batchSize, 50);
    assert.equal(args.concurrency, 4);
    assert.equal(args.batchBytes, 1048576);
    assert.equal(args.check, true);
    assert.equal(args.force, false);
    assert.equal(args.dryRun, false);
    assert.equal(args.concurrencyExplicit, undefined);
  });

  await t.test('parseArgs: flags and a single path', () => {
    const args = parseArgs(['--source', 'jira', './export', '--force', '--dry-run', '--no-check', '-y', '-v']);
    assert.equal(args.source, 'jira');
    assert.deepEqual(args.paths, ['./export']);
    assert.equal(args.force, true);
    assert.equal(args.dryRun, true);
    assert.equal(args.check, false);
    assert.equal(args.yes, true);
    assert.equal(args.verbose, true);
  });

  await t.test('parseArgs: --help is a result, not a process.exit', () => {
    // This used to be `process.exit(0)`, and then the parser cannot be tested
    // and it terminates the process of whoever imports it.
    const args = parseArgs(['--source', 'jira', '--help', '--nonsense']);
    assert.equal(args.help, true);
    assert.equal(args.source, 'jira');
  });

  await t.test('parseArgs: --title is trimmed and may not be empty', () => {
    assert.equal(parseArgs(['--source', 'wiki', '--title', '  Team wiki ']).title, 'Team wiki');
    assert.throws(() => parseArgs(['--title', '  ']), /--title expects a non-empty title/);
  });

  await t.test('parseArgs: an explicit --concurrency later wins over the server', () => {
    assert.equal(parseArgs(['--concurrency', '8']).concurrencyExplicit, true);
    assert.equal(parseArgs([]).concurrencyExplicit, undefined);
  });

  await t.test('parseArgs: numbers are bounded and not silently truncated', () => {
    for (const argv of [['--batch-size', '0'], ['--batch-size', '1001'], ['--batch-size', '1.5'],
      ['--batch-size', 'many'], ['--concurrency', '33'], ['--concurrency', '0'], ['--batch-bytes', '0']]) {
      assert.throws(() => parseArgs(argv), /expects an integer from 1 to/, argv.join(' '));
    }
    assert.equal(parseArgs(['--batch-size', '1000']).batchSize, 1000);
    assert.equal(parseArgs(['--concurrency', '32']).concurrency, 32);
  });

  await t.test('parseArgs: --timeout is in seconds and becomes milliseconds', () => {
    assert.equal(parseArgs(['--timeout', '5']).timeoutMs, 5000);
    assert.equal(parseArgs(['--timeout', '0.5']).timeoutMs, 500);
    assert.throws(() => parseArgs(['--timeout', '0']), /number of seconds/);
    assert.throws(() => parseArgs(['--timeout', '-1']), /number of seconds/);
    assert.throws(() => parseArgs(['--timeout', 'long']), /number of seconds/);
  });

  await t.test('parseArgs: --format knows exactly three values', () => {
    for (const f of ['text', 'markdown', 'html']) assert.equal(parseArgs(['--format', f]).format, f);
    assert.throws(() => parseArgs(['--format', 'json']), /must be one of text, markdown, html/);
  });

  await t.test('parseArgs: rejects what cannot be right', () => {
    assert.throws(() => parseArgs(['--source']), /--source expects a value/);
    assert.throws(() => parseArgs(['./a', './b']), /Give one file or one folder, not 2/);
    assert.throws(() => parseArgs(['--verbose', '--quiet']), /contradict/);
    assert.throws(() => parseArgs(['--doesnotexist']), /Unknown option --doesnotexist/);
    // A path starting with a dash is a typo, not a file name.
    assert.throws(() => parseArgs(['-x']), /Unknown option/);
  });

  /* ---------------- validate ---------------- */

  await t.test('validate: a complete item is fine', () => {
    assert.equal(validate(valid()), null);
    assert.equal(validate({ ...valid(), title: 'Title', format: 'markdown', lastUpdated: '2026-03-11T09:14:00Z' }), null);
    assert.equal(validate({ ...valid(), lastUpdated: null }), null);
    // An unknown field is not an error: the provider may know more than the app.
    assert.equal(validate({ ...valid(), labels: ['a'], project: { key: 'X' } }), null);
  });

  await t.test('validate: id and url and body are required', () => {
    assert.match(validate({ ...valid(), id: undefined })!, /"id" is missing/);
    assert.match(validate({ ...valid(), id: '   ' })!, /"id" is missing/);
    assert.match(validate({ ...valid(), id: 7 })!, /"id" is missing/);
    assert.match(validate({ ...valid(), url: undefined })!, /"url" is missing/);
    assert.match(validate({ ...valid(), body: undefined })!, /"body" is missing or empty/);
    assert.match(validate({ ...valid(), body: '   ' })!, /"body" is missing or empty/);
  });

  await t.test('validate: not an object gets a message of its own', () => {
    assert.match(validate(null)!, /not an object \(got: object\)/);
    assert.match(validate([valid()])!, /not an object \(got: an array\)/);
    assert.match(validate('text')!, /not an object \(got: string\)/);
  });

  await t.test('validate: the url denylist rejects what a browser would execute', () => {
    for (const url of ['javascript:alert(1)', 'data:text/html,<p>', 'vbscript:msgbox', 'blob:https://x/y']) {
      assert.match(validate({ ...valid(), url })!, /a browser would execute/, url);
    }
  });

  await t.test('validate: a custom scheme is a perfectly good link', () => {
    // A denylist and no http allowlist: a second brain addresses its notes with
    // obsidian:// and you would otherwise shut that source out.
    for (const url of ['obsidian://open?vault=work&file=Note', 'file:///Users/x/a.md', 'ftp://host/a']) {
      assert.equal(validate({ ...valid(), url }), null, url);
    }
    assert.match(validate({ ...valid(), url: '/path/without/scheme' })!, /is not absolute/);
  });

  await t.test('validate: the old html field is rejected by name', () => {
    // "field body is missing" would send you looking for a typo in a file that
    // simply predates that change.
    const error = validate({ id: 'a', url: 'https://x.test/a', html: '<p>hi</p>' })!;
    assert.match(error, /field "html" no longer exists/);
    // With body present, html is just an unknown field.
    assert.equal(validate({ ...valid(), html: '<p>old</p>' }), null);
  });

  await t.test('validate: title, format and lastUpdated are checked', () => {
    assert.match(validate({ ...valid(), title: 7 })!, /"title" must be a string/);
    assert.match(validate({ ...valid(), format: 'json' })!, /must be "text", "markdown" or "html"/);
    assert.match(validate({ ...valid(), lastUpdated: 'yesterday' })!, /not a readable date/);
    // A number is milliseconds, zero included; only an unreadable string is an error.
    assert.equal(validate({ ...valid(), lastUpdated: 0 }), null);
  });

  /* ---------------- retryDelay ---------------- */

  await t.test('retryDelay: retry-after in seconds wins over the backoff', () => {
    const res = { headers: new Headers({ 'retry-after': '3' }) };
    const ms = retryDelay(res, 0);
    assert(ms >= 3000 && ms < 3100, String(ms));
  });

  await t.test('retryDelay: retry-after as an HTTP date works too', () => {
    const res = { headers: new Headers({ 'retry-after': new Date(Date.now() + 2000).toUTCString() }) };
    const ms = retryDelay(res, 0);
    assert(ms >= 1000 && ms < 3100, String(ms));
  });

  await t.test('retryDelay: without the header the attempt backoff counts', () => {
    const empty = { headers: new Headers() };
    for (const [attempt, base] of [[0, 1000], [1, 3000], [2, 8000]] as const) {
      const ms = retryDelay(empty, attempt);
      assert(ms >= base && ms < base + 100, `attempt ${attempt}: ${ms}`);
    }
    // No response (a connection error) is the same case.
    assert(retryDelay(undefined, 1) >= 3000);
  });

  await t.test('retryDelay: never negative and never over a minute', () => {
    const far = { headers: new Headers({ 'retry-after': '3600' }) };
    assert(retryDelay(far, 0) <= 60_100);
    // A date in the past is no reason to hammer: the backoff still counts.
    const past = { headers: new Headers({ 'retry-after': new Date(Date.now() - 60_000).toUTCString() }) };
    const ms = retryDelay(past, 0);
    assert(ms >= 1000 && ms < 1100, String(ms));
    // Nonsense in the header falls back to the backoff, not to NaN.
    const nonsense = { headers: new Headers({ 'retry-after': 'later' }) };
    assert(Number.isFinite(retryDelay(nonsense, 0)));
  });

  /* ---------------- fingerprint ---------------- */

  await t.test('fingerprint: covers body, title and format, and nothing else', () => {
    const base = { ...valid(), title: 'T', format: 'markdown' };
    assert.equal(fingerprint(base), fingerprint({ ...base }));
    // The url and the date do not determine the chunks, so they do not belong in it.
    assert.equal(fingerprint(base), fingerprint({ ...base, url: 'https://other.test/b', lastUpdated: '2020-01-01' }));
    for (const different of [{ body: 'Something else.' }, { title: 'Other title' }, { format: 'text' }]) {
      assert.notEqual(fingerprint(base), fingerprint({ ...base, ...different }), JSON.stringify(different));
    }
  });

  await t.test('fingerprint: missing and explicitly undefined are the same', () => {
    assert.equal(fingerprint({ body: 'x' }), fingerprint({ body: 'x', title: undefined, format: undefined }));
    // But an empty title is something else than no title.
    assert.notEqual(fingerprint({ body: 'x' }), fingerprint({ body: 'x', title: '' }));
  });

  await t.test('fingerprint: version 1 is part of the hash', () => {
    // The fingerprint is versioned; if the shape changes, the value should
    // change along with it and not silently stay the same. The app computes
    // the same value (`inputHash`), so it is pinned against the formula.
    const sha = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
    assert.equal(fingerprint({ body: 'x' }), sha([1, null, null, 'x']));
    assert.notEqual(fingerprint({ body: 'x' }), sha([null, null, 'x']));
    assert.equal(fingerprint({ body: 'x', title: 'T', format: 'markdown' }), sha([1, 'T', 'markdown', 'x']));
  });

  /* ---------------- formatDuration ---------------- */

  await t.test('formatDuration: leaves out empty units', () => {
    assert.equal(formatDuration(0), '0s');
    assert.equal(formatDuration(45), '45s');
    assert.equal(formatDuration(60), '1m0s');
    assert.equal(formatDuration(3600), '1h0s');
    assert.equal(formatDuration(3661), '1h1m1s');
    assert.equal(formatDuration(86_400), '1d0s');
    assert.equal(formatDuration(90_061), '1d1h1m1s');
  });

  /* ---------------- normalizeBase / pickSource / probeError ---------------- */

  await t.test('normalizeBase: strips slashes and whitespace', () => {
    assert.equal(normalizeBase('http://localhost:4173/'), 'http://localhost:4173');
    assert.equal(normalizeBase('http://localhost:4173///'), 'http://localhost:4173');
    assert.equal(normalizeBase('  http://x.test/path  '), 'http://x.test/path');
    assert.equal(normalizeBase('http://x.test'), 'http://x.test');
  });

  await t.test('normalizeBase: an address without a scheme is an error', () => {
    // `new URL('localhost:4173')` just parses — scheme `localhost:` — and that
    // is exactly the typo you make here. Without a protocol check it slipped
    // through and only the first request failed, with an unrecognizable error.
    assert.throws(() => normalizeBase('localhost:4173'), /include http:\/\/ or https:\/\//);
    assert.throws(() => normalizeBase('ftp://host/a'), /include http:\/\/ or https:\/\//);
    assert.throws(() => normalizeBase(''), /Not a valid address/);
    assert.throws(() => normalizeBase(undefined), /Not a valid address/);
    assert.equal(normalizeBase('https://sitemind.internal'), 'https://sitemind.internal');
  });

  await t.test('pickSource: a number from the list or an id, and nothing else', () => {
    const sources = [{ id: 'jira', title: 'Jira' }, { id: 'wiki', title: 'Wiki' }];
    assert.equal(pickSource('1', sources), 'jira');
    assert.equal(pickSource('2', sources), 'wiki');
    assert.equal(pickSource('wiki', sources), 'wiki');
    assert.equal(pickSource(' wiki ', sources), 'wiki');
    assert.equal(pickSource('3', sources), null);
    assert.equal(pickSource('0', sources), null);
    assert.equal(pickSource('', sources), null);
    assert.equal(pickSource('confluence', sources), null);
  });

  await t.test('probeError: 404 says what you can do about it', () => {
    assert.match(probeError(404)!, /SITEMIND_ACCESS_TOKEN unset on the app/);
    assert.equal(probeError(401), 'the token is not accepted');
    assert.equal(probeError(500), 'HTTP 500');
    assert.equal(probeError(200), null);
    assert.equal(probeError(204), null);
  });

  /* ---------------- report ---------------- */

  await t.test('report: the glyph belongs to the status and the file is named only on a failure', () => {
    const item = { id: 'PROJ-1', url: 'https://x.test/a' };
    assert.match(report('new', 'a.json', item, ''), /^ {3}\+ new {5}PROJ-1 {2}https:\/\/x\.test\/a$/);
    assert.match(report('updated', 'a.json', item, ''), /~ updated/);
    assert.match(report('skipped', 'a.json', item, ''), /= skipped/);
    const failedLine = report('failed', 'a.json#3', item, 'body is missing');
    assert.match(failedLine, /✗ failed/);
    assert.match(failedLine, /body is missing/);
    assert.match(failedLine, /in a\.json#3/);
    // A successful item does not name its file: that is noise in four thousand lines.
    assert.doesNotMatch(report('new', 'a.json', item, ''), /in a\.json/);
  });

  /* ---------------- progress ---------------- */

  await t.test('progress: --quiet writes nothing, not even on finish', () => {
    const stream = fakeStream();
    const bar = progress(true, stream, () => 0);
    bar.update(3, 10, { new: 1, updated: 1, skipped: 1, failed: 0 });
    bar.log('a line');
    bar.finish();
    assert.equal(stream.text(), '');
  });

  await t.test('progress: the bar shows the percentage, the counts and the four tallies', () => {
    let clock = 0;
    const stream = fakeStream();
    const bar = progress(false, stream, () => clock);
    bar.update(0, 200, { new: 0, updated: 0, skipped: 0, failed: 0 });
    clock += 5000;
    bar.update(50, 200, { new: 10, updated: 20, skipped: 15, failed: 5 });
    bar.finish();
    const output = stream.text();
    assert.match(output, /25% \(50 out of 200\)/);
    assert.match(output, /Skipped: {2}15/);
    assert.match(output, /Failed: {3}5/);
    assert.match(output, /Updated: {2}20/);
    assert.match(output, /New: {2}10/);
    assert.match(output, /items\/s/);
    assert.match(output, /ETA: ~/);
  });

  await t.test('progress: an unfinished upload is never rounded up to 100%', () => {
    const stream = fakeStream();
    const bar = progress(false, stream, () => 0);
    bar.update(199, 200, { new: 199, updated: 0, skipped: 0, failed: 0 });
    bar.finish();
    assert.match(stream.text(), /99% \(199 out of 200\)/);
    assert.doesNotMatch(stream.text(), /100%/);
  });

  await t.test('progress: an unknown total shows --% and a question mark', () => {
    // A FIFO is not opened up front, so its total is unknown.
    const stream = fakeStream();
    const bar = progress(false, stream, () => 0);
    bar.update(7, null, { new: 7, updated: 0, skipped: 0, failed: 0 });
    bar.finish();
    assert.match(stream.text(), /--% \(7 out of \?\)/);
    assert.match(stream.text(), /ETA: --/);
  });

  await t.test('progress: the counting phase names itself and counts files', () => {
    const stream = fakeStream();
    const bar = progress(false, stream, () => 0);
    bar.counting(2, 9);
    bar.finish();
    assert.match(stream.text(), /Counting items\.\.\./);
    assert.match(stream.text(), /\(2 out of 9 files\)/);
  });

  await t.test('progress: redirected output uses no cursor codes', () => {
    let clock = 0;
    const stream = fakeStream({ isTTY: false });
    const bar = progress(false, stream, () => clock);
    for (let i = 0; i <= 3; i++) { clock += 2000; bar.update(i, 3, { new: i, updated: 0, skipped: 0, failed: 0 }); }
    bar.log('   ~ updated  PROJ-1');
    bar.finish();
    // \x1b[2K and \x1b[1A would end up as junk in a log file.
    assert.doesNotMatch(stream.text(), /\x1b\[/);
    assert.match(stream.text(), /~ updated {2}PROJ-1/);
  });

  await t.test('progress: a terminal clears its previous lines before the next ones', () => {
    let clock = 0;
    const stream = fakeStream({ isTTY: true, columns: 80 });
    const bar = progress(false, stream, () => clock);
    bar.update(1, 10, { new: 1, updated: 0, skipped: 0, failed: 0 });
    clock += 1000;
    bar.update(2, 10, { new: 2, updated: 0, skipped: 0, failed: 0 });
    bar.finish();
    assert.match(stream.text(), /\x1b\[2K/);
    assert.match(stream.text(), /\x1b\[1A/);
  });

  await t.test('progress: a narrow terminal wraps without invisible line breaks', () => {
    const stream = fakeStream({ isTTY: true, columns: 12 });
    const bar = progress(false, stream, () => 0);
    bar.update(5, 10, { new: 5, updated: 0, skipped: 0, failed: 0 });
    bar.finish();
    // If the terminal wraps by itself, one line takes up two rows and the
    // number of `\x1b[1A` jumps no longer matches when clearing: the bar then
    // leaves a trail of old lines behind.
    const blocks = stream.blocks();
    assert(blocks.length > 0);
    for (const block of blocks) {
      for (const line of block.split('\n')) {
        assert(line.length <= 12, `${line.length} characters wide: ${JSON.stringify(line)}`);
      }
    }
  });

  /* ---------------- BatchUploader ---------------- */

  await t.test('BatchUploader: batches up to batchSize and sends the rest on finish', async () => {
    const batches: number[] = [];
    const uploader = new BatchUploader({ batchSize: 3, batchBytes: 1e9, concurrency: 4 },
      async (batch: unknown[]) => { batches.push(batch.length); });
    for (let i = 0; i < 7; i++) await uploader.add({ item: { id: String(i), body: 'x' } });
    await uploader.finish();
    assert.deepEqual(batches, [3, 3, 1]);
  });

  await t.test('BatchUploader: a large batch is cut on bytes and not only on count', async () => {
    const batches: number[] = [];
    const item = { id: 'a', body: 'x'.repeat(400) };
    const bytes = Buffer.byteLength(JSON.stringify(item));
    const uploader = new BatchUploader({ batchSize: 1000, batchBytes: bytes * 2 + 4, concurrency: 4 },
      async (batch: unknown[]) => { batches.push(batch.length); });
    for (let i = 0; i < 6; i++) await uploader.add({ item });
    await uploader.finish();
    assert(batches.length >= 3, `expected several batches, got ${JSON.stringify(batches)}`);
    assert(batches.every((n) => n <= 2), JSON.stringify(batches));
    assert.equal(batches.reduce((a, b) => a + b, 0), 6);
  });

  await t.test('BatchUploader: never more requests at once than concurrency', async () => {
    let active = 0, peak = 0;
    const uploader = new BatchUploader({ batchSize: 1, batchBytes: 1e9, concurrency: 2 }, async () => {
      active += 1; peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 5));
      active -= 1;
    });
    for (let i = 0; i < 12; i++) await uploader.add({ item: { id: String(i), body: 'x' } });
    await uploader.finish();
    assert.equal(peak, 2, `peak was ${peak}`);
    assert.equal(active, 0);
  });

  await t.test('BatchUploader: finish waits until everything has landed', async () => {
    let completed = 0;
    const uploader = new BatchUploader({ batchSize: 2, batchBytes: 1e9, concurrency: 2 }, async (batch: unknown[]) => {
      await new Promise((r) => setTimeout(r, 10));
      completed += batch.length;
    });
    for (let i = 0; i < 9; i++) await uploader.add({ item: { id: String(i), body: 'x' } });
    await uploader.finish();
    assert.equal(completed, 9);
  });

  await t.test('BatchUploader: a single item goes out too, without waiting for a timer', async () => {
    const batches: unknown[][] = [];
    const uploader = new BatchUploader({ batchSize: 50, batchBytes: 1e9, concurrency: 4 },
      async (batch: unknown[]) => { batches.push(batch); });
    await uploader.add({ item: { id: 'only', body: 'x' } });
    await uploader.finish();
    assert.equal(batches.length, 1);
    assert.equal(batches[0]!.length, 1);
  });

  /* ---------------- the property that keeps the script usable on its own ---------------- */

  /* ---------------- parseJsonItems: skipping through strings ---------------- */

  const frames = async (chunks: string[]) => {
    const out: { value: unknown; bytes: number }[] = [];
    for await (const frame of parseJsonItems(chunks)) out.push({ value: frame.value, bytes: frame.bytes });
    return out;
  };

  // Strings the scanner must not misread: escaped quotes and backslashes at
  // every position, brackets and commas inside strings, and strings as keys.
  const tricky = [
    '[{"a":"x\\"y","b":"\\\\","c":"\\\\\\"","d":"]},[{","e":["\\"]\\"",{"f":"\\\\\\\\"}]},"s\\\\"]',
    '{"body":"line\\nnext \\u0022quoted\\u0022 \\\\n not a newline","k\\"ey":{"n":[1,"2",{"3":"}"}]}}',
    '[ "é😀\\"" , {"x":""} , "" , "\\\\" ]',
    '["\\"","\\\\","\\/","\\b\\f\\n\\r\\t","\\ud83d\\ude00"]',
  ];

  await t.test('parseJsonItems: the string skip frames escapes and brackets inside strings exactly', async () => {
    for (const json of tricky) {
      const expected = JSON.parse(json);
      const values = (await frames([json])).map((f) => f.value);
      assert.deepEqual(values, Array.isArray(expected) ? expected : [expected], json);
    }
  });

  await t.test('parseJsonItems: a chunk boundary anywhere, also inside an escape or on a quote, changes nothing', async () => {
    // The skip jumps to the next quote or backslash within one chunk; a
    // boundary right after a backslash or right on a quote is where a jump
    // could land wrong.
    for (const json of tricky) {
      const expected = await frames([json]);
      for (let cut = 1; cut < json.length; cut++) {
        // Node's decoder never splits a surrogate pair; a string slice can, and
        // then each half counts as three bytes.
        if (/[\ud800-\udbff]/.test(json[cut - 1]!)) continue;
        assert.deepEqual(await frames([json.slice(0, cut), json.slice(cut)]), expected, `cut at ${cut}: ${json}`);
      }
      for (const size of [1, 2, 3]) {
        const points = [...json];
        const chunks = Array.from({ length: Math.ceil(points.length / size) }, (_, i) => points.slice(i * size, (i + 1) * size).join(''));
        assert.deepEqual(await frames(chunks), expected, `size ${size}: ${json}`);
      }
    }
  });

  await t.test('parseJsonItems: every frame carries the UTF-8 size of its own JSON text', async () => {
    const items = [{ id: 'é', body: '😀 "x"' }, { id: 'b', body: '' }];
    const json = `[${items.map((i) => JSON.stringify(i)).join(',')}]`;
    const got = await frames([json]);
    assert.deepEqual(got.map((f) => f.bytes), items.map((i) => Buffer.byteLength(JSON.stringify(i))));
  });

  for (const size of [0, 1024 * 1024]) {
    await t.test(`invalid UTF-8 rejects the entire regular file (${size ? 'streamed' : 'small'})`, async () => {
      const dir = mkdtempSync(join(tmpdir(), 'sitemind-encoding-'));
      try {
        const file = join(dir, 'items.json');
        const good = { id: 'ok', url: 'https://x.test/a', body: 'x'.repeat(size + 1) };
        writeFileSync(file, Buffer.concat([Buffer.from(`[${JSON.stringify(good)},{"id":"`),
          Buffer.from([0xe9]), Buffer.from('","url":"https://x.test/b","body":"ok"}]')]));
        const errors = new Map<string, string>();
        await countItems([file], new Set([file]), () => {}, errors);
        assert.match(errors.get(file) ?? '', /utf-?8/i);
      } finally { rmSync(dir, { recursive: true, force: true }); }
    });
  }

  /* ---------------- stopping when the app is gone ---------------- */

  await t.test('reachability: three batches in a row without any response stop the run', () => {
    const none = [{ noResponse: true }, { noResponse: true }];
    let verdict = { streak: 0, stop: false };
    for (let i = 1; i <= 2; i++) {
      verdict = reachability(verdict.streak, none);
      assert.deepEqual(verdict, { streak: i, stop: false });
    }
    assert.deepEqual(reachability(verdict.streak, none), { streak: 3, stop: true });
    assert.equal(UNREACHABLE_AFTER, 3);
  });

  await t.test('reachability: any answer resets the streak, an HTTP error included', () => {
    // A 500 or a timeout means the app is there; only silence counts.
    assert.deepEqual(reachability(2, [{ noResponse: true }, { status: 'failed', reason: 'HTTP 500' }]), { streak: 0, stop: false });
    assert.deepEqual(reachability(2, [{ status: 'failed', timedOut: true }]), { streak: 0, stop: false });
    assert.deepEqual(reachability(2, [{ status: 'new' }]), { streak: 0, stop: false });
  });

  await t.test('reachability: a batch cut short by Ctrl+C counts neither way', () => {
    assert.deepEqual(reachability(2, [{ interrupted: true }]), { streak: 2, stop: false });
    assert.deepEqual(reachability(1, []), { streak: 1, stop: false });
  });

  await t.test('BatchUploader: stop() drops what is waiting and takes nothing new', async () => {
    const batches: number[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const uploader = new BatchUploader({ batchSize: 2, batchBytes: 1e9, concurrency: 1 },
      async (batch: unknown[]) => { batches.push(batch.length); await gate; });
    await uploader.add({ item: { id: '1' } });
    await uploader.add({ item: { id: '2' } }); // first batch goes out and blocks
    await uploader.add({ item: { id: '3' } }); // waits in the buffer
    uploader.stop();
    await uploader.add({ item: { id: '4' } });
    release();
    await uploader.finish();
    assert.deepEqual(batches, [2]);
  });

  await t.test('BatchUploader: uses the scanner byte count instead of serialising again', async () => {
    const batches: number[] = [];
    const uploader = new BatchUploader({ batchSize: 1000, batchBytes: 1000, concurrency: 4 },
      async (batch: unknown[]) => { batches.push(batch.length); });
    // Tiny items that claim 400 bytes each: only the claim can split them.
    for (let i = 0; i < 6; i++) await uploader.add({ item: { id: String(i) }, bytes: 400 });
    await uploader.finish();
    assert(batches.every((n) => n <= 2), JSON.stringify(batches));
    assert.equal(batches.reduce((a, b) => a + b, 0), 6);
  });

  /* ---------------- redirected progress ---------------- */

  await t.test('snapshotDue: a terminal every 100 ms, redirected output every 10 s or every 5%', () => {
    const base = { completed: 0, lastCompleted: 0, total: 1000 };
    assert.equal(snapshotDue({ ...base, terminal: true, sinceMs: 99 }), false);
    assert.equal(snapshotDue({ ...base, terminal: true, sinceMs: 100 }), true);
    assert.equal(snapshotDue({ ...base, terminal: false, sinceMs: 1000 }), false);
    assert.equal(snapshotDue({ ...base, terminal: false, sinceMs: 9999 }), false);
    assert.equal(snapshotDue({ ...base, terminal: false, sinceMs: 10_000 }), true);
    assert.equal(snapshotDue({ terminal: false, sinceMs: 1, completed: 549, lastCompleted: 500, total: 1000 }), false);
    assert.equal(snapshotDue({ terminal: false, sinceMs: 1, completed: 550, lastCompleted: 500, total: 1000 }), true);
    // Without a known total only the clock counts.
    assert.equal(snapshotDue({ terminal: false, sinceMs: 1, completed: 5000, lastCompleted: 0, total: null }), false);
  });

  await t.test('progress: redirected output writes a line per 10 s or 5%, not one per second', () => {
    // Once a second made a log of 3,600 progress lines per hour of upload.
    let clock = 0;
    const stream = fakeStream({ isTTY: false });
    const bar = progress(false, stream, () => clock);
    for (let second = 0; second <= 120; second++) {
      clock = second * 1000;
      bar.update(second, 100_000, { new: second, updated: 0, skipped: 0, failed: 0 });
    }
    const snapshots = stream.text().split('\n').filter((line) => line.startsWith('[')).length;
    assert(snapshots >= 12 && snapshots <= 14, `${snapshots} snapshots in two minutes`);
    bar.finish();
    assert.match(stream.text().trimEnd().split('\n').slice(-3)[0]!, /\(120 out of 100000\)/);
  });

  await t.test('The script imports nothing from src/ and so stays copyable on its own', () => {
    const require = createRequire(import.meta.url);
    const source = require('node:fs').readFileSync(new URL('../scripts/upload.js', import.meta.url), 'utf8');
    const imports = [...source.matchAll(/^import .*? from ['"](.+?)['"];/gm)].map((m) => m[1]!);
    assert(imports.length > 0);
    for (const spec of imports) {
      assert(spec.startsWith('node:'), `scripts/upload.js imports ${spec}; only node: is allowed`);
    }
  });
  /* ---------------- the upload protocol: retries, dates, recovery, closing lines ---------------- */

  await t.test('retryDelay: Retry-After cannot shorten the backoff', () => {
    // The app always said 1; used instead of the backoff, three retries took
    // three seconds and a batch failed under exactly the load a 429 announces.
    const one = { headers: new Headers({ 'retry-after': '1' }) };
    const ms = retryDelay(one, 2);
    assert(ms >= 8000 && ms < 8100, String(ms));
    const zero = { headers: new Headers({ 'retry-after': '0' }) };
    assert(retryDelay(zero, 0) >= 1000);
  });

  await t.test('mayRetry: a busy app gets more patience than a failing one', () => {
    assert.equal(RETRIES.busy > RETRIES.failing, true);
    assert.equal(mayRetry(429, RETRIES.failing), true, 'a 429 still retries where a 5xx has given up');
    assert.equal(mayRetry(429, RETRIES.busy), false);
    assert.equal(mayRetry(503, RETRIES.failing - 1), true);
    assert.equal(mayRetry(503, RETRIES.failing), false);
    assert.equal(mayRetry(null, 0), true, 'no response at all');
    for (const status of [400, 401, 404, 413, 422]) assert.equal(mayRetry(status, 0), false, String(status));
    // The whole busy wait has to outlast a queue of CPU-embedded batches, not three seconds.
    let total = 0;
    for (let attempt = 0; mayRetry(429, attempt); attempt++) total += retryDelay(undefined, attempt);
    assert(total >= 3 * 60_000, `${total} ms of patience for a busy app`);
  });

  await t.test('errorText: reads the app\'s message, not only Fastify\'s error field', () => {
    assert.equal(errorText(400, { message: 'Expected at most 1000 fingerprints.', code: 'x' }), 'HTTP 400: Expected at most 1000 fingerprints.');
    assert.equal(errorText(404, { error: 'Unknown source "b".' }), 'HTTP 404: Unknown source "b".');
    assert.equal(errorText(500, null), 'HTTP 500: (no message)');
    assert.equal(errorText(500, { message: '' }), 'HTTP 500: (no message)');
  });

  await t.test('parseLastUpdated: a date-time without a zone is UTC, whatever the local zone', () => {
    assert.equal(parseLastUpdated('2026-09-01T10:00:00'), Date.UTC(2026, 8, 1, 10));
    assert.equal(parseLastUpdated('2026-09-01T10:00'), Date.UTC(2026, 8, 1, 10));
    assert.equal(parseLastUpdated('2026-09-01T10:00:00.250'), Date.UTC(2026, 8, 1, 10, 0, 0, 250));
    assert.equal(parseLastUpdated('2026-09-01 10:00:00'), Date.UTC(2026, 8, 1, 10));
    // With a zone, and a date without a time, nothing changes.
    assert.equal(parseLastUpdated('2026-09-01T10:00:00+02:00'), Date.UTC(2026, 8, 1, 8));
    assert.equal(parseLastUpdated('2026-09-01T10:00:00Z'), Date.UTC(2026, 8, 1, 10));
    assert.equal(parseLastUpdated('2026-09-01'), Date.UTC(2026, 8, 1));
    assert.equal(parseLastUpdated(1_788_000_000_000), 1_788_000_000_000);
    assert.equal(parseLastUpdated(null), null);
    assert.equal(parseLastUpdated(undefined), null);
    // Not ISO-8601: `null`, the same answer the app's parseIsoDate gives.
    assert.equal(parseLastUpdated('yesterday'), null);
    assert.equal(parseLastUpdated('Sep 7'), null);
  });

  await t.test('recoveredStatus: counted as what it was, or honestly as unknown', () => {
    assert.equal(recoveredStatus(false), 'new');
    assert.equal(recoveredStatus(true), 'updated');
    assert.equal(recoveredStatus(undefined), 'recovered');
  });

  await t.test('slices: a check buffer goes out in upload-sized pieces, in order', () => {
    const entries = Array.from({ length: 7 }, (_, i) => ({ item: { id: String(i) }, bytes: 10 }));
    assert.deepEqual(slices(entries, 3, 1e9).map((s) => s.map((e) => e.item.id)), [['0', '1', '2'], ['3', '4', '5'], ['6']]);
    // Bytes cut too, and an item larger than the limit still goes, alone.
    assert.deepEqual(slices(entries, 100, 2 + 11 * 2).map((s) => s.length), [2, 2, 2, 1]);
    assert.deepEqual(slices([{ item: { id: 'big' }, bytes: 500 }], 3, 100).map((s) => s.length), [1]);
    assert.deepEqual(slices([], 3, 100), []);
  });

  await t.test('interruptLine: what was in flight is not "not sent"', () => {
    // Measured: 100 sent, 72 stored, and the line said "0 handled, 200 not sent".
    const line = interruptLine({ handled: 0, inFlight: 100, notSent: 100, total: 200 });
    assert.match(line, /0 item\(s\) handled, 100 in flight, 100 not sent\./);
    assert.match(line, /may have stored the 100 in flight; a rerun verifies/);
    assert.match(interruptLine({ handled: 5, inFlight: 0, notSent: 3, total: null }), /5 item\(s\) handled, 0 in flight, 3\+ not sent\. Rerun/);
  });

  await t.test('timeoutHint: only a batch is helped by a smaller batch', () => {
    const single = timeoutHint({ timedOut: 1, batched: false, batchSize: 50, timeoutS: 120, force: false });
    assert.match(single, /raise --timeout \(now 120s\)/);
    assert.doesNotMatch(single, /batch-size/);
    const batch = timeoutHint({ timedOut: 50, batched: true, batchSize: 50, timeoutS: 120, force: true });
    assert.match(batch, /lower --batch-size \(now 50\) or raise --timeout/);
    assert.match(batch, /with --force/);
  });

  await t.test('idleDeadline: every sign of life restarts the clock', (st) => {
    st.mock.timers.enable({ apis: ['setTimeout'] });
    const idle = idleDeadline(80, new AbortController().signal);
    for (let i = 0; i < 5; i++) { st.mock.timers.tick(79); idle.touch(); }
    assert.equal(idle.signal.aborted, false, 'aborted while lines kept coming');
    st.mock.timers.tick(79);
    assert.equal(idle.fired, false);
    st.mock.timers.tick(1);
    assert.equal(idle.fired, true);
    assert.equal(idle.signal.reason.name, 'TimeoutError');
    idle.clear();
  });

  await t.test('importing the script installs no signal handlers', () => {
    // A test process that imports it would otherwise ignore its runner's SIGTERM.
    assert.equal(process.listenerCount('SIGTERM'), 0);
    assert.equal(process.listenerCount('SIGHUP'), 0);
  });

  /* ---------------- the survey: checking while counting ---------------- */

  const collect = async <T,>(iterable: AsyncIterable<T> | Iterable<T>) => { const out: T[] = []; for await (const x of iterable) out.push(x); return out; };
  /** A check that answers "needed" for the ids in `needed` and "unchanged" for the rest, in request order. */
  const answering = (needed: Set<string>, log: { id: string, hash: string }[][] = []) =>
    async (checks: { id: string, hash: string }[]) => { log.push(checks); return checks.map((c) => ({ id: c.id, exists: true, needed: needed.has(c.id) })); };
  const survey = async (files: string[], ask: (checks: any[]) => Promise<any>, options = {}) => {
    const s = new Survey({ size: 500, concurrency: 2, ...options }, ask);
    const sizes = await countItems(files, new Set(files), () => {}, new Map(), s);
    await s.finish();
    return { s, sizes };
  };
  const tmp = () => mkdtempSync(join(tmpdir(), 'sitemind-survey-'));

  await t.test('verdictOf: an answer becomes a verdict, and anything unusable is unknown', () => {
    assert.equal(verdictOf({ id: 'a', needed: false, exists: true }), VERDICT.UNCHANGED);
    assert.equal(verdictOf({ id: 'a', needed: true, exists: true }), VERDICT.NEEDED_EXISTING);
    assert.equal(verdictOf({ id: 'a', needed: true, exists: false }), VERDICT.NEEDED_NEW);
    assert.equal(verdictOf({ id: 'a', needed: true }), VERDICT.NEEDED); // an older app does not say
    for (const junk of [null, undefined, 'x', {}, { needed: 'no' }]) assert.equal(verdictOf(junk), VERDICT.UNKNOWN);
    assert.deepEqual([VERDICT.NEEDED_EXISTING, VERDICT.NEEDED_NEW, VERDICT.NEEDED].map(existedOf), [true, false, undefined]);
    assert.deepEqual(Object.values(VERDICT).filter(isNeeded), [VERDICT.NEEDED, VERDICT.NEEDED_NEW, VERDICT.NEEDED_EXISTING]);
  });

  await t.test('fileAction: a file is replayed only when it is as surveyed and nothing in it is needed', () => {
    const plan = (verdicts: number[], stubs: object[] | null = verdicts.map(() => ({ id: 'x', url: 'u' }))) =>
      ({ stamp: 's1', count: verdicts.length, array: true, verdicts, stubs });
    const { UNCHANGED: U, REJECTED: R, NEEDED_EXISTING: N, UNKNOWN: Q } = VERDICT;
    assert.equal(fileAction(plan([U, R, U]), 's1'), 'skip');
    assert.equal(fileAction(plan([U, R, U]), 's2'), 'read'); // changed since the survey
    assert.equal(fileAction(plan([U, R, U]), null), 'read'); // gone, or no longer a regular file
    assert.equal(fileAction(plan([U, N, U], null), 's1'), 'known');
    assert.equal(fileAction(plan([U, Q]), 's1'), 'known'); // unasked items take the ordinary path
    assert.equal(fileAction({ ...plan([U]), count: null }, 's1'), 'read'); // the survey never finished it
    assert.equal(fileAction({ ...plan([U, U]), count: 3 }, 's1'), 'read');
    assert.equal(fileAction(undefined, 's1'), 'read');
  });

  await t.test('Survey: verdicts land by position; a needed item drops its file\'s stubs', async () => {
    const dir = tmp();
    try {
      const one = join(dir, 'one.json'), list = join(dir, 'list.json');
      writeFileSync(one, JSON.stringify({ id: ' a ', url: 'https://x.test/a', body: 'A' }));
      writeFileSync(list, JSON.stringify([{ id: 'b', url: 'https://x.test/b', body: 'B' }, { id: 'c', url: 'https://x.test/c', body: 'C' },
        { id: 'd', url: 'javascript:alert(1)', body: 'D' }, { id: 'e', url: 'https://x.test/e', body: 'E' }]));
      const log: { id: string, hash: string }[][] = [];
      const { s, sizes } = await survey([one, list], answering(new Set(['c']), log));
      assert.equal(sizes.get(list), 4);
      assert.deepEqual(log.flat().map((c) => c.id).sort(), ['a', 'b', 'c', 'e']); // trimmed, and never the rejected one
      const a = s.plans.get(one), l = s.plans.get(list);
      assert.deepEqual(a.verdicts, [VERDICT.UNCHANGED]);
      assert.deepEqual(a.stubs, [{ id: 'a', url: 'https://x.test/a', format: undefined }]);
      assert.equal(fileAction(a, fileStamp(one)), 'skip');
      assert.deepEqual(l.verdicts, [VERDICT.UNCHANGED, VERDICT.NEEDED_EXISTING, VERDICT.REJECTED, VERDICT.UNCHANGED]);
      assert.equal(l.stubs, null);
      assert.equal(fileAction(l, fileStamp(list)), 'known');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  await t.test('Survey: answers that do not line up count as no answer', async () => {
    const dir = tmp();
    try {
      const list = join(dir, 'list.json');
      writeFileSync(list, JSON.stringify([{ id: 'b', url: 'https://x.test/b', body: 'B' }, { id: 'c', url: 'https://x.test/c', body: 'C' }]));
      // Swapped: the verdict of c must never land on b.
      const { s } = await survey([list], async (checks) => [...checks].reverse().map((c) => ({ id: c.id, needed: false })));
      assert.deepEqual(s.plans.get(list).verdicts, [VERDICT.UNKNOWN, VERDICT.UNKNOWN]);
      assert.equal(fileAction(s.plans.get(list), fileStamp(list)), 'known');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  await t.test('Survey: one unanswered check ends it, and the rest takes the ordinary path', async () => {
    const dir = tmp();
    try {
      const files = Array.from({ length: 6 }, (_, i) => join(dir, `${i}.json`));
      files.forEach((f, i) => writeFileSync(f, JSON.stringify({ id: String(i), url: `https://x.test/${i}`, body: 'x' })));
      let asked = 0;
      const { s } = await survey(files, async () => { asked++; return null; }, { size: 2, concurrency: 1 });
      // An app that is down would otherwise cost every check batch its retries.
      assert.equal(asked, 1);
      for (const f of files) assert.notEqual(fileAction(s.plans.get(f), fileStamp(f)), 'skip');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  await t.test('Survey: never more checks at once than concurrency, and counting waits for a slot', async () => {
    const dir = tmp();
    try {
      const files = Array.from({ length: 12 }, (_, i) => join(dir, `${i}.json`));
      files.forEach((f, i) => writeFileSync(f, JSON.stringify({ id: String(i), url: `https://x.test/${i}`, body: 'x' })));
      let active = 0, peak = 0, asked = 0;
      const { s } = await survey(files, async (checks) => {
        asked++; peak = Math.max(peak, ++active);
        await new Promise((r) => setTimeout(r, 20));
        active--; return checks.map((c: { id: string }) => ({ id: c.id, needed: false }));
      }, { size: 1, concurrency: 2 });
      assert.equal(asked, 12); assert.equal(peak, 2);
      assert(files.every((f) => fileAction(s.plans.get(f), fileStamp(f)) === 'skip'));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  await t.test('Survey: the fingerprint is of what will be sent, --format default included', async () => {
    const dir = tmp();
    try {
      const file = join(dir, 'a.json');
      const item = { id: 'a', url: 'https://x.test/a', title: 'T', body: '# Heading', lastUpdated: '2026-09-01T10:00:00' };
      writeFileSync(file, JSON.stringify(item));
      const log: { id: string, hash: string, lastUpdated?: number }[][] = [];
      await survey([file], answering(new Set(), log), { format: 'markdown' });
      assert.equal(log[0]![0]!.hash, fingerprint({ ...item, format: 'markdown' }));
      assert.notEqual(log[0]![0]!.hash, fingerprint(item));
      assert.equal(log[0]![0]!.lastUpdated, Date.UTC(2026, 8, 1, 10));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  await t.test('replayFile yields what readOneFile yields, identity rules included', async () => {
    const dir = tmp();
    try {
      const files = [join(dir, 'a.json'), join(dir, 'b.json'), join(dir, 'c.json')];
      writeFileSync(files[0]!, JSON.stringify([{ id: 'x', url: 'https://x.test/shared', body: 'X', format: 'html' },
        { id: 'y', url: 'https://x.test/y' }, { id: 'z', url: 'https://x.test/shared', body: 'Z' }]));
      writeFileSync(files[1]!, JSON.stringify({ id: ' x ', url: 'https://x.test/other', body: 'duplicate id' }));
      writeFileSync(files[2]!, JSON.stringify({ id: 'w', url: 'https://x.test/w', body: 'W' }));
      const { s } = await survey(files, answering(new Set()));
      const shape = (e: any) => ({ where: e.where, reason: e.reason, warning: e.warning, index: e.reason ? undefined : e.index,
        item: e.item && { id: e.item.id, url: e.item.url, format: e.item.format } });
      const read = newSeen(), replayed = newSeen();
      for (const file of files) {
        assert.equal(fileAction(s.plans.get(file), fileStamp(file)), 'skip');
        assert.deepEqual((await collect(replayFile(file, dir, replayed, s.plans.get(file)))).map(shape),
          (await collect(readOneFile(file, dir, read))).map(shape));
      }
      assert.deepEqual([...replayed.id], [...read.id]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  await t.test('fileStamp: a file written after the survey is read again, not replayed', async () => {
    const dir = tmp();
    try {
      const file = join(dir, 'a.json'), other = join(dir, 'b.json');
      const write = (body: string) => writeFileSync(file, JSON.stringify({ id: 'a', url: 'https://x.test/a', body }));
      const surveyed = async () => (await survey([file], answering(new Set()))).s.plans.get(file);
      write('one');
      let plan = await surveyed();
      assert.equal(fileAction(plan, fileStamp(file)), 'skip');
      write('four'); // a different size
      assert.equal(fileAction(plan, fileStamp(file)), 'read');
      plan = await surveyed();
      write('five'); // the same size: only the mtime tells
      const { atime, mtime } = statSync(file);
      utimesSync(file, atime, new Date(mtime.getTime() + 1000));
      assert.equal(fileAction(plan, fileStamp(file)), 'read');
      plan = await surveyed();
      writeFileSync(other, JSON.stringify({ id: 'a', url: 'https://x.test/a', body: 'five' }));
      utimesSync(other, statSync(file).atime, statSync(file).mtime);
      renameSync(other, file); // replaced by rename: same size and mtime, another inode
      assert.equal(fileAction(plan, fileStamp(file)), 'read');
      rmSync(file);
      assert.equal(fileAction(plan, fileStamp(file)), 'read');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  await t.test('textItems: a whole object skips the scanner but frames and fails like it', async () => {
    for (const text of ['{"id":"a","body":"é😀"}', ' \n{ "id": "a" }\t\r\n', '[{"id":1},{"id":2}]', '"just a string"', '{}']) {
      assert.deepEqual(await collect(textItems(text)), await collect(parseJsonItems([text])), text);
    }
    for (const text of ['{} {}', '{"x":}', '{"a":1} extra', '{"unterminated', '﻿{}']) {
      const expected = await collect(parseJsonItems([text])).then(() => null, (err: Error) => err.message);
      assert(expected, text);
      await assert.rejects(collect(textItems(text)), { message: expected });
    }
  });

  await t.test('readSmallFile: a large file or a FIFO is left to the stream, without blocking', async (st) => {
    const dir = tmp();
    try {
      const file = join(dir, 'a.json');
      writeFileSync(file, '{"id":"a"}');
      assert.deepEqual(readSmallFile(file), { text: '{"id":"a"}', stamp: fileStamp(file) });
      assert.deepEqual(readSmallFile(file, 4), { text: null, stamp: fileStamp(file) });
      assert.deepEqual(readSmallFile(join(dir, 'missing.json')), { text: null, stamp: null });
      const fifo = join(dir, 'f.json');
      const made = await new Promise<boolean>((r) => execFile('mkfifo', [fifo], (err) => r(!err)));
      if (!made) return st.skip('mkfifo is not available');
      // Without O_NONBLOCK this open would wait for a writer forever.
      assert.deepEqual(readSmallFile(fifo), { text: null, stamp: null });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

test('Source registration survives a proxy page and retries a busy app', async () => {
  const answers: Array<[number, string, string]> = [];
  let posts = 0;
  const api = http.createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    if (req.method === 'POST') posts++;
    const [status, type, body] = answers.shift() ?? [500, 'text/plain', 'no answer scripted'];
    res.writeHead(status, { 'content-type': type, 'retry-after': '0' });
    res.end(body);
  });
  const base = `http://127.0.0.1:${await listen(api)}`;
  try {
    answers.push([400, 'text/html', '<html><body>Bad gateway</body></html>']);
    await assert.rejects(registerSource({ base, token: 't', source: 'wiki', title: 'Wiki' }, () => {}),
      (error: Error) => !(error instanceof SyntaxError) && /HTTP 400.*not JSON.*proxy/.test(error.message));
    answers.push([200, 'text/html', '<html>login</html>']);
    await assert.rejects(probeUpload({ base, token: 't' }), /not a source list.*text\/html/);
    posts = 0;
    answers.push([503, 'application/json', '{"message":"busy"}'],
      [201, 'application/json', '{"source":{"id":"wiki","title":"Wiki"}}']);
    assert.deepEqual(await registerSource({ base, token: 't', source: 'wiki', title: 'Wiki' }, () => {}),
      { id: 'wiki', title: 'Wiki' });
    assert.equal(posts, 2, 'the 503 was retried once');
  } finally {
    await close(api);
  }
});

test('collectFiles skips symlinked .json files inside a folder', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-collect-sym-'));
  const outside = mkdtempSync(join(tmpdir(), 'sitemind-collect-out-'));
  try {
    writeFileSync(join(dir, 'real.json'), '[]');
    writeFileSync(join(outside, 'secret.json'), '[]');
    symlinkSync(join(outside, 'secret.json'), join(dir, 'link.json'));
    const { files } = await collectFiles(dir);
    assert.deepEqual(files, [join(dir, 'real.json')]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

