/**
 * The CPU side of ingesting: format detection, extraction, the extraction
 * worker pool and the embed batching decisions.
 *
 * Several of these guard against work that was quadratic or that blocked the
 * event loop. Their time bounds are deliberately generous — ten or more times
 * the measured time after the fix, and a hundred times below the time before
 * it — because the test machine may be busy with other work.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { detectFormat, applyHeadingAnchors, splitHeadingAnchor, itemAsDocument, type UploadItem } from '../src/upload.js';
import * as cheerio from 'cheerio';
import { extractPage, ExtractionError, textOf } from '../src/extract.js';
import { ExtractPool, crashError, pickSlot, poolSize, OFF_THREAD_CHARS, runJob } from '../src/extract-pool.js';
import { asExtractionError, jobSize, runExtractJob, runsOffThread, serializeError, deserializeError } from '../src/extract-job.js';
import { BATCH_WAIT_MS, flushDelayMs, embedDocuments, embedQuestion } from '../src/embed-batcher.js';
import { loadConfig } from '../src/config.js';
import { indexPage } from '../src/indexer.js';
import { Store } from '../src/store.js';
import { assertCpuWithin, listen, close, randomHtmlDocuments, settlesWithin, until } from './helpers.mjs';
import { createHash } from 'node:crypto';
import { embeddingsFromBytes } from '../src/embed-parse.js';
import { ModelError, ModelOutputError } from '../src/model.js';

const N = 200_000;

const within = (ms: number, fn: () => unknown): void => assertCpuWithin(ms, fn);

test('Unit — ingest CPU work: detection, extraction, worker pool, batching', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-unit-ingest-'));
  const chunk = { targetChars: 1400, overlapChars: 150, minChars: 40, stripTopLevelChrome: true };

  try {
    /* ================= upload.ts: detectFormat ================= */

    await t.test('detectFormat: blank lines do not make the markdown markers quadratic', () => {
      // `^\s*` with /m ran across every following line break from every line
      // start: 'a' + 80,000 newlines + 'b' took 80 s on the main thread.
      within(1000, () => assert.equal(detectFormat('a' + '\n'.repeat(N) + 'b'), 'text'));
      within(1000, () => assert.equal(detectFormat(' \n'.repeat(N / 2) + 'x'), 'text'));
      within(1000, () => assert.equal(detectFormat('\t'.repeat(N) + 'x'), 'text'));
    });

    await t.test('detectFormat: unclosed tags do not make the tag patterns quadratic', () => {
      // `[^>]*` scanned to the end of the body for every `<b`: 2.5 s at 20,000.
      within(1000, () => assert.equal(detectFormat('<b '.repeat(N / 3)), 'text'));
      within(1000, () => assert.equal(detectFormat('<p '.repeat(N / 3)), 'text'));
      within(1000, () => detectFormat('| x '.repeat(N / 4)));
    });

    await t.test('detectFormat: a marker at the end of a line is not markdown', () => {
      // The old `\s+` after the marker crossed the line break; markdown needs
      // a space or a tab there, and when in doubt the guess is `text`.
      assert.equal(detectFormat('#\nNot a heading'), 'text');
      assert.equal(detectFormat('Founded in\n2024.\nStill running'), 'text');
      assert.equal(detectFormat('Intro\n  - indented item'), 'markdown');
      assert.equal(detectFormat('Intro\n\t1. tabbed item'), 'markdown');
      assert.equal(detectFormat('| a | b |\r\n| - | - |'), 'markdown');
      assert.equal(detectFormat('<p title="x">A paragraph.</p>'), 'html');
    });

    /* ================= upload.ts: heading anchors ================= */

    await t.test('applyHeadingAnchors: a long whitespace run in a heading stays linear', () => {
      // `\s*\{#` was tried from every position of the heading: `## h` plus
      // 20,000 em spaces took 2.4 s while rendering one markdown item.
      for (const ws of [' ', '\t', ' ', ' ']) {
        within(1000, () => applyHeadingAnchors(`<h2>h${ws.repeat(N)}q</h2>`));
        within(1000, () => itemAsDocument({ url: 'https://x.test', id: 'x', body: `## h${ws.repeat(N)}q\n`,
          format: 'markdown', lastUpdated: null } as UploadItem));
      }
    });

    await t.test('splitHeadingAnchor: the same split the single regex made', () => {
      assert.deepEqual(splitHeadingAnchor('Comment — X {#comment-1}'), { text: 'Comment — X', id: 'comment-1' });
      assert.deepEqual(splitHeadingAnchor('X \n {#a.b:c_d-e} \t'), { text: 'X', id: 'a.b:c_d-e' });
      assert.deepEqual(splitHeadingAnchor('x {#{#a}'), { text: 'x {#', id: 'a' });
      assert.equal(splitHeadingAnchor('x {#a}}'), null);
      assert.equal(splitHeadingAnchor('x {#a b}'), null);
      assert.equal(splitHeadingAnchor('x {#}'), null);
      assert.equal(splitHeadingAnchor('No anchor'), null);
      assert.equal(applyHeadingAnchors('<h3>A <em>b</em>  {#c}</h3>'), '<h3 id="c">A <em>b</em></h3>');
    });

    /* ================= extract.ts ================= */

    await t.test('extractPage: &nbsp; becomes a plain space and folds with its neighbours', () => {
      // The regex held a literal no-break space until an edit turned it into a
      // plain one; from then on the replace did nothing and U+00A0 went into
      // the chunks, FTS and the embedding.
      const page = extractPage('https://x.test', '<p>a&nbsp;&nbsp; b\u00A0c</p>');
      assert.deepEqual(page.blocks.map((b) => b.text), ['a b c']);
    });

    await t.test('extractPage: a long run of non-ASCII whitespace stays linear', () => {
      // `squash` used `\s*\n\s*`, quadratic in a run without a line break:
      // 20,000 em spaces took 4 s.
      within(1000, () => extractPage('https://x.test', `<p>a${' '.repeat(N)}b</p>`));
      const page = extractPage('https://x.test', '<p>a  b</p><p>c \n d</p>');
      assert.deepEqual(page.blocks.map((b) => b.text), ['a  b', 'c\nd']);
    });

    await t.test('extractPage: rows of a nested table stay out of the outer table', () => {
      const page = extractPage('https://x.test', '<table><thead><tr><th>Name</th><th>Detail</th></tr></thead>' +
        '<tbody><tr><td>A</td><td><table><tr><td>inner 1</td></tr><tr><td>inner 2</td></tr></table></td></tr>' +
        '<tr><td>B</td><td>b</td></tr></tbody></table>');
      assert.equal(page.blocks[0]!.text, '| Name | Detail |\n| --- | --- |\n| A | inner 1 inner 2 |\n| B | b |');
    });

    await t.test('extractPage: block elements inside <pre> get no extra line breaks', () => {
      const page = extractPage('https://x.test', '<pre>one<div>two</div><p>three</p></pre><li>alpha<div>beta</div></li>');
      assert.equal(page.blocks[0]!.text, '```\nonetwothree\n```');
      // Outside `<pre>` they do, or the words glue together.
      assert.deepEqual(page.blocks.slice(1).map((b) => b.text), ['- alpha\nbeta']);
    });

    await t.test('extractPage: a heading deep inside a list item is still found', () => {
      const page = extractPage('https://x.test', '<ul><li><div><section><h3 id="deep">Deep</h3></section>' +
        '<p>Text that belongs under the deep heading.</p></div></li></ul>');
      assert(page.blocks.some((b) => b.anchor === 'deep' && b.headingPath.includes('Deep')), JSON.stringify(page.blocks));
    });

    /* ================= extract-job.ts / extract-pool.ts ================= */

    await t.test('extractPage: deep nesting does not overflow the stack', () => {
      // cheerio's `.text()` recursed once per level: 3000 nested `<b>` in a 9 KB
      // body threw a RangeError that reached the uploader as an internal error.
      for (const tag of ['b', 'div', 'blockquote']) {
        const html = `<main>${`<${tag}>`.repeat(5000)}<p>deep content survives here</p>${`</${tag}>`.repeat(5000)}</main>`;
        const page = extractPage('https://x.test/deep', html);
        assert.deepEqual(page.blocks.map((b) => b.text), ['deep content survives here'], tag);
      }
    });

    await t.test('extractPage: 20,000 levels of nesting take time linear in the input', () => {
      // parse5 walks its stack of open elements for every block start tag and
      // css-select's queries keep theirs with `unshift`: 20,000 nested <div>s
      // took ~12 s to parse plus ~0.3 s per selector, 20,000 list levels far
      // longer. Measured after the fix: 100–200 ms each on a Raspberry Pi 5.
      const n = 20_000;
      const units: Record<string, string> = {
        div: '<div>', b: '<b>', span: '<span>', table: '<table><tr><td>', li: '<ul><li>',
        blockquote: '<blockquote>', section: '<section>', dd: '<dl><dd>', mixed: '<div><b><section><span>',
      };
      for (const [name, unit] of Object.entries(units)) {
        const html = `<main>${Array.from({ length: n }, (_, i) => `${unit}w${i} `).join('')}</main>`;
        let page: ReturnType<typeof extractPage> | undefined;
        within(2000, () => { page = extractPage('https://x.test/deep', html); });
        // Every word, once, in order: the structure past the kept depth goes,
        // the text does not.
        const words = page!.blocks.map((b) => b.text).join('\n').match(/w\d+/g)!;
        assert.equal(words.length, n, name);
        assert(words.every((w, i) => w === `w${i}`), name);
      }
    });

    await t.test('extractPage: 20,000 <br> in one paragraph stay linear', () => {
      // `.replaceWith('\n')` looked up each <br> with `indexOf` in its parent's
      // children: quadratic in the siblings.
      const html = `<main><p>${Array.from({ length: 20_000 }, (_, i) => `w${i}<br>`).join('')}</p></main>`;
      let page: ReturnType<typeof extractPage> | undefined;
      within(2000, () => { page = extractPage('https://x.test/br', html); });
      assert.equal(page!.blocks[0]!.text.split('\n').length, 20_000);
    });

    await t.test('extractPage: output on random tag soup is pinned', () => {
      // The selector queries became walks and per-element filters; that was
      // meant to change nothing, and this hash is what the old queries gave
      // on these documents (template roots, two bodies, detached links and
      // all). If it changes on purpose, bump EXTRACTOR_VERSION and the hash.
      // Version 5 retains one-character text blocks. Previously a second
      // <body> was changed to be filtered like the first,
      // and a root that matches the furniture lists is no longer walked raw.
      const hash = createHash('sha256');
      for (const d of randomHtmlDocuments(800)) {
        let out: string;
        try { out = JSON.stringify(extractPage(d.url, d.html, { stripTopLevelChrome: d.stripTopLevelChrome })); } catch (e) { out = `error ${(e as Error).message}`; }
        hash.update(out).update('\0');
      }
      assert.equal(hash.digest('hex'), '0cb5331880b970acc400bfd3673442bf73eae43f2d1813c2d8f517e7d67adf93');
    });

    await t.test('textOf: the same string as cheerio .text()', () => {
      const html = '<main><p>a<!-- no -->b<b>c<i>d</i></b></p><![CDATA[e]]><script>f</script>' +
        '<ul><li>g<ul><li>h</li></ul>i</li></ul><svg><title>j</title></svg></main>';
      const $ = cheerio.load(html);
      assert.equal(textOf($('main').toArray()), $('main').text());
      assert.equal(textOf($('li').first()[0]!), $('li').first().text());
      assert.equal(textOf($('li').first()[0]!, (el) => el.tagName === 'ul'), 'gi');
    });

    await t.test('asExtractionError: a stack overflow is the item\'s fault, other errors are not', () => {
      // Whether a recursion overflows depends on the thread's stack, so the same
      // item failed inline and passed in the worker; as an ExtractionError both
      // paths give the uploader the same reason.
      const overflow = asExtractionError(new RangeError('Maximum call stack size exceeded'));
      assert(overflow instanceof ExtractionError);
      assert.match((overflow as Error).message, /nested too deeply/);
      const other = new RangeError('Invalid array length');
      assert.equal(asExtractionError(other), other);
    });

    await t.test('runsOffThread: only inputs from the threshold up leave the main thread', () => {
      assert.equal(runsOffThread(OFF_THREAD_CHARS - 1, OFF_THREAD_CHARS), false);
      assert.equal(runsOffThread(OFF_THREAD_CHARS, OFF_THREAD_CHARS), true);
      // A bulk upload: the main thread is the bottleneck, so every job goes.
      assert.equal(runsOffThread(10, OFF_THREAD_CHARS, 1), false, 'a lone item stays inline');
      assert.equal(runsOffThread(10, OFF_THREAD_CHARS, 2), true, 'two items at once: off the main thread');
      assert.equal(runsOffThread(0, OFF_THREAD_CHARS, 2), false, 'concatenating an html document is no job for a worker');
      const item = (format: UploadItem['format']) => ({ url: 'https://x', id: 'x', body: 'b'.repeat(100), format } as UploadItem);
      // Rendering `html` is concatenation, never worth a round trip.
      assert.equal(jobSize({ kind: 'document', item: item('html') }), 0);
      assert.equal(jobSize({ kind: 'document', item: item('markdown') }), 100);
      assert.equal(jobSize({ kind: 'chunks', url: 'https://x', html: 'abc', chunk }), 3);
    });

    await t.test('poolSize: at most three workers, and one core stays free', () => {
      assert.deepEqual([1, 2, 3, 4, 16].map(poolSize), [1, 1, 2, 3, 3]);
    });

    await t.test('An ExtractionError survives the worker boundary; other errors stay internal', () => {
      assert(deserializeError(serializeError(new ExtractionError('too big'))) instanceof ExtractionError);
      const plain = deserializeError(serializeError(new TypeError('bug')));
      assert(!(plain instanceof ExtractionError));
      assert.equal(plain.message, 'bug');
      assert(crashError('exit 7') instanceof ExtractionError);
    });

    await t.test('The extraction worker gives exactly the inline result, errors included', async () => {
      const pool = new ExtractPool(1);
      try {
        const html = '<main>' + Array.from({ length: 200 }, (_, i) =>
          `<h2 id="s${i}">Section ${i}</h2><p>Paragraph ${i} with enough words to be kept as a chunk.</p>`).join('') + '</main>';
        const job = { kind: 'chunks' as const, url: 'https://x.test/p', html, chunk };
        assert.deepEqual(await pool.run(job), runExtractJob(job));
        const item = { url: 'https://x.test', id: 'x', body: '## Title {#t}\n\ntext', format: 'markdown' } as UploadItem;
        assert.equal(await pool.run({ kind: 'document', item }), itemAsDocument(item));
        // A never-seen item renders and extracts in one round trip, to exactly
        // what the two separate jobs give.
        const both = { kind: 'item' as const, item, chunk };
        const separate = { document: itemAsDocument(item), extracted: runExtractJob({ kind: 'chunks', url: item.url, html: itemAsDocument(item), chunk }) };
        assert.deepEqual(runExtractJob(both), separate);
        assert.deepEqual(await pool.run(both), separate);
        const huge = `<table>${'<tr><td>x</td></tr>'.repeat(10_001)}</table>`;
        await assert.rejects(pool.run({ kind: 'chunks', url: 'https://x.test', html: huge, chunk }), ExtractionError);
        // `runJob` also takes the pool path for a large input.
        const big = { ...job, html: html.repeat(Math.ceil(OFF_THREAD_CHARS / html.length) + 1) };
        assert.deepEqual(await runJob(big), runExtractJob(big));
        // Deep nesting failed inline and passed in the worker, whose stack
        // differs; the text walk no longer recurses, so both give the same.
        const deep = { kind: 'chunks' as const, url: 'https://x.test/deep', chunk,
          html: `<main>${'<b>'.repeat(6000)}<p>deep content survives here and is long enough to keep</p></main>` };
        assert(deep.html.length >= OFF_THREAD_CHARS);
        const inline = runExtractJob(deep);
        assert.equal(inline.chunks.length, 1);
        assert.deepEqual(await pool.run(deep), inline);
      } finally { await pool.close(); }
    });

    await t.test('embeddingsFromBytes: index decides the order, vectors are unit length, a broken answer is a ModelOutputError', () => {
      // The parse left the embed slot (see `embed-parse.ts`); what it returns
      // must be exactly what `openai.embed` and `ollama.embed` returned before.
      const enc = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));
      const openai = embeddingsFromBytes('openai', enc({ data: [{ index: 1, embedding: [3, 4, 0] }, { index: 0, embedding: [0, 0, 2] }] }), 2);
      assert.deepEqual(openai.map((v) => [...v]), [[0, 0, 1], [0.6000000238418579, 0.800000011920929, 0]]);
      assert.deepEqual(embeddingsFromBytes('ollama', enc({ embeddings: [[1, 0], [0, 2]] }), 2).map((v) => [...v]), [[1, 0], [0, 1]]);
      for (const [format, body, count] of [
        ['openai', enc({ data: [{ index: 0, embedding: [1] }] }), 2],
        ['openai', enc({ data: [{ index: 0, embedding: [1, null] }] }), 1],
        ['openai', enc({ data: [{ index: 0, embedding: [1] }, { index: 0, embedding: [1] }] }), 2],
        ['openai', enc({ data: [{ index: 0, embedding: [1] }, { index: 1, embedding: [1, 2] }] }), 2],
        ['ollama', enc({ embeddings: [[1], [1, 2]] }), 2],
        // Wrong shapes threw a TypeError, which nothing downstream could classify.
        ['ollama', enc({ embeddings: [null] }), 1],
        ['ollama', enc({ embeddings: 'x' }), 1],
        ['ollama', enc({ embeddings: ['1'] }), 1],
        ['openai', enc({ data: [null] }), 1],
        ['openai', enc({ data: 'x' }), 1],
        ['openai', enc({ data: [{ index: 0, embedding: 'x' }] }), 1],
      ] as const) assert.throws(() => embeddingsFromBytes(format, body, count), ModelOutputError);
      // A garbled body is a read error the batcher retries, as it was when
      // `readJson` parsed it — not the server's answer being wrong.
      assert.throws(() => embeddingsFromBytes('openai', new TextEncoder().encode('{"data": ['), 1),
        (err: Error) => err instanceof ModelError && !(err instanceof ModelOutputError) && (err as ModelError).status === null);
      for (const err of [new ModelOutputError('bad', 'hint'), new ModelError('cut', undefined, null, true)]) {
        const back = deserializeError(serializeError(err)) as ModelError;
        assert.equal(back.constructor, err.constructor, 'the class survives the worker boundary');
        assert.deepEqual([back.message, back.hint, back.status, back.timedOut], [err.message, err.hint, err.status, err.timedOut]);
      }
    });

    await t.test('Embed responses parse to the same vectors in the pool, ahead of waiting extraction jobs', async () => {
      // During a bulk upload the parse leaves the main thread; the vectors
      // must not change on the way, a broken answer must stay the server's
      // fault, and a batch of vectors must not wait behind extraction.
      const pool = new ExtractPool(1);
      try {
        const bytes = () => new TextEncoder().encode(JSON.stringify({ data: [{ index: 1, embedding: [3, 4, 0] }, { index: 0, embedding: [0, 0, 2] }] }));
        assert.deepEqual(await pool.run({ kind: 'embeddings', format: 'openai', bytes: bytes(), count: 2 }),
          embeddingsFromBytes('openai', bytes(), 2));
        await assert.rejects(pool.run({ kind: 'embeddings', format: 'openai', bytes: bytes(), count: 3 }), ModelOutputError);
        const html = '<main>' + '<p>Paragraph with enough words to be kept as a chunk of its own.</p>'.repeat(400) + '</main>';
        const order: string[] = [];
        const chunks = (n: number) => pool.run({ kind: 'chunks', url: `https://x.test/${n}`, html, chunk }).then(() => order.push(`chunks ${n}`));
        // One worker holds two jobs (`JOBS_PER_WORKER`): 1 and 2 are sent, 3 waits here.
        const first = [chunks(1), chunks(2), chunks(3)];
        const vectors = pool.run({ kind: 'embeddings', format: 'openai', bytes: bytes(), count: 2 }).then(() => order.push('vectors'));
        await Promise.all([...first, vectors]);
        assert.deepEqual(order, ['chunks 1', 'chunks 2', 'vectors', 'chunks 3'], 'the vectors overtook the waiting extraction');
      } finally { await pool.close(); }
    });

    await t.test('A warmed pool does not keep the process alive', async () => {
      // `worker.on('message')` refs the worker again; unref'd before it, the
      // warm pool of every app with an upload token held its test process
      // open for good.
      const script = `import { warmExtractPool } from ${JSON.stringify(new URL('../src/extract-pool.ts', import.meta.url).href)};
warmExtractPool(); console.log('warmed');`;
      const { stdout } = await promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script],
        { timeout: 20_000 });
      assert.equal(stdout.trim(), 'warmed');
    });

    await t.test('ExtractPool.warm: every worker boots before the first job, and none beyond the size', async () => {
      // A bulk upload sends every item to the pool; workers that boot on the
      // first job made the first second of an upload wait for tsx and cheerio.
      const pool = new ExtractPool(2);
      try {
        pool.warm();
        pool.warm();
        assert.equal(pool['slots'].length, 2);
        const job = { kind: 'chunks' as const, url: 'https://x.test/w', chunk,
          html: '<main><h2>Warm</h2><p>A paragraph that is long enough to be kept as a chunk.</p></main>' };
        assert.deepEqual(await pool.run(job), runExtractJob(job));
        assert.equal(pool['slots'].length, 2, 'the warm workers took the job; nothing extra spawned');
      } finally { await pool.close(); }
    });

    // A plain JS worker that behaves like the real one, with two switches: it
    // can die and it can be slow. The real worker needs tsx and cheerio, and
    // neither makes it crash on command.
    const fakeWorker = join(dir, 'fake-worker.mjs');
    writeFileSync(fakeWorker, `import { parentPort } from 'node:worker_threads';
parentPort.on('message', ({ id, job }) => {
  if (job.html === 'crash') process.exit(7);
  if (job.html === 'slow') { const end = Date.now() + 400; while (Date.now() < end); }
  parentPort.postMessage({ id, value: job.html });
});`);
    const fake = (html: string) => ({ kind: 'chunks' as const, url: 'https://x', html, chunk });

    await t.test('A crashed extraction worker fails its item, not the process, and is replaced', async () => {
      const pool = new ExtractPool(1, pathToFileURL(fakeWorker));
      try {
        const results = await Promise.allSettled([pool.run(fake('crash')), pool.run(fake('after'))]);
        assert.equal(results[0].status, 'rejected');
        assert((results[0] as PromiseRejectedResult).reason instanceof ExtractionError);
        assert.match((results[0] as PromiseRejectedResult).reason.message, /extraction worker stopped.*exit 7/);
        assert.deepEqual(results[1], { status: 'fulfilled', value: 'after' });
        assert.equal(pool.crashes, 1);
        assert.equal(await pool.run(fake('again')), 'again');
      } finally { await pool.close(); }
    });

    await t.test('pickSlot: an idle worker first, then a new one, then a second job for the least busy', () => {
      assert.equal(pickSlot([], 2, 2), 0, 'no worker yet: start one');
      assert.equal(pickSlot([1, 0], 2, 2), 1, 'an idle worker');
      assert.equal(pickSlot([1], 2, 2), 1, 'all busy, pool not full: a new worker');
      assert.equal(pickSlot([1, 2], 2, 2), 0, 'pool full: queue behind the least busy');
      assert.equal(pickSlot([2, 2], 2, 2), null, 'every worker holds its maximum');
      assert.equal(pickSlot([1], 1, 1), null, 'one job per worker is the old pool');
    });

    await t.test('A crash fails only the running job; the jobs queued behind it in that worker run elsewhere', async () => {
      const pool = new ExtractPool(1, pathToFileURL(fakeWorker));
      try {
        await pool.run(fake('warm'));
        // Both land in the same worker: 'crash' runs, 'behind' waits in its port.
        const results = await Promise.allSettled([pool.run(fake('crash')), pool.run(fake('behind'))]);
        assert.equal(results[0].status, 'rejected');
        assert.deepEqual(results[1], { status: 'fulfilled', value: 'behind' });
      } finally { await pool.close(); }
    });

    await t.test('Cancelling releases the caller at once, waiting or running', async () => {
      const pool = new ExtractPool(1, pathToFileURL(fakeWorker));
      try {
        await pool.run(fake('warm'));
        const running = new AbortController();
        const waiting = new AbortController();
        const first = pool.run(fake('slow'), running.signal);
        const second = pool.run(fake('never'), waiting.signal);
        const third = pool.run(fake('third'));
        waiting.abort(new Error('gone'));
        await assert.rejects(second, /gone/);
        const start = performance.now();
        running.abort(new Error('stop'));
        await assert.rejects(first, /stop/);
        assert(performance.now() - start < 300, 'the running job held the caller');
        // A dropped job's answer, if it was already sent, is thrown away; the
        // next job still gets its own.
        assert.equal(await third, 'third');
        await assert.rejects(pool.run(fake('x'), AbortSignal.abort(new Error('early'))), /early/);
      } finally { await pool.close(); }
    });

    // Dies on a `document` job, honours the cancel flag the way the real
    // worker does, and answers a `chunks` job with the html of every job it ran.
    const kindWorker = join(dir, 'kind-worker.mjs');
    writeFileSync(kindWorker, `import { parentPort } from 'node:worker_threads';
const ran = [];
parentPort.on('message', ({ id, job, cancelled }) => {
  if (cancelled && Atomics.load(cancelled, 0) === 1) return parentPort.postMessage({ id, error: { message: 'cancelled', extraction: false } });
  if (job.kind === 'document') process.exit(7);
  if (job.html === 'slow') { const end = Date.now() + 400; while (Date.now() < end); }
  ran.push(job.html ?? job.kind);
  parentPort.postMessage({ id, value: ran.join(',') });
});`);

    await t.test('A crash never re-posts an embed job whose bytes went to the dead worker', async () => {
      // The waiting embed job's buffer was transferred; re-posting it threw a
      // DataCloneError inside the 'exit' handler and killed the process.
      const pool = new ExtractPool(1, pathToFileURL(kindWorker));
      try {
        await pool.run(fake('warm'));
        const bytes = new TextEncoder().encode('{"data":[]}');
        const results = await Promise.allSettled([
          pool.run({ kind: 'document', item: { url: 'https://x', id: 'x', body: 'b', format: 'markdown' } as UploadItem }),
          pool.run({ kind: 'embeddings', format: 'openai', bytes, count: 1 }),
        ]);
        assert.equal(results[0].status, 'rejected');
        assert((results[0] as PromiseRejectedResult).reason instanceof ExtractionError);
        assert.equal(results[1].status, 'rejected');
        const lost = (results[1] as PromiseRejectedResult).reason;
        assert(lost instanceof ModelError && !(lost instanceof ModelOutputError) && lost.status === null && !lost.timedOut,
          'a ModelError the batcher retries');
        // An embed job that was running when its worker died is retryable too.
        const dying = new ExtractPool(1, pathToFileURL(fakeWorker));
        try {
          const crashing = { kind: 'embeddings' as const, format: 'openai' as const, bytes: new Uint8Array(1), count: 1, html: 'crash' };
          await assert.rejects(dying.run(crashing), (err: Error) => err instanceof ModelError && (err as ModelError).status === null);
        } finally { await dying.close(); }
        assert.equal(await pool.run(fake('after')), 'after');
      } finally { await pool.close(); }
    });

    await t.test('A cancelled job waiting in a worker is skipped, not run', async () => {
      const pool = new ExtractPool(1, pathToFileURL(kindWorker));
      try {
        const first = pool.run(fake('slow'));
        const waiting = new AbortController();
        const second = pool.run(fake('skipped'), waiting.signal);
        await until(() => pool['slots'][0]!.sent.length === 2, 'both jobs were posted to the worker');
        waiting.abort(new Error('gone'));
        await assert.rejects(second, /gone/);
        await first;
        assert.equal(await pool.run(fake('third')), 'slow,third');
      } finally { await pool.close(); }
    });

    /* ================= embed-batcher.ts / indexer.ts ================= */

    await t.test('flushDelayMs: a full batch goes at once, a partial one waits briefly', () => {
      assert.equal(flushDelayMs(32, 10, 32, 131072), 0);
      assert.equal(flushDelayMs(40, 10, 32, 131072), 0);
      assert.equal(flushDelayMs(3, 131072, 32, 131072), 0);
      assert.equal(flushDelayMs(3, 100, 32, 131072), BATCH_WAIT_MS);
    });

    await t.test('indexPage fills every embedding slot for one large page', async () => {
      // The slices of one page were awaited one after the other, so a page of
      // hundreds of chunks never had more than one request at the model
      // server, whatever `embedConcurrency` said.
      let active = 0;
      let peak = 0;
      let calls = 0;
      const model = http.createServer(async (req, res) => {
        let raw = '';
        for await (const c of req) raw += c;
        res.setHeader('content-type', 'application/json');
        if (req.url === '/v1/models') return void res.end(JSON.stringify({ data: [{ id: 'embed' }] }));
        const input: string[] = JSON.parse(raw).input;
        calls++; active++; peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 100));
        active--;
        res.end(JSON.stringify({ data: input.map((_, index) => ({ index, embedding: [1, 2, 3] })) }));
      });
      const port = await listen(model);
      const cfgFile = join(dir, 'config.json');
      writeFileSync(cfgFile, JSON.stringify({ sources: [{ id: 'a', title: 'A' }], dbPath: join(dir, 'index.db'),
        embed: { host: `http://127.0.0.1:${port}`, protocol: 'openai', model: 'embed' },
        // Three slots, and no question: documents may hold all three (`documentSlots`).
        server: { embedConcurrency: 3, embedBatchSize: 4 } }));
      const cfg = await loadConfig(cfgFile);
      const store = new Store(cfg.dbPath);
      try {
        store.setSources(cfg.sources);
        const html = '<main>' + Array.from({ length: 16 }, (_, i) =>
          `<h2>Part ${i}</h2><p>Part ${i} explains one separate thing in a full sentence.</p>`).join('') + '</main>';
        const result = await indexPage({ url: 'https://x.test/big', html, externalId: 'big' }, 'a', cfg, store);
        assert.equal('chunks' in result && result.chunks, 16);
        assert.equal(calls, 4);
        assert.equal(peak, 3);
      } finally {
        store.close();
        await close(model);
      }
    });

    /**
     * A stub that answers a question (one text) at once and holds every
     * document batch (more than one text) until the test lets it go, counting
     * the document batches in flight. Holding instead of sleeping makes "the
     * question did not wait for a document batch" a fact about order, not a
     * time measured on a busy machine.
     */
    const gatedModel = async (name: string) => {
      const seen = { active: 0, peak: 0 };
      const held: (() => void)[] = [];
      let open = false;
      const model = http.createServer(async (req, res) => {
        let raw = '';
        for await (const c of req) raw += c;
        res.setHeader('content-type', 'application/json');
        if (req.url === '/v1/models') return void res.end(JSON.stringify({ data: [{ id: 'embed' }] }));
        const input: string[] = JSON.parse(raw).input;
        const document = input.length > 1;
        if (document) {
          seen.active++; seen.peak = Math.max(seen.peak, seen.active);
          // Once open, a batch still takes a moment, so two batches that the
          // batcher sends together are seen together.
          if (open) await new Promise((resolve) => setTimeout(resolve, 20));
          else await new Promise<void>((resolve) => held.push(resolve));
          seen.active--;
        }
        res.end(JSON.stringify({ data: input.map((_, index) => ({ index, embedding: [1, 2, 3] })) }));
      });
      const port = await listen(model);
      const cfgFile = join(dir, `config-${name}.json`);
      writeFileSync(cfgFile, JSON.stringify({ sources: [{ id: 'a', title: 'A' }], dbPath: join(dir, `${name}.db`),
        embed: { host: `http://127.0.0.1:${port}`, protocol: 'openai', model: 'embed' },
        server: { embedConcurrency: 2, embedBatchSize: 16 } }));
      return {
        model, seen, held, cfg: await loadConfig(cfgFile),
        releaseOne: () => held.shift()?.(),
        releaseAll: () => { open = true; for (const resolve of held.splice(0)) resolve(); },
      };
    };
    const documentTexts = Array.from({ length: 64 }, (_, i) => `document text ${i}`);

    await t.test('A question embedding does not wait for a document batch while questions are coming in', async () => {
      // Priority only reorders waiters, and the batcher held every slot, so a
      // question waited for a whole document batch (measured p50 219 → 1807 ms).
      const gated = await gatedModel('question');
      try {
        await embedQuestion(gated.cfg, 'an earlier question');
        const documents = embedDocuments(gated.cfg, documentTexts);
        await until(() => gated.held.length >= 1, 'a document batch is at the model');
        await settlesWithin(embedQuestion(gated.cfg, 'a question'), 'the question waited for the document batch');
        assert.equal(gated.held.length, 1, 'the document batch was still running');
        gated.releaseAll();
        assert.equal((await documents).length, 64);
        assert.equal(gated.seen.peak, 1);
      } finally {
        gated.releaseAll();
        await close(gated.model);
      }
    });

    await t.test('An MCP search through a copied config still keeps an embed slot free', async () => {
      // `mcp.ts` searches with `{ ...cfg, search }`. Keyed on the config
      // object, that copy had an embed queue and a batcher of its own: its
      // question neither kept a slot free nor queued with the documents.
      const gated = await gatedModel('copy');
      const { cfg } = gated;
      try {
        await embedQuestion({ ...cfg, search: { ...cfg.search, topK: 3 } }, 'an agent question');
        const documents = embedDocuments(cfg, documentTexts);
        await until(() => gated.held.length >= 1, 'a document batch is at the model');
        await settlesWithin(embedQuestion({ ...cfg, search: { ...cfg.search, topK: 5 } }, 'the next agent question'),
          'the question waited for the document batch');
        assert.equal(gated.held.length, 1, 'the document batch was still running');
        gated.releaseAll();
        assert.equal((await documents).length, 64);
        assert.equal(gated.seen.peak, 1);
      } finally {
        gated.releaseAll();
        await close(gated.model);
      }
    });

    await t.test('An upload is not held to one embed slot fewer when no question is coming in', async () => {
      // A slot kept free for questions permanently halved an upload at the
      // default of two slots. Now documents hold both until a question comes;
      // that question waits for the first batch to finish, not for all of
      // them, and no new batch takes the slot it freed.
      const gated = await gatedModel('quiet');
      try {
        const documents = embedDocuments(gated.cfg, documentTexts);
        await until(() => gated.held.length === 2, 'both slots hold a document batch');
        const question = embedQuestion(gated.cfg, 'a question');
        gated.releaseOne();
        await settlesWithin(question, 'the question waited for more than one document batch');
        gated.seen.peak = gated.seen.active;
        gated.releaseAll();
        assert.equal((await documents).length, 64);
        assert.equal(gated.seen.peak, 1);
      } finally {
        gated.releaseAll();
        await close(gated.model);
      }
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
