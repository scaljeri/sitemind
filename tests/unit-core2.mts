/**
 * A second round of unit tests on the core: what was still sitting behind a
 * route, a cheerio walk or a SQLite connection after `unit-core.mts`, plus a
 * number of functions that were exported but never called directly — those
 * showed up in the coverage as "covered" because some integration test happened
 * to pass by.
 */
import assert from 'node:assert/strict';
import {
  abortOnClose, mayHeartbeat, sseAfterWrite, uploadSummary,
} from '../src/request.js';
import { splitLines, unreachableHint } from '../src/model.js';
import { dimensionConflict, isEmpty } from '../src/indexer.js';
import { validateEndpoint, readEnv } from '../src/config.js';
import { applyHeading } from '../src/extract.js';
import { fenceCode } from '../src/extract.js';
import { LruMap, pageQueries, topKFromBlocks, type VectorBlock } from '../src/store.js';
import { foldSystemIntoUser } from '../src/openai.js';
import { initialStatus, modelInfo } from '../src/provider.js';
import { embeddableText, mergeTinyChunks } from '../src/chunk.js';
import { parseMode, selectContext } from '../src/answer.js';
import { readItem } from '../src/upload.js';
import { ModelConnection } from '../src/connection.js';
import { ModelError } from '../src/model.js';
import { type Check, runner } from './harness.mjs';

