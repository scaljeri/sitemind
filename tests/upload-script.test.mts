/**
 * `scripts/upload.js`, run as a separate process against a fake app.
 */
import http from 'node:http';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkedTest, close, fastBackoffPreload, listen } from './helpers.mjs';

/** The upload script, as a path. */
const SCRIPT = new URL('../scripts/upload.js', import.meta.url).pathname;

/**
 * The upload script, as a separate process, against a fake app that notes
 * down what came in: the file users get their hands on first, run the way
 * they run it. Single decisions are in `unit-script.test.mts`.
 */
checkedTest('Upload script', async (check, t) => {
  // The property that keeps the script standalone: not a single import from the
  // rest of the project, so that you can copy it to another machine.
  const source = readFileSync(new URL('../scripts/upload.js', import.meta.url), 'utf8');
  check(
    'the script imports nothing from src/ or public/',
    !/from\s+['"][^'"]*\/(src|public)\//.test(source) && !/require\(['"][^'"]*\/(src|public)\//.test(source),
    (source.match(/from\s+['"][^'"]+['"]/g) ?? []).join(' | '),
  );

  const dir = mkdtempSync(join(tmpdir(), 'sitemind-uploadscript-'));
  const received: Record<string, unknown>[] = [];
  /** What the fake app does: normal, stay silent, slow (but store), or 413. */
  let behavior: 'ok' | 'silent' | 'slow' | 'toolarge' | 'stream' | 'reset-stored' | 'reset-once' | 'message' = 'ok';
  /** What `GET /api/upload` says the source holds; above 0 turns the pre-check on. */
  let pages = 0;
  /** Answer the next fingerprint check with a 429 first. */
  let checkBusy = false;
  let checkCalls = 0;
  let uploadCalls = 0;
  /** The `accept` header of the last upload request. */
  let accept = '';
  /** How many embed slots the fake app reports; `undefined` = says nothing. */
  let slots: number | undefined;
  let active = 0;
  let maxActive = 0;
  const registrations: unknown[] = [];
  const server = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/api/upload') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const source = JSON.parse(body);
        registrations.push(source);
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ source: { id: source.id, title: source.title } }));
      });
      return;
    }
    if ((req.url ?? '').endsWith('/check')) {
      checkCalls++;
      if (checkBusy) {
        checkBusy = false;
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '0' });
        res.end(JSON.stringify({ message: 'The server is busy.', code: 'error.busy' }));
        return;
      }
      // Only what the stub has already received counts as "stored".
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const checks = JSON.parse(body) as { id: string }[];
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ results: checks.map((c) => ({ id: c.id, needed: !received.some((i) => i.id === c.id),
          exists: received.some((i) => i.id === c.id) })) }));
      });
      return;
    }
    if ((req.url ?? '').startsWith('/api/upload/')) {
      if (behavior === 'silent') return; // never answer
      uploadCalls++;
      accept = String(req.headers.accept ?? '');
      if (behavior === 'message') {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ message: 'The body is not what the app expected.', code: 'error.x' }));
        return;
      }
      active++;
      maxActive = Math.max(maxActive, active);
      res.on('close', () => active--);
      if (behavior === 'toolarge') {
        res.writeHead(413, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ statusCode: 413, error: 'Payload Too Large' }));
        return;
      }
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const payload = JSON.parse(body);
        const items = Array.isArray(payload) ? payload : [payload];
        // An app that dies halfway: the first time without storing anything,
        // or after storing everything — either way no answer comes back.
        if (behavior === 'reset-once') { behavior = 'ok'; req.socket.destroy(); return; }
        received.push(...items);
        if (behavior === 'reset-stored') { req.socket.destroy(); return; }
        if (behavior === 'stream') {
          // Longer than the client's idle limit in total, but never silent for it.
          res.writeHead(200, { 'content-type': 'application/x-ndjson' });
          let beats = 0;
          const timer = setInterval(() => {
            if (++beats < 8) return void res.write('{"type":"keepalive"}\n');
            clearInterval(timer);
            for (const item of items) res.write(JSON.stringify({ type: 'item', id: item.id, status: 'new' }) + '\n');
            res.end(JSON.stringify({ type: 'summary', new: items.length, updated: 0, skipped: 0, failed: 0 }) + '\n');
          }, 150);
          return;
        }
        // "Slow" does store and only answers after the client's deadline:
        // exactly what an app does that keeps working after the client gave up.
        const answer = () => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ new: items.length, updated: 0, skipped: 0, failed: 0,
            results: items.map((item) => ({ id: item.id, status: 'new' })) }));
        };
        // Cleared when the client hangs up, so it does not hold the process.
        const timer = setTimeout(answer, behavior === 'slow' ? 3000 : 60);
        res.once('close', () => clearTimeout(timer));
      });
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ sources: [{ id: 'jira', title: 'Jira', pages }],
      upload: { fingerprintVersion: 1, maxBytes: 8388608, maxItems: 1000, ...(slots === undefined ? {} : { embedConcurrency: slots }) } }));
  });
  const port = await listen(server);

  // Retries wait milliseconds instead of seconds; the deadlines keep their length.
  const fastBackoff = fastBackoffPreload(dir);
  // Asynchronous and not `execFileSync`: that blocks the event loop, and then
  // the stub server in this process can never answer the request from the child
  // process. That is a deadlock that looks like a slow script.
  const run = (args: string[]) =>
    new Promise<{ code: number; out: string }>((resolve) => {
      execFile(
        process.execPath,
        ['--import', fastBackoff, SCRIPT, ...args],
        {
          cwd: dir,
          env: { ...process.env, SITEMIND_URL: `http://127.0.0.1:${port}`, SITEMIND_ACCESS_TOKEN: 'x' },
          encoding: 'utf8',
        },
        (err, stdout, stderr) => {
          resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, out: stdout + stderr });
        },
      );
    });

  /**
   * The same call, but with the child process included. Needed for the stream
   * test: that one can leave the script hanging on a FIFO, and then it has to
   * be able to break it off instead of taking the suite down with it.
   */
  const start = (args: string[]) => {
    let resolveDone: (v: { code: number; out: string }) => void;
    const done = new Promise<{ code: number; out: string }>((r) => (resolveDone = r));
    const child = execFile(
      process.execPath,
      ['--import', fastBackoff, SCRIPT, ...args],
      {
        cwd: dir,
        env: { ...process.env, SITEMIND_URL: `http://127.0.0.1:${port}`, SITEMIND_ACCESS_TOKEN: 'x' },
        encoding: 'utf8',
      },
      (err, stdout, stderr) => resolveDone({ code: err ? ((err as { code?: number }).code ?? 1) : 0, out: stdout + stderr }),
    );
    return { child, done };
  };

  try {
    writeFileSync(
      join(dir, 'items.json'),
      JSON.stringify([
        { id: '1', url: 'https://x.test/1', title: 'Without format', body: 'A little text with enough content.' },
        { id: '2', url: 'https://x.test/2', title: 'With own format', format: 'html', body: '<p>Already HTML.</p>' },
      ]),
    );

    received.length = 0;
    const withFormat = await run(['--source', 'jira', dir, '--yes', '--format', 'markdown']);
    check('the script runs through to the end', withFormat.code === 0, withFormat.out);
    check(
      '--format fills in what had no format',
      received.find((i) => i.id === '1')?.format === 'markdown',
      JSON.stringify(received),
    );
    // The core of "a default and not an override": an item that says something
    // itself wins.
    check(
      'and it leaves an item with a format of its own alone',
      received.find((i) => i.id === '2')?.format === 'html',
      JSON.stringify(received),
    );
    check(
      'it reports how many items got the default',
      withFormat.out.includes('--format markdown applied to 1 item(s)') && withFormat.out.includes('1 carried their own format'),
      withFormat.out,
    );

    // Without the flag `format` stays away and the app guesses it itself; the
    // script may add nothing to it.
    received.length = 0;
    await run(['--source', 'jira', dir, '--yes']);
    check(
      'without --format nothing is filled in',
      received.find((i) => i.id === '1')?.format === undefined,
      JSON.stringify(received),
    );

    const bad = await run(['--source', 'jira', dir, '--yes', '--format', 'rtf']);
    check(
      'an unknown format is refused, with the valid values included',
      bad.code !== 0 && bad.out.includes('text, markdown, html'),
      bad.out,
    );

    // Two items with the same id used to collapse silently into one page: the
    // first disappeared and the run reported success. The uploader deduplicated
    // on url, and since `id` is the identity that is the wrong key.
    writeFileSync(
      join(dir, 'items.json'),
      JSON.stringify([
        { id: 'DUP', url: 'https://x.test/a', body: 'First.' },
        { id: 'DUP', url: 'https://x.test/b', body: 'Second.' },
        { id: 'OTHER', url: 'https://x.test/a', body: 'Third, same url as the first.' },
      ]),
    );
    received.length = 0;
    const duplicate = await run(['--source', 'jira', dir, '--yes']);
    check(
      'a second item with the same id is refused',
      duplicate.out.includes('duplicate id \"DUP\"'),
      duplicate.out,
    );
    check(
      'a different ID with the same URL is accepted',
      !duplicate.out.includes('duplicate url') && received.some((i) => i.id === 'OTHER'),
      duplicate.out,
    );
    // Accepted, but not silently: this is the only way the same content ends up
    // in the index twice, and the export is the place to see that.
    check(
      'and the closing line reports that two ids share one URL',
      duplicate.out.includes('1 item(s) share a URL with another id'),
      duplicate.out,
    );
    check(
      'only the two independent items go out the door',
      received.length === 2 && received.some((i) => i.id === 'DUP'),
      JSON.stringify(received.map((i) => i.id)),
    );

    // Without a deadline a cron job against an app whose model endpoint hangs
    // stands there forever. Not retried: three attempts of two minutes is six
    // minutes on one item that probably is not coming back, and the next run
    // picks it up for free.
    writeFileSync(
      join(dir, 'items.json'),
      JSON.stringify([{ id: 'T', url: 'https://x.test/t', body: 'Just wait.' }]),
    );
    behavior = 'silent';
    const started = Date.now();
    const silent = await run(['--source', 'jira', dir, '--yes', '--timeout', '1']);
    const elapsed = Date.now() - started;
    check(
      'an app that does not answer yields a timeout, not a hang',
      silent.out.includes('no sign of life from the app for 1s') && elapsed < 20_000,
      `${elapsed} ms · ${silent.out}`,
    );
    check('and the run ends with an error code', silent.code !== 0, String(silent.code));
    // A one-item request that ran out of time is not helped by a smaller
    // batch; the hint used to say "lower --batch-size" all the same.
    check(
      'and the closing line names the knob that helps a single item: the timeout',
      silent.out.includes('1 item(s) timed out; completion could not be verified') && !silent.out.includes('--batch-size') && silent.out.includes('raise --timeout (now 1s)'),
      silent.out,
    );

    // Measured in a production setup: four batches of fifty all four ran into
    // the deadline, while the app had stored sixty of them. The script reported
    // "200 failed" and exit code 1. A timeout is not a failure if the app keeps
    // working; the fingerprint check says what is there after all.
    behavior = 'slow';
    received.length = 0;
    const slow = await run(['--source', 'jira', dir, '--yes', '--timeout', '0.5']);
    // Counted as what it was, not as "skipped": the source was empty when the
    // run began, so a stored item is a new one.
    check(
      'an item the app stored after the client timeout counts as new',
      slow.out.includes('1 new, 0 updated, 0 skipped, 0 failed') && slow.out.includes('1 item(s) lost their answer (timeout or broken connection) but were found stored'),
      slow.out,
    );
    check('and the exit code is 0 then', slow.code === 0, `${slow.code} · ${slow.out}`);
    behavior = 'ok';

    // More concurrent requests than embed slots yield no throughput, only
    // waiting time within the deadline. Without a --concurrency of its own the
    // script takes the app's slot count as its ceiling; with the flag, the flag
    // wins.
    writeFileSync(
      join(dir, 'items.json'),
      JSON.stringify([
        { id: 'C1', url: 'https://x.test/c1', body: 'One.' },
        { id: 'C2', url: 'https://x.test/c2', body: 'Two.' },
        { id: 'C3', url: 'https://x.test/c3', body: 'Three.' },
      ]),
    );
    slots = 1;
    maxActive = 0;
    const capped = await run(['--source', 'jira', dir, '--yes', '--batch-size', '1']);
    check(
      'without --concurrency the app\'s embed slot count is the ceiling',
      capped.out.includes('Concurrency set to 1') && maxActive === 1,
      `max ${maxActive} · ${capped.out}`,
    );
    maxActive = 0;
    const own = await run(['--source', 'jira', dir, '--yes', '--batch-size', '1', '--concurrency', '3']);
    check(
      'an explicit --concurrency wins over that ceiling',
      !own.out.includes('Concurrency set to') && maxActive > 1,
      `max ${maxActive} · ${own.out}`,
    );
    slots = undefined;

    // Ctrl+C left a progress bar behind and no numbers: you did not know how
    // much had landed. Now: break off the running requests, a summary up to
    // that point, exit code 130 — and nothing new goes out any more.
    writeFileSync(
      join(dir, 'items.json'),
      JSON.stringify([
        { id: 'I1', url: 'https://x.test/i1', body: 'First.' },
        { id: 'I2', url: 'https://x.test/i2', body: 'Second.' },
      ]),
    );
    behavior = 'slow';
    received.length = 0;
    const interrupted = start(['--source', 'jira', dir, '--yes', '--batch-size', '1', '--concurrency', '1', '--timeout', '10']);
    const waitStarted = Date.now();
    while (received.length === 0 && Date.now() - waitStarted < 5_000) await new Promise((r) => setTimeout(r, 25));
    const sent = Date.now();
    interrupted.child.kill('SIGINT');
    const after = await interrupted.done;
    const stopElapsed = Date.now() - sent;
    check(
      'Ctrl+C breaks off the running request at once and ends with 130',
      after.code === 130 && stopElapsed < 2_500,
      `${after.code} · ${stopElapsed} ms · ${after.out}`,
    );
    // I1 went out and the app was working on it; I2 never left. The line used
    // to call both "not sent".
    check(
      'and prints a summary that tells in flight from not sent',
      after.out.includes('Interrupted in') && after.out.includes('0 item(s) handled, 1 in flight, 1 not sent') &&
        after.out.includes('a rerun verifies') && after.out.includes('Rerun the same command'),
      after.out,
    );
    check('and sends nothing after that', received.length === 1, JSON.stringify(received.map((i) => i.id)));

    // A service manager stops with SIGTERM, a closed terminal sends SIGHUP.
    // Both used to kill the script without a word.
    received.length = 0;
    const terminated = start(['--source', 'jira', dir, '--yes', '--batch-size', '1', '--concurrency', '1', '--timeout', '10']);
    const termStarted = Date.now();
    while (received.length === 0 && Date.now() - termStarted < 5_000) await new Promise((r) => setTimeout(r, 25));
    terminated.child.kill('SIGTERM');
    const afterTerm = await terminated.done;
    check(
      'SIGTERM gets the same summary, with exit code 143',
      afterTerm.code === 143 && afterTerm.out.includes('1 in flight'),
      `${afterTerm.code} · ${afterTerm.out}`,
    );
    behavior = 'ok';

    // Node's fetch gives up on response headers after 300 s, so the app now
    // streams; the client's --timeout became a limit on silence. 1.2 s of work
    // against --timeout 0.5 is fine as long as a line comes every 150 ms.
    writeFileSync(join(dir, 'items.json'), JSON.stringify([{ id: 'K1', url: 'https://x.test/k1', body: 'Keep alive.' }]));
    behavior = 'stream';
    received.length = 0;
    const streamed = await run(['--source', 'jira', dir, '--yes', '--timeout', '0.5']);
    check('the uploader asks for the streamed answer', accept.includes('application/x-ndjson'), accept);
    check(
      'a streamed answer longer than --timeout is not cut off while it keeps sending lines',
      streamed.code === 0 && streamed.out.includes('1 new, 0 updated, 0 skipped, 0 failed'),
      streamed.out,
    );

    // An app that restarts mid-batch: the items it stored before it went down
    // were reported failed, because only a timeout led to the check.
    behavior = 'reset-stored';
    received.length = 0;
    const reset = await run(['--source', 'jira', dir, '--yes']);
    check(
      'after a connection reset, stored items are found by the check and counted as new',
      reset.code === 0 && reset.out.includes('1 new, 0 updated, 0 skipped, 0 failed') && reset.out.includes('lost their answer'),
      reset.out,
    );
    behavior = 'reset-once';
    received.length = 0;
    const resent = await run(['--source', 'jira', dir, '--yes']);
    check(
      'an item the reset lost is sent once more when the app answers again',
      resent.code === 0 && resent.out.includes('1 new, 0 updated, 0 skipped, 0 failed') && received.length === 1,
      `${JSON.stringify(received.map((i) => i.id))} · ${resent.out}`,
    );

    // The app's own errors are { message, code }; only `error` was read.
    behavior = 'message';
    const message = await run(['--source', 'jira', dir, '--yes']);
    check('an error from the app shows its message', message.out.includes('HTTP 400: The body is not what the app expected.'), message.out);
    behavior = 'ok';

    // A rerun of unchanged items: one fingerprint check for the lot, and a 429
    // on it is waited out instead of falling back to sending every body.
    writeFileSync(join(dir, 'items.json'), JSON.stringify(Array.from({ length: 120 },
      (_, i) => ({ id: `U${i}`, url: `https://x.test/u${i}`, body: `Unchanged ${i}.` }))));
    received.length = 0;
    await run(['--source', 'jira', dir, '--yes']);
    pages = 120; checkBusy = true; checkCalls = 0; uploadCalls = 0;
    const rerun = await run(['--source', 'jira', dir, '--yes']);
    check(
      'unchanged items cost one check request of up to 500, after a 429 retry, and no upload',
      rerun.code === 0 && rerun.out.includes('0 new, 0 updated, 120 skipped') && checkCalls === 2 && uploadCalls === 0,
      `checks ${checkCalls} · uploads ${uploadCalls} · ${rerun.out}`,
    );
    pages = 0;

    // An item above the app's `bodyLimit` gave a bare "Payload Too Large"; the
    // message has to say what you can do about it.
    behavior = 'toolarge';
    const large = await run(['--source', 'jira', dir, '--yes']);
    check(
      'a 413 says what is too large and what you can do',
      large.out.includes('larger than the app accepts') && large.out.includes('bodyLimit'),
      large.out,
    );
    behavior = 'ok';

    // `id` is required and cannot come from the command line: it belongs to the
    // item, not to the run.
    writeFileSync(join(dir, 'items.json'), JSON.stringify([{ url: 'https://x.test/3', body: 'No id.' }]));
    received.length = 0;
    const withoutId = await run(['--source', 'jira', dir, '--yes']);
    check(
      'an item without an id is rejected locally already',
      withoutId.code !== 0 && withoutId.out.includes('"id" is missing') && received.length === 0,
      withoutId.out,
    );

    // The counting phase determines the item total before uploading, across
    // file boundaries too.
    writeFileSync(
      join(dir, 'items.json'),
      JSON.stringify([{ id: 'A', url: 'https://x.test/a', body: 'First.' }]),
    );
    writeFileSync(
      join(dir, 'more.json'),
      JSON.stringify([{ id: 'B', url: 'https://x.test/b', body: 'Second.' }]),
    );
    received.length = 0;
    const counting = await run(['--source', 'jira', dir, '--yes']);
    check(
      'the progress shows the exact number of handled items',
      counting.out.includes('2 file(s) found') && counting.out.includes('100% (2 out of 2)'),
      counting.out,
    );
    check(
      'and the deduplication still runs across file boundaries',
      received.length === 2,
      JSON.stringify(received.map((i) => i.id)),
    );
    rmSync(join(dir, 'more.json'));

    // The core of this change: the script does not read everything up front.
    // Proof with a FIFO as the last file — `readFile` stays on that until
    // somebody writes into it. If everything happened up front, not a single
    // item would have been sent at that moment.
    const fifoDir = mkdtempSync(join(tmpdir(), 'sitemind-stream-'));
    const fifo = join(fifoDir, 'z.json');
    const created = await new Promise<boolean>((r) =>
      execFile('mkfifo', [fifo], (err) => r(!err)),
    );
    if (!created) {
      const skip = 'no mkfifo, so the stream test cannot block';
      await t.test('the first item goes out before the last file has been read', { skip });
      await t.test('and the last file comes in afterwards after all', { skip });
    } else {
      writeFileSync(
        join(fifoDir, 'a.json'),
        JSON.stringify([{ id: 'S1', url: 'https://x.test/s1', body: 'From the first file.' }]),
      );
      received.length = 0;
      const { child, done } = start(['--source', 'jira', fifoDir, '--yes']);
      const started = Date.now();
      while (received.length === 0 && Date.now() - started < 10_000) {
        await new Promise((r) => setTimeout(r, 25));
      }
      const streamed = received.length === 1 && received[0]!.id === 'S1';
      check(
        'the first item goes out before the last file has been read',
        streamed,
        `${Date.now() - started} ms · ${JSON.stringify(received.map((i) => i.id))}`,
      );
      // Only write if somebody really is reading: writing to a FIFO without a
      // reader blocks forever.
      if (streamed) {
        await writeFile(
          fifo,
          JSON.stringify([{ id: 'S2', url: 'https://x.test/s2', body: 'From the last file.' }]),
        );
      } else {
        child.kill();
      }
      const stream = await done;
      check(
        'and the last file comes in afterwards after all',
        streamed && received.length === 2 && received[1]!.id === 'S2',
        `${JSON.stringify(received.map((i) => i.id))} · ${stream.out}`,
      );
    }
    rmSync(fifoDir, { recursive: true, force: true });

    // An unknown source names the way to register it, and --title registers it.
    behavior = 'ok';
    pages = 0;
    received.length = 0;
    const unknown = await run(['--source', 'wiki', dir, '--yes']);
    check('an unknown source without --title names --title', unknown.code === 1 && /--title/.test(unknown.out)
      && registrations.length === 0 && received.length === 0, unknown.out);
    const registered = await run(['--source', 'wiki', '--title', 'Team wiki', dir, '--yes']);
    check('--title registers the source and uploads into it', registered.code === 0
      && JSON.stringify(registrations) === JSON.stringify([{ id: 'wiki', title: 'Team wiki' }]) && received.length > 0,
    `${JSON.stringify(registrations)} · ${registered.out}`);
  } finally {
    await close(server);
    rmSync(dir, { recursive: true, force: true });
  }
});