export async function testUnitCore2(check: Check): Promise<void> {
  const run = runner(check);

  /* ================= request.ts, second round ================= */

  await run('abortOnClose: a completed response is not an aborted request', () => {
    // Without this guard *every* successful response aborted the work behind it.
    assert.equal(abortOnClose(true), false);
    assert.equal(abortOnClose(false), true);
  });

  await run('sseAfterWrite: a full socket means waiting, not an error', () => {
    assert.equal(sseAfterWrite(true), 'continue');
    assert.equal(sseAfterWrite(false), 'wait');
  });

  await run('mayHeartbeat: do not knock on a socket that is already full or closed', () => {
    // The heartbeat skipped the write as soon as `writableNeedDrain` was set,
    // and therefore did not notice that the consumer was not reading.
    assert.equal(mayHeartbeat(false, false), true);
    assert.equal(mayHeartbeat(false, true), false);
    assert.equal(mayHeartbeat(true, false), false);
  });

  await run('uploadSummary: the four statuses are counted separately', () => {
    // On a repeated run you want to see *what* changed, not only *that*
    // something changed.
    const out = uploadSummary([
      { status: 'new' }, { status: 'new' }, { status: 'updated' },
      { status: 'skipped' }, { status: 'skipped' }, { status: 'skipped' }, { status: 'failed' },
    ], { started: 100, processingStarted: 150, now: 900 });
    assert.equal(out.new, 2);
    assert.equal(out.updated, 1);
    assert.equal(out.skipped, 3);
    assert.equal(out.failed, 1);
    assert.equal(out.results.length, 7);
  });

  await run('uploadSummary: queueMs is the waiting time, totalMs the whole request', () => {
    const out = uploadSummary([], { started: 100, processingStarted: 150.4, now: 900.6 });
    assert.equal(out.timings.queueMs, 50);
    assert.equal(out.timings.totalMs, 801);
    assert.equal(out.new + out.updated + out.skipped + out.failed, 0);
  });

  /* ================= model.ts ================= */

  await run('splitLines: keeps the unfinished tail apart', () => {
    // A line that falls across two network chunks is the normal course of
    // events; without keeping the rest, every second `data:` line misses its
    // beginning.
    assert.deepEqual(splitLines('one\ntwo\nth'), { lines: ['one', 'two'], rest: 'th' });
    assert.deepEqual(splitLines('one\ntwo\n'), { lines: ['one', 'two'], rest: '' });
    assert.deepEqual(splitLines('nothing yet'), { lines: [], rest: 'nothing yet' });
    assert.deepEqual(splitLines(''), { lines: [], rest: '' });
  });

  await run('splitLines: empty lines stay, because SSE separates with them', () => {
    assert.deepEqual(splitLines('data: 1\n\ndata: 2\n'), { lines: ['data: 1', '', 'data: 2'], rest: '' });
  });

  await run('unreachableHint: `ollama serve` only where that is the next step', () => {
    // With protocol `openai` you start nothing with `ollama serve`; sending that
    // hint is the wrong next step for someone running vLLM.
    assert.doesNotMatch(unreachableHint('openai'), /ollama serve/);
    assert.match(unreachableHint('ollama'), /ollama serve/);
    assert.match(unreachableHint(null), /ollama serve/);
  });

  /* ================= indexer.ts ================= */

  await run('dimensionConflict: measures against the first *new* vector', () => {
    // Not against `vectors[0]`: that one may be reused and therefore come from
    // the old model.
    const old = new Float32Array(1024);
    const fresh = new Float32Array(768);
    const vectors: Float32Array[] = [old, fresh];
    assert.equal(dimensionConflict(vectors, 1), true);
    assert.equal(dimensionConflict([new Float32Array(768), new Float32Array(768)], 1), false);
  });

  await run('dimensionConflict: skips the holes, because the array is sparsely filled', () => {
    // `vectors` is assigned per index; `.some()` skips holes, and that breaks
    // the moment someone turns it into a plain for loop.
    const vectors: Float32Array[] = [];
    vectors[0] = new Float32Array(768);
    vectors[3] = new Float32Array(768);
    assert.equal(dimensionConflict(vectors, 3), false);
    assert.equal(dimensionConflict([], 0), false);
  });

  await run('isEmpty: distinguishes an empty extraction from an indexed page', () => {
    assert.equal(isEmpty({ empty: true, url: 'https://x' } as never), true);
    assert.equal(isEmpty({ chunks: 3 } as never), false);
  });

  /* ================= config.ts ================= */

  const endpoint = () => ({ host: 'localhost:11434', protocol: 'auto', keepAlive: '10m' });

  await run('validateEndpoint: normalizes the host in place', () => {
    // `"localhost:11434"` loaded just fine and only died on the first request
    // with `Invalid URL`, presented as "start `ollama serve`".
    const ep = endpoint();
    validateEndpoint(ep, 'chat');
    assert.equal(ep.host, 'http://localhost:11434');
  });

  await run('validateEndpoint: keepAlive as a string needs a unit', () => {
    // Ollama parses with Go's time.ParseDuration: `"-1"` gives HTTP 400
    // ("missing unit in duration"), and that came out as "start ollama serve".
    assert.throws(() => validateEndpoint({ ...endpoint(), keepAlive: '-1' }, 'chat'), /duration with a unit/);
    assert.throws(() => validateEndpoint({ ...endpoint(), keepAlive: '10' }, 'chat'), /duration with a unit/);
    for (const value of ['10m', '30s', '500ms', '2h', '-1h']) {
      assert.doesNotThrow(() => validateEndpoint({ ...endpoint(), keepAlive: value }, 'chat'), value);
    }
    // A number means seconds and may be anything, including -1 for unlimited.
    assert.doesNotThrow(() => validateEndpoint({ ...endpoint(), keepAlive: -1 }, 'chat'));
  });

  await run('validateEndpoint: protocol knows exactly three values', () => {
    for (const p of ['auto', 'ollama', 'openai']) {
      assert.doesNotThrow(() => validateEndpoint({ ...endpoint(), protocol: p }, 'chat'), p);
    }
    assert.throws(() => validateEndpoint({ ...endpoint(), protocol: 'vllm' }, 'chat'), /"auto", "ollama" or "openai"/);
  });

  await run('validateEndpoint: a host without a hostname is an error', () => {
    assert.throws(() => validateEndpoint({ ...endpoint(), host: 'http://' }, 'chat'), /is not a usable URL/);
    assert.throws(() => validateEndpoint({ ...endpoint(), host: '' }, 'chat'), /is not a usable URL/);
  });

  await run('readEnv: the old AI_SITE_ name is an error, not silence', () => {
    // Whoever sets `AI_SITE_...` and sees nothing happen thinks the flag works.
    const name = 'TESTFLAG_UNIT';
    delete process.env[`SITEMIND_${name}`];
    delete process.env[`AI_SITE_${name}`];
    assert.equal(readEnv(name), undefined);
    process.env[`AI_SITE_${name}`] = '1';
    try {
      assert.throws(() => readEnv(name), /since the rename the variable is called SITEMIND_/);
      // The new name wins and the old one is then no longer looked at.
      process.env[`SITEMIND_${name}`] = 'new';
      assert.equal(readEnv(name), 'new');
      // An empty value is set and not absent.
      process.env[`SITEMIND_${name}`] = '';
      assert.equal(readEnv(name), '');
    } finally {
      delete process.env[`AI_SITE_${name}`];
      delete process.env[`SITEMIND_${name}`];
    }
  });

  /* ================= extract.ts ================= */

  const state = () => ({ headingPath: [] as string[], anchor: null as string | null, anchorLevel: 0 });

  await run('applyHeading: the heading path follows the level', () => {
    const s = state();
    applyHeading(s, 1, 'Title', undefined);
    assert.deepEqual(s.headingPath, ['Title']);
    applyHeading(s, 2, 'Section', undefined);
    assert.deepEqual(s.headingPath, ['Title', 'Section']);
    applyHeading(s, 2, 'Other section', undefined);
    assert.deepEqual(s.headingPath, ['Title', 'Other section']);
  });

  await run('applyHeading: a skipped level pads instead of inheriting', () => {
    // Going from h2 to h4 must not take over a heading from another branch.
    const s = state();
    applyHeading(s, 2, 'Section', undefined);
    applyHeading(s, 4, 'Deep', undefined);
    assert.deepEqual(s.headingPath, ['', 'Section', '', 'Deep']);
  });

  await run('applyHeading: an own id becomes the anchor for everything below it', () => {
    let s = applyHeading(state(), 2, 'FAQ', 'faq');
    assert.equal(s.anchor, 'faq');
    assert.equal(s.anchorLevel, 2);
    // A deeper heading without an id keeps the anchor of the enclosing section.
    s = applyHeading(s, 3, 'Subquestion', undefined);
    assert.equal(s.anchor, 'faq');
  });

  await run('applyHeading: a sibling without an id does *not* inherit the anchor', () => {
    // Otherwise a "Contact" chunk linked to `#faq` — the anchor of its
    // predecessor at the same level.
    let s = applyHeading(state(), 2, 'FAQ', 'faq');
    s = applyHeading(s, 2, 'Contact', undefined);
    assert.equal(s.anchor, null);
    assert.equal(s.anchorLevel, 0);
    // The same for a higher level.
    let t = applyHeading(state(), 3, 'Deep', 'deep');
    t = applyHeading(t, 2, 'New section', undefined);
    assert.equal(t.anchor, null);
  });

  await run('fenceCode: the fence is longer than the longest run of backticks inside it', () => {
    // Otherwise the code closes itself halfway.
    assert.match(fenceCode('plain code'), /^```\n/);
    const fenced = fenceCode('there is a ``` in here');
    const fence = /^(`+)\n/.exec(fenced)![1]!;
    assert(fence.length >= 4, `fence is ${fence.length} long`);
    assert(fenced.endsWith(`\n${fence}`));
  });

  /* ================= store.ts ================= */

  await run('pageQueries: the id goes before the URL', () => {
    const q = pageQueries({ source: 'a', externalId: 'PROJ-1', url: 'https://x.test/a' });
    assert.equal(q.length, 2);
    assert.match(q[0]!.sql, /external_id = \?/);
    assert.deepEqual(q[0]!.params, ['a', 'PROJ-1']);
  });

  await run('pageQueries: with an id only a legacy row may be taken over', () => {
    // Without `external_id IS NULL` one item hijacks the row of another: two
    // items with the same URL find each other, and the first one wins.
    const withId = pageQueries({ source: 'a', externalId: 'PROJ-1', url: 'https://x.test/a' });
    assert.match(withId[1]!.sql, /external_id IS NULL/);
    const withoutId = pageQueries({ source: 'a', url: 'https://x.test/a' });
    assert.equal(withoutId.length, 1);
    assert.doesNotMatch(withoutId[0]!.sql, /external_id IS NULL/);
  });

  await run('pageQueries: without a url and without an id there is nothing to look up', () => {
    assert.deepEqual(pageQueries({ source: 'a' }), []);
    assert.equal(pageQueries({ source: 'a', externalId: 'x' }).length, 1);
  });

  await run('LruMap: reading moves an entry to the back, so the hottest one stays', () => {
    // Without that move it is FIFO, and then the limit throws away exactly the
    // statements of the startup path.
    const cache = new LruMap<string, number>(3);
    cache.set('a', 1); cache.set('b', 2); cache.set('c', 3);
    assert.equal(cache.get('a'), 1);
    cache.set('d', 4);
    assert.equal(cache.get('b'), undefined, 'b was the oldest and should be gone');
    assert.equal(cache.get('a'), 1);
    assert.equal(cache.get('c'), 3);
    assert.equal(cache.get('d'), 4);
  });

  await run('LruMap: the limit is never exceeded', () => {
    const cache = new LruMap<number, number>(3);
    for (let i = 0; i < 100; i++) cache.set(i, i);
    assert.equal(cache.size, 3);
    assert.deepEqual([...cache.keys()], [97, 98, 99]);
  });

  /** One block from loose vectors. */
  const block = (ids: number[], vectors: number[][]): VectorBlock => {
    const dim = vectors[0]!.length;
    const matrix = new Float32Array(dim * vectors.length);
    vectors.forEach((v, i) => matrix.set(v, i * dim));
    return { ids: Float64Array.from(ids), matrix, dim };
  };

  await run('topKFromBlocks: returns the highest scores in order', () => {
    const b = block([1, 2, 3], [[1, 0], [0.9, 0.1], [0, 1]]);
    const out = topKFromBlocks(Float32Array.from([1, 0]), [b], 2);
    assert.deepEqual(out.map((h) => h.id), [1, 2]);
    assert(out[0]!.score > out[1]!.score);
  });

  await run('topKFromBlocks: fewer vectors than limit gives fewer, not empty slots', () => {
    const out = topKFromBlocks(Float32Array.from([1, 0]), [block([7], [[1, 0]])], 5);
    assert.equal(out.length, 1);
    assert.equal(out[0]!.id, 7);
  });

  await run('topKFromBlocks: a block with a different dimension does not count', () => {
    // That is a block from *another* embed model; comparing those produces a
    // number that means nothing.
    const other = block([9], [[1, 0, 0]]);
    const out = topKFromBlocks(Float32Array.from([1, 0]), [other, block([1], [[1, 0]])], 5);
    assert.deepEqual(out.map((h) => h.id), [1]);
  });

  await run('topKFromBlocks: the pruning never drops a real hit', () => {
    // This is the dangerous kind of bug: an upper bound that is too low throws
    // away correct results *without* anything visibly going wrong. The
    // comparison is therefore against the outcome without pruning, on random
    // data.
    let seed = 42;
    const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648 - 0.5; };
    const blocks: VectorBlock[] = [];
    const all: { id: number; score: number }[] = [];
    const query = Float32Array.from([rnd(), rnd(), rnd(), rnd()]);
    let next = 1;
    for (let b = 0; b < 20; b++) {
      const base = [rnd(), rnd(), rnd(), rnd()];
      const vectors = Array.from({ length: 8 }, () => base.map((x) => x + rnd() * 0.2));
      const ids = vectors.map(() => next++);
      blocks.push(block(ids, vectors));
      vectors.forEach((v, i) => {
        all.push({ id: ids[i]!, score: v.reduce((sum, x, d) => sum + x * query[d]!, 0) });
      });
    }
    const expected = [...all].sort((a, b) => b.score - a.score).slice(0, 10).map((h) => h.id);
    const out = topKFromBlocks(query, blocks, 10).map((h) => h.id);
    assert.deepEqual(out, expected);
  });

  await run('LruMap: setting the same key again does not grow it', () => {
    const cache = new LruMap<string, number>(3);
    for (let i = 0; i < 10; i++) cache.set('a', i);
    assert.equal(cache.size, 1);
    assert.equal(cache.get('a'), 9);
  });

  /* ================= openai.ts ================= */

  await run('foldSystemIntoUser: the system text goes before the first user turn', () => {
    // Gemma-like chat templates refuse the system role with HTTP 400 from the
    // Jinja template.
    const out = foldSystemIntoUser([
      { role: 'system', content: 'Instructions.' },
      { role: 'user', content: 'Question?' },
    ]);
    assert.deepEqual(out, [{ role: 'user', content: 'Instructions.\n\nQuestion?' }]);
  });

  await run('foldSystemIntoUser: multiple system messages are merged', () => {
    const out = foldSystemIntoUser([
      { role: 'system', content: 'One.' },
      { role: 'system', content: 'Two.' },
      { role: 'assistant', content: 'Earlier.' },
      { role: 'user', content: 'Question?' },
    ]);
    assert.equal(out.length, 2);
    assert.equal(out[0]!.role, 'assistant');
    assert.equal(out[1]!.content, 'One.\n\nTwo.\n\nQuestion?');
  });

  await run('foldSystemIntoUser: without a system message everything stays as it is', () => {
    const input = [{ role: 'user' as const, content: 'Question?' }];
    assert.equal(foldSystemIntoUser(input), input);
  });

  await run('foldSystemIntoUser: without a user turn the system text becomes one itself', () => {
    const out = foldSystemIntoUser([{ role: 'system', content: 'Instructions.' }]);
    assert.deepEqual(out, [{ role: 'user', content: 'Instructions.' }]);
  });

  /* ================= provider.ts ================= */

  const cfg = (embed: unknown) => ({
    chat: { host: 'http://h', model: 'chat', protocol: 'openai' },
    embed,
  }) as never;

  await run('modelInfo: without an embed endpoint the search mode is keyword-only', () => {
    // That value drives both the terminal line and the text in the UI.
    assert.equal(modelInfo(cfg(null)).searchMode, 'keyword');
    assert.equal(modelInfo(cfg(null)).embedModel, null);
    assert.equal(modelInfo(cfg({ model: 'bge-m3', protocol: 'ollama' })).searchMode, 'hybrid');
    assert.equal(modelInfo(cfg({ model: 'bge-m3', protocol: 'ollama' })).embedProtocol, 'ollama');
  });

  await run('initialStatus: the initial state is not-ok and carries the same fields', () => {
    const status = initialStatus(cfg(null), 'not connected yet');
    assert.equal(status.ok, false);
    assert.equal(status.message, 'not connected yet');
    assert.equal(status.host, 'http://h');
    assert.equal(status.searchMode, 'keyword');
  });

  /* ================= chunk.ts ================= */

  await run('embeddableText: title and heading as context, then the text', () => {
    // This string is *also* the key on which vectors are reused; if it drifts
    // apart from the embed path, reuse silently falls away.
    assert.equal(embeddableText({ pageTitle: 'Leave', heading: 'Deadlines', text: 'Two weeks.' }),
      'Leave › Deadlines\n\nTwo weeks.');
    assert.equal(embeddableText({ pageTitle: 'Leave', heading: '', text: 'Two weeks.' }),
      'Leave\n\nTwo weeks.');
    // Without a title and heading only the text remains, with no blank lines in
    // front of it.
    assert.equal(embeddableText({ pageTitle: '', heading: '', text: 'Two weeks.' }), 'Two weeks.');
  });

  const chunk = (text: string, extra: Record<string, unknown> = {}) => ({
    url: 'https://x.test/a', anchorUrl: 'https://x.test/a', heading: 'Heading',
    pageTitle: 'Page', text, ordinal: 0, ...extra,
  } as never);

  await run('mergeTinyChunks: small chunks are absorbed into their predecessor', () => {
    const out = mergeTinyChunks([chunk('a'.repeat(500)), chunk('short')], 100);
    assert.equal(out.length, 1);
    assert.match(out[0]!.text, /\nshort$/);
  });

  await run('mergeTinyChunks: only within the same page, heading and anchor', () => {
    // Otherwise text moves to a section it is not in, together with the deep
    // link of that other section.
    for (const other of [{ heading: 'Other heading' }, { anchorUrl: 'https://x.test/a#b' }, { url: 'https://x.test/b' }]) {
      const out = mergeTinyChunks([chunk('a'.repeat(500)), chunk('short', other)], 100);
      assert.equal(out.length, 2, JSON.stringify(other));
    }
  });

  await run('mergeTinyChunks: a heading keeps a short chunk alive', () => {
    // `<h2>Plugins</h2><p>No longer supported in 3.0.</p>` is 34 characters and
    // disappeared entirely, while the heading is exactly the question asked.
    const out = mergeTinyChunks([chunk('No longer supported in 3.0.')], 100);
    assert.equal(out.length, 1);
    // Without a heading the same chunk *is* noise.
    const without = mergeTinyChunks([chunk('No longer supported in 3.0.', { heading: '' })], 100);
    assert.equal(without.length, 1, 'the fallback keeps the last chunk');
    const mixed = mergeTinyChunks([
      chunk('a'.repeat(500), { heading: '' }),
      chunk('menu · home · contact', { heading: '', url: 'https://x.test/b' }),
    ], 100);
    assert.equal(mixed.length, 1);
    assert.match(mixed[0]!.text, /^a+$/);
  });

  await run('mergeTinyChunks: never throws *everything* away', () => {
    // If nothing is left, the noise threshold is the wrong answer: apparently
    // this was all that was on the page.
    const out = mergeTinyChunks([chunk('short', { heading: '' })], 100);
    assert.equal(out.length, 1);
  });

  /* ================= answer.ts ================= */

  await run('parseMode: both spellings, just like the client', () => {
    assert.equal(parseMode({ refs: 'true' }), 'refs');
    assert.equal(parseMode({ mode: 'refs' }), 'refs');
    assert.equal(parseMode({}), 'page');
    assert.equal(parseMode({ refs: 'false' }), 'page');
    assert.equal(parseMode({ self: 'true' }), 'page');
  });

  const hit = (n: number, text: string) => ({
    id: n, pageId: n, url: `https://x.test/${n}`, anchorUrl: `https://x.test/${n}`,
    pageTitle: `Page ${n}`, heading: '', text, source: 'a', sourceTitle: 'A',
    sourceUpdated: null, score: 1 / n, from: { keyword: n, vector: null },
  }) as never;

  const budget = (numCtx: number, maxTokens = 1000) =>
    ({ chat: { numCtx, maxTokens } }) as never;

  await run('selectContext: takes as many passages as the budget allows', () => {
    // Measured with three passages of 3000 characters: a 6000 window gives
    // three, 4000 gives two, 3000 gives one.
    const hits = [1, 2, 3].map((n) => hit(n, String.fromCharCode(96 + n).repeat(3000)));
    assert.equal(selectContext('Question?', hits, budget(6_000), 0, 'FENCE').length, 3);
    assert.equal(selectContext('Question?', hits, budget(4_000), 0, 'FENCE').length, 2);
    assert.equal(selectContext('Question?', hits, budget(3_000), 0, 'FENCE').length, 1);
  });

  await run('selectContext: identical passages from the same page count once', () => {
    // Only identical text within the same page *and* section is redundant.
    const same = [hit(1, 'exactly the same text'), hit(1, 'exactly the same text')];
    assert.equal(selectContext('Question?', same, budget(32_000), 0, 'FENCE').length, 1);
  });

  await run('selectContext: maxTokens counts in full against the budget', () => {
    // The answer has to fit too. Measured with one passage of 40,000 characters
    // in a window of 16,000: 40000, 35213 and 23213 characters.
    const hits = [hit(1, 'a'.repeat(40_000))];
    const length = (maxTokens: number) => selectContext('Question?', hits, budget(16_000, maxTokens), 0, 'FENCE')[0]!.text.length;
    assert(length(8000) < length(4000), `${length(8000)} must be shorter than ${length(4000)}`);
    assert(length(4000) < length(1000), `${length(4000)} must be shorter than ${length(1000)}`);
  });

  await run('selectContext: a single passage that does not fit is truncated, not left out', () => {
    // If we leave it whole, Ollama truncates it itself — and that may hit
    // exactly the instructions at the top of the prompt.
    const out = selectContext('Question?', [hit(1, 'a'.repeat(40_000))], budget(3_000), 0, 'FENCE');
    assert.equal(out.length, 1);
    assert(out[0]!.text.length < 40_000, `not truncated: ${out[0]!.text.length}`);
    assert(out[0]!.text.length > 0);
  });

  await run('selectContext: a window that does not even fit the instructions is an error', () => {
    assert.throws(() => selectContext('Question?', [hit(1, 'x')], budget(1024, 1000), 0, 'FENCE'),
      (err: unknown) => (err as { code?: string }).code === 'error.context');
  });

  /* ================= upload.ts ================= */

  await run('readItem: the url is checked before the id', () => {
    // An item missing both has to report the url: that is the more fundamental
    // error.
    const out = readItem({ body: 'text' }, 0) as { reason: string };
    assert.match(out.reason, /url/);
  });

  await run('readItem: a seconds epoch is refused, milliseconds are not', () => {
    // Anything below 1e11 ms is before 1973 and therefore almost certainly
    // seconds; accepting that silently would push the item to 1970 and let it
    // land at the bottom.
    const base = { id: 'a', url: 'https://x.test/a', body: 'text' };
    const seconds = readItem({ ...base, lastUpdated: 1_700_000_000 }, 0) as { reason?: string };
    assert(seconds.reason, 'seconds epoch was accepted');
    const ms = readItem({ ...base, lastUpdated: 1_700_000_000_000 }, 0) as { lastUpdated?: number };
    assert.equal(ms.lastUpdated, 1_700_000_000_000);
  });

  await run('readItem: a valid item comes out as an UploadItem', () => {
    const out = readItem({ id: 'a', url: 'https://x.test/a', body: 'text', title: 'T' }, 0) as { id: string; reason?: string };
    assert.equal(out.reason, undefined);
    assert.equal(out.id, 'a');
  });

  /* ================= connection.ts ================= */

  // A connection without a model server: `connect` is a stub, the store only
  // answers what `runConnect` logs. The console is muted because `runConnect`
  // prints its startup lines there.
  const connCfg = { chat: { host: 'http://h', model: 'chat', protocol: 'openai' },
    embed: { host: 'http://h', model: 'e', protocol: 'openai' } } as never;
  const connStore = { hasFts: true,
    stats: () => ({ pages: 0, chunks: 0, lastIndexedAt: null, sources: [] }) } as never;
  const okStatus = { ...initialStatus(connCfg, ''), ok: true };
  const muted = async <T,>(fn: () => Promise<T>): Promise<T> => {
    const { log, error } = console;
    console.log = () => {};
    console.error = () => {};
    try { return await fn(); } finally { console.log = log; console.error = error; }
  };

  await run('ModelConnection: a failure from before a successful reconnect does not mark offline', () => muted(async () => {
    // A question that hit its deadline after 120 s while the reconnect had
    // already succeeded put the app offline for everybody, on an error that
    // proved nothing about the current connection.
    const conn = new ModelConnection(connCfg, connStore, true, {
      describe: (e) => ({ message: (e as Error).message }),
      connect: async () => okStatus,
    });
    try {
      const before = conn.generation;
      assert((await conn.connect()).ok);
      assert.equal(conn.generation, before + 1);
      conn.noteFailure(new ModelError('refused'), before);
      assert.equal(conn.status.ok, true, 'an old generation put the app offline');
      assert.equal(conn.reconnectPending, false);
      // The same error on the current generation does count.
      conn.noteFailure(new ModelError('refused'));
      assert.equal(conn.status.ok, false);
      assert.equal(conn.status.message, 'refused');
      assert.equal(conn.reconnectPending, true);
    } finally {
      conn.close();
    }
  }));

  await run('ModelConnection: a non-ModelError from connect is caught and retried, not thrown', () => muted(async () => {
    // `connect()` rethrows everything that is not a ModelError, and the retry
    // timer calls this with `void`: an escaping rejection ends the process
    // without the onClose hook, so with an uncheckpointed WAL. Reachable with
    // a QueueFullError from the warmup during a bulk upload.
    let calls = 0;
    const conn = new ModelConnection(connCfg, connStore, true, {
      describe: (e) => ({ message: (e as Error).message }),
      connect: async () => {
        calls++;
        if (calls === 1) throw new TypeError('queue full');
        return okStatus;
      },
      reconnectIntervalMs: 5,
    });
    try {
      const status = await conn.connect();
      assert.equal(status.ok, false);
      assert.equal(status.message, 'queue full');
      assert.equal(conn.reconnectPending, true, 'no retry was scheduled');
      for (let i = 0; i < 100 && !conn.status.ok; i++) await new Promise((r) => setTimeout(r, 5));
      assert.equal(calls, 2);
      assert.equal(conn.status.ok, true);
      assert.equal(conn.generation, 1);
    } finally {
      conn.close();
    }
  }));

  await run('ModelConnection: after close() a failed attempt schedules nothing', () => muted(async () => {
    // A retry timer after shutdown would reconnect against a closed store.
    const conn = new ModelConnection(connCfg, connStore, true, {
      describe: (e) => ({ message: (e as Error).message }),
      connect: async () => { throw new TypeError('boom'); },
    });
    conn.close();
    await conn.connect();
    assert.equal(conn.reconnectPending, false);
  }));
}
