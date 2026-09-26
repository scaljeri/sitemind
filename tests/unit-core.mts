/**
 * Unit tests for the decisions that, before this round, could only be reached
 * through a running app, a real SQLite database or a model server.
 *
 * They are grouped per module and not per kind of test: if someone later
 * changes one of these functions, the test belongs right next to it.
 */
import assert from 'node:assert/strict';
import { truncateToBudget, stripSkillPreamble, tokenCost } from '../src/answer.js';
import { retryDelayMs, maySplit, takeBatch } from '../src/embed-batcher.js';
import { decideReuse, isUnchanged } from '../src/ingest.js';
import { IDLE_TIMEOUT_MS, ModelError, hintForStatus, isCompleteFinish, readTimeout, unwrapError } from '../src/model.js';
import { findModel, looksLikeSystemRoleError, modelAvailable, shouldPreload } from '../src/provider.js';
import { attachChunks, isExhausted, passageKey, rankCandidates, rrfFuse } from '../src/search.js';
import { cacheDecision, rewriteAnchor, mayCache, needsFtsRebuild, passageDigest, type PassageRef, type StoredChunk } from '../src/store.js';
import { restartDecision } from '../src/search-worker-client.js';
import { checkTypes, readSources, mergeSection, normalizeHost, readText, checkCrossFields, type ChatEndpoint } from '../src/config.js';
import { createShutdown } from '../src/shutdown.js';
import { applyHeadingAnchors } from '../src/upload.js';
import { splitOversized } from '../src/chunk.js';
import { fenceCode } from '../src/extract.js';
import { type Check, runner } from './harness.mjs';

export async function testUnitCore(check: Check): Promise<void> {
  const run = runner(check);

  /* ================= answer.ts ================= */

  await run('tokenCost: never underestimates the measured bytes-per-token anchors', () => {
    // ~3 bytes per token holds for prose. Measured upper bounds for other
    // shapes: markdown table 2.68, id list 2.09, minified JSON 1.89 — exactly
    // what a Confluence or Jira export produces. The budget counts 3 bytes per
    // token, so a shape with r bytes per token must cost at least 3/r × bytes.
    const anchors: [string, string, number][] = [
      ['prose', 'Leave requests are submitted through the human resources department portal.', 3],
      ['markdown table', '| Name | Status | Owner | Updated |\n|---|---|---|---|\n| Plugins | Supported | Jan de Vries | 2026-01-12 |\n| Themes | Deprecated | Anna | 2025-11-03 |', 2.68],
      ['id list', 'PROJ-123, PROJ-124, PROJ-125, PROJ-1260, OPS-77, OPS-78, SEC-9001, SEC-9002', 2.09],
      ['hex list', 'a3f9c2e1 7b4d0f88 19ce22ab 00ff13c4 d2e9a7b1 4c6e8f02', 2.09],
      ['minified JSON', '{"id":"PROJ-123","fields":{"status":{"name":"Open"},"labels":["a","b"],"priority":{"id":"3"}}}', 1.89],
      ['tiny JSON', '{"a":1,"b":[2,3],"c":{"d":"e"}}', 1.89],
    ];
    for (const [name, text, bytesPerToken] of anchors) {
      const needed = Buffer.byteLength(text) * 3 / bytesPerToken;
      assert(tokenCost(text) >= needed, `${name}: ${tokenCost(text)} < ${needed.toFixed(1)}`);
    }
    // And prose is not punished for its full stop: at most 10 % over.
    const prose = anchors[0]![1];
    assert(tokenCost(prose) <= Buffer.byteLength(prose) * 1.1);
  });

  await run('tokenCost: an id list at exactly 20 % punctuation no longer counts as prose', () => {
    // The old threshold was `dense > 0.2`: this list sat on it, counted 1×,
    // and one more comma doubled it.
    const ids = 'PROJ-123, PROJ-124, PROJ-125, PROJ-1260, OPS-77, OPS-78, SEC-9001, SEC-9002';
    assert(tokenCost(ids) > Buffer.byteLength(ids) * 1.4);
  });

  await run('tokenCost: the factor rises smoothly with density, without a jump', () => {
    // 100 characters, from 0 to 50 punctuation marks: one extra mark may move
    // the cost by a few bytes, never by double.
    let previous = tokenCost('a'.repeat(100));
    for (let marks = 1; marks <= 50; marks++) {
      const cost = tokenCost('-'.repeat(marks) + 'a'.repeat(100 - marks));
      assert(cost >= previous, `not monotonic at ${marks}`);
      assert(cost - previous <= 5, `jump of ${cost - previous} at ${marks} marks`);
      previous = cost;
    }
  });

  await run('tokenCost: empty text is zero and not NaN', () => {
    // Without the `!text.length` guard it divides by zero.
    assert.equal(tokenCost(''), 0);
    assert(Number.isFinite(tokenCost('')));
  });

  await run('tokenCost: multibyte characters count as bytes, not as characters', () => {
    // Underestimating costs you the system prompt: Ollama truncates at the
    // front, vLLM refuses with HTTP 400.
    assert.equal(tokenCost('éé'), 4);
    assert(tokenCost('日本語のテキストです') > '日本語のテキストです'.length);
  });

  await run('truncateToBudget: never cuts in the middle of a multibyte character', () => {
    // Cutting on bytes without walking per code point yields half a character,
    // and that ends up in the prompt as a replacement character.
    for (const budget of [1, 2, 3, 4, 5, 6, 7]) {
      const out = truncateToBudget('😀😀', budget);
      assert(!out.includes('�'), `budget ${budget}: ${JSON.stringify(out)}`);
      assert(Buffer.byteLength(out) <= budget);
    }
  });

  await run('truncateToBudget: also fits the dense measure and not just the bytes', () => {
    // Truncating on bytes can still push a dense chunk over the budget, because
    // `tokenCost` counts double there. Without that second step the gain of the
    // estimate falls away exactly here.
    const dense = '{"a":1},'.repeat(50);
    const out = truncateToBudget(dense, 100);
    assert(tokenCost(out) <= 100, `${tokenCost(out)} > 100`);
  });

  await run('truncateToBudget: keeps the longest prefix that fits, not half of it', () => {
    // Halving threw away up to half of a chunk that was only a few bytes over.
    for (const text of ['{"a":1},'.repeat(50), 'word '.repeat(200), 'é'.repeat(300)]) {
      for (const budget of [37, 100, 333]) {
        const out = truncateToBudget(text, budget);
        assert(text.startsWith(out));
        assert(tokenCost(out) <= budget, `${tokenCost(out)} > ${budget}`);
        const oneMore = [...text].slice(0, [...out].length + 1).join('');
        assert(oneMore === out || tokenCost(oneMore) > budget,
          `${JSON.stringify(text.slice(0, 10))} at ${budget}: ${[...out].length} chars kept, one more still fits`);
      }
    }
  });

  await run('truncateToBudget: if the whole thing fits, the whole thing stays', () => {
    assert.equal(truncateToBudget('short piece of text', 1000), 'short piece of text');
    assert.equal(truncateToBudget('', 1000), '');
  });

  await run('stripSkillPreamble: measures the separator line instead of assuming it', () => {
    // This used to be `raw.slice(marker + 4)` — the length of "---\n" — while
    // the regex also allows `--- ` and CRLF. That left a stray character at the
    // top of the system prompt, or ate the first character of the instructions.
    assert.equal(stripSkillPreamble('intro\n---\nDo this.'), 'Do this.');
    assert.equal(stripSkillPreamble('intro\r\n---\r\nDo this.'), 'Do this.');
    assert.equal(stripSkillPreamble('intro\n--- \nDo this.'), 'Do this.');
    assert.equal(stripSkillPreamble('intro\n---\t\nDo this.'), 'Do this.');
  });

  await run('stripSkillPreamble: without a separator line the whole file stays', () => {
    assert.equal(stripSkillPreamble('  Do this.  '), 'Do this.');
    assert.equal(stripSkillPreamble(''), '');
    // A dash line of four does not count as a separator.
    assert.equal(stripSkillPreamble('intro\n----\nDo this.'), 'intro\n----\nDo this.');
  });

  /* ================= embed-batcher.ts ================= */

  await run('retryDelayMs: only on nothing, on busy or on a crashed server', () => {
    assert.equal(retryDelayMs(new ModelError('gone', undefined, null), 0, false), 1000);
    assert.equal(retryDelayMs(new ModelError('busy', undefined, 429), 0, false), 1000);
    assert.equal(retryDelayMs(new ModelError('broken', undefined, 500), 1, false), 3000);
    // A 400 or 422 is about the input and comes back exactly the same.
    assert.equal(retryDelayMs(new ModelError('bad', undefined, 400), 0, false), null);
    assert.equal(retryDelayMs(new ModelError('too large', undefined, 413), 0, false), null);
    assert.equal(retryDelayMs(new TypeError('something else'), 0, false), null);
  });

  await run('retryDelayMs: the backoff runs out and then stops; never undefined in delay()', () => {
    // `[1000, 3000][attempt]!` gave `undefined` on attempt 2 if the guard on
    // `attempt >= 2` were ever to shift.
    assert.equal(retryDelayMs(new ModelError('gone', undefined, null), 2, false), null);
    assert.equal(retryDelayMs(new ModelError('gone', undefined, null), 99, false), null);
  });

  await run('retryDelayMs: a cancelled consumer gets no retry', () => {
    assert.equal(retryDelayMs(new ModelError('gone', undefined, null), 0, true), null);
  });

  await run('maySplit: isolates one broken input, and never on a single item', () => {
    for (const status of [400, 413, 422]) {
      assert.equal(maySplit(new ModelError('x', undefined, status), 8), true, String(status));
      assert.equal(maySplit(new ModelError('x', undefined, status), 1), false, String(status));
    }
    assert.equal(maySplit(new ModelError('x', undefined, 500), 8), false);
    assert.equal(maySplit(new TypeError('x'), 8), false);
  });

  await run('takeBatch: respects both the count and the byte budget', () => {
    const make = (n: number, bytes: number) => Array.from({ length: n }, (_, i) => ({ id: i, bytes }));
    const queue = make(10, 100);
    assert.equal(takeBatch(queue, 3, 10_000).length, 3);
    assert.equal(queue.length, 7);
    assert.equal(takeBatch(queue, 32, 250).length, 2);
  });

  await run('takeBatch: one oversized text goes on its own instead of jamming the queue', () => {
    // Without the `entries.length &&` guard its turn never comes: that is a
    // hang, not an error.
    const queue = [{ bytes: 10_000 }, { bytes: 10 }];
    const batch = takeBatch(queue, 32, 128);
    assert.equal(batch.length, 1);
    assert.equal(batch[0]!.bytes, 10_000);
    assert.equal(queue.length, 1);
  });

  await run('takeBatch: an empty queue gives an empty batch', () => {
    assert.deepEqual(takeBatch([], 32, 128), []);
  });

  /* ================= ingest.ts ================= */

  const known = {
    hash: 'h1', inputHash: 'f1', embedModel: 'bge-m3', url: 'https://x.test/a',
  };

  await run('decideReuse: an equal fingerprint means the same document', () => {
    // Without this a nightly run of 4000 items went through renderMarkdown 4000
    // times only to say `skipped` 3980 times afterwards.
    assert.equal(decideReuse(known, known.url, 'f1', 'bge-m3', false).reuseHash, true);
  });

  await run('decideReuse: each of the five conditions can reject it on its own', () => {
    assert.equal(decideReuse(null, known.url, 'f1', 'bge-m3', false).reuseHash, false);
    assert.equal(decideReuse({ ...known, hash: null }, known.url, 'f1', 'bge-m3', false).reuseHash, false);
    assert.equal(decideReuse(known, known.url, 'other', 'bge-m3', false).reuseHash, false);
    assert.equal(decideReuse(known, known.url, 'f1', 'mxbai', false).reuseHash, false);
    assert.equal(decideReuse(known, 'https://x.test/moved', 'f1', 'bge-m3', false).reuseHash, false);
    assert.equal(decideReuse(known, known.url, 'f1', 'bge-m3', true).reuseHash, false);
  });

  await run('isUnchanged: URL, model and content hash must all three match', () => {
    assert.equal(isUnchanged(known, known.url, 'bge-m3', 'h1'), true);
    assert.equal(isUnchanged(known, 'https://x.test/moved', 'bge-m3', 'h1'), false);
    assert.equal(isUnchanged(known, known.url, 'mxbai', 'h1'), false);
    assert.equal(isUnchanged(known, known.url, 'bge-m3', 'h2'), false);
    assert.equal(isUnchanged(null, known.url, 'bge-m3', 'h1'), false);
  });

  /* ================= model.ts ================= */

  await run('unwrapError: knows both shapes and falls back on the raw text', () => {
    assert.equal(unwrapError('{"error":"model not found"}'), 'model not found');
    assert.equal(unwrapError('{"error":{"message":"bad request","type":"invalid"}}'), 'bad request');
    assert.equal(unwrapError('plain text'), 'plain text');
    assert.equal(unwrapError('{"something":"other"}'), '{"something":"other"}');
  });

  await run('unwrapError: truncated JSON does not throw, because the body gets truncated', () => {
    // The caller cuts at 8192 bytes; half a JSON object is therefore reachable.
    assert.equal(unwrapError('{"error":{"message":"bad req'), '{"error":{"message":"bad req');
    assert.equal(unwrapError(''), '');
  });

  await run('hintForStatus: the next step differs per protocol', () => {
    // `ollama pull` against someone running vLLM is the wrong next step, and
    // that message goes to the visitor untranslated.
    assert.match(hintForStatus(404, 'ollama')!, /ollama pull/);
    assert.doesNotMatch(hintForStatus(404, 'openai')!, /ollama/);
    assert.match(hintForStatus(404, 'openai')!, /v1\/models/);
    assert.match(hintForStatus(400, 'ollama')!, /keepAlive/);
    assert.match(hintForStatus(400, 'openai')!, /system role/);
  });

  await run('hintForStatus: 5xx is the only open-ended branch, the rest stays silent', () => {
    assert.match(hintForStatus(500, 'ollama')!, /server log/);
    assert.match(hintForStatus(503, 'openai')!, /server log/);
    assert.equal(hintForStatus(200, 'ollama'), undefined);
    assert.equal(hintForStatus(401, 'openai'), undefined);
    assert.equal(hintForStatus(429, 'ollama'), undefined);
  });

  /* ================= provider.ts ================= */

  await run('modelAvailable: without a tag any variant is allowed', () => {
    assert.equal(modelAvailable(['qwen2.5:32b'], 'qwen2.5'), true);
    assert.equal(modelAvailable(['qwen2.5'], 'qwen2.5'), true);
  });

  await run('modelAvailable: with a tag that tag really has to be there', () => {
    // Otherwise `qwen2.5:32b` approves the requested `qwen2.5:7b`, and the
    // error only surfaces as a 404 on the first question.
    assert.equal(modelAvailable(['qwen2.5:32b'], 'qwen2.5:7b'), false);
    assert.equal(modelAvailable(['qwen2.5:32b', 'qwen2.5:7b'], 'qwen2.5:7b'), true);
    // A name without a tag in the list is called `latest`, because that is how
    // Ollama serves it.
    assert.equal(modelAvailable(['qwen2.5'], 'qwen2.5:latest'), true);
    assert.equal(modelAvailable(['qwen2.5'], 'qwen2.5:7b'), false);
    assert.equal(modelAvailable([], 'qwen2.5'), false);
    // A different base name never counts, not even if it starts with it.
    assert.equal(modelAvailable(['qwen2.5-coder:7b'], 'qwen2.5:7b'), false);
  });

  await run('findModel: an exact tag wins over the first variant of the same family', () => {
    // Family-only matching let the first listed variant decide the thinking
    // capability for all of them.
    const models = [
      { name: 'qwen3:8b', capabilities: [] as string[] },
      { name: 'qwen3:32b', capabilities: ['thinking'] },
      { name: 'llama3', capabilities: [] as string[] },
    ];
    assert.equal(findModel(models, 'qwen3:32b')?.name, 'qwen3:32b');
    // A missing tag is `latest`, on either side.
    assert.equal(findModel(models, 'llama3:latest')?.name, 'llama3');
    assert.equal(findModel([{ name: 'llama3:latest' }], 'llama3')?.name, 'llama3:latest');
    // Only without an exact entry does the family decide.
    assert.equal(findModel(models, 'qwen3:14b')?.name, 'qwen3:8b');
    assert.equal(findModel(models, 'mistral'), undefined);
  });

  await run('isCompleteFinish: stop, eos_token, stop_sequence and end_turn are natural endings', () => {
    // Only `stop` counted, so every TGI answer (`eos_token`) was reported as
    // incomplete.
    for (const reason of ['stop', 'eos_token', 'stop_sequence', 'end_turn']) assert.equal(isCompleteFinish(reason), true, reason);
    for (const reason of ['length', 'content_filter', '', null, undefined]) assert.equal(isCompleteFinish(reason), false, String(reason));
  });

  await run('readTimeout: the first-token budget until content arrives, then the idle limit', () => {
    // The idle limit of 60 s started right after the headers, so a vLLM that
    // sent its headers at once and evaluated a long prompt for 90 s was cut off.
    assert.deepEqual(readTimeout({ firstTokenBy: 1_000_000 + 500_000 }, 1_000_000), { ms: 500_000, firstToken: true });
    assert.deepEqual(readTimeout({ firstTokenBy: 0 }, 1_000_000), { ms: IDLE_TIMEOUT_MS, firstToken: false });
    assert.deepEqual(readTimeout(undefined, 1_000_000), { ms: IDLE_TIMEOUT_MS, firstToken: false });
    // An exhausted budget fires at once instead of never.
    assert.equal(readTimeout({ firstTokenBy: 5 }, 1_000_000).ms, 1);
  });

  await run('shouldPreload: Ollama only, and only when switched on', () => {
    const ep = { protocol: 'ollama', preload: true } as ChatEndpoint;
    assert.equal(shouldPreload(ep), true);
    assert.equal(shouldPreload({ ...ep, preload: false }), false);
    // An OpenAI server keeps its model loaded and has no load-only request.
    assert.equal(shouldPreload({ ...ep, protocol: 'openai' }), false);
  });

  await run('looksLikeSystemRoleError: only a 400 that is about the system role', () => {
    assert.equal(looksLikeSystemRoleError(new ModelError('System role not supported', undefined, 400)), true);
    assert.equal(looksLikeSystemRoleError(new ModelError('system role not supported', undefined, 400)), true);
    // A 400 about something else must not provoke a second attempt: that turns
    // `foldSystem` on process-wide for every later visitor.
    assert.equal(looksLikeSystemRoleError(new ModelError('context length exceeded', undefined, 400)), false);
    assert.equal(looksLikeSystemRoleError(new ModelError('System role not supported', undefined, 500)), false);
    assert.equal(looksLikeSystemRoleError(new TypeError('system')), false);
  });

  /* ================= search.ts ================= */

  const chunk = (id: number, text: string, heading = '') => [id, {
    source: 'a', pageId: id, url: `https://x.test/${id}`, heading, text,
  }] as const;

  await run('rrfFuse: the score is weight / (k + rank), with rank starting at 1', () => {
    const chunks = new Map([chunk(1, 'one'), chunk(2, 'two')]);
    const out = rrfFuse([{ hits: [{ id: 1, score: 9 }, { id: 2, score: 8 }], field: 'vector', weight: 1 }], chunks, 60);
    assert.equal(out.get(1)!.score, 1 / 61);
    assert.equal(out.get(2)!.score, 1 / 62);
    assert.equal(out.get(1)!.vector, 1);
    assert.equal(out.get(1)!.keyword, null);
  });

  await run('rrfFuse: two lists add up on the same row', () => {
    const chunks = new Map([chunk(1, 'one'), chunk(2, 'two')]);
    const out = rrfFuse([
      { hits: [{ id: 1, score: 9 }], field: 'vector', weight: 1 },
      { hits: [{ id: 1, score: 5 }], field: 'keyword', weight: 1 },
    ], chunks, 60);
    assert.equal(out.get(1)!.score, 2 / 61);
    assert.equal(out.get(1)!.vector, 1);
    assert.equal(out.get(1)!.keyword, 1);
  });

  await run('rrfFuse: a dropped duplicate does not consume a rank', () => {
    // Otherwise everything below the duplicate drops a step for no reason.
    const chunks = new Map([chunk(1, 'same'), chunk(2, 'same'), chunk(3, 'other')]);
    // Do 1 and 2 carry the same text within the same page? No — the pageId
    // differs, so they are *not* duplicates. Make them so:
    const duplicate = new Map([
      [1, { source: 'a', pageId: 7, url: 'u', heading: 'k', text: 'same' }],
      [2, { source: 'a', pageId: 7, url: 'u', heading: 'k', text: 'same' }],
      [3, { source: 'a', pageId: 8, url: 'v', heading: 'k', text: 'other' }],
    ]);
    assert.equal(passageKey(duplicate.get(1)!), passageKey(duplicate.get(2)!));
    const out = rrfFuse([{ hits: [{ id: 1, score: 9 }, { id: 2, score: 8 }, { id: 3, score: 7 }],
      field: 'vector', weight: 1 }], duplicate, 60);
    assert.equal(out.size, 2);
    // 3 sits at rank 2 and not at rank 3.
    assert.equal(out.get(3)!.vector, 2);
    assert.equal(out.get(3)!.score, 1 / 62);
    assert.equal(chunks.size, 3);
  });

  await run('rrfFuse: the first id seen represents the passage in both lists', () => {
    // Otherwise two lists make two half scores on two rows instead of one whole
    // score on one row.
    const duplicate = new Map([
      [1, { source: 'a', pageId: 7, url: 'u', heading: 'k', text: 'same' }],
      [2, { source: 'a', pageId: 7, url: 'u', heading: 'k', text: 'same' }],
    ]);
    const out = rrfFuse([
      { hits: [{ id: 1, score: 9 }], field: 'vector', weight: 1 },
      { hits: [{ id: 2, score: 9 }], field: 'keyword', weight: 1 },
    ], duplicate, 60);
    assert.equal(out.size, 1);
    assert.equal(out.get(1)!.score, 2 / 61);
  });

  await run('rrfFuse: an id without a chunk is skipped', () => {
    const chunks = new Map([chunk(1, 'one')]);
    const out = rrfFuse([{ hits: [{ id: 99, score: 9 }, { id: 1, score: 8 }], field: 'vector', weight: 1 }], chunks, 60);
    assert.equal(out.size, 1);
    assert.equal(out.get(1)!.vector, 1);
  });

  await run('isExhausted: stops the doubling as soon as there is nothing left to fetch', () => {
    // Besides the ceiling this is the only brake on the `for (;;)`.
    assert.equal(isExhausted(5, 5, 5, 10), true);
    assert.equal(isExhausted(10, 5, 5, 10), false);
    assert.equal(isExhausted(5, 10, 10, 10), false);
    // A full vector list where hits fell away on minVectorScore: fetching more
    // is pointless, because those score lower by definition.
    assert.equal(isExhausted(5, 10, 4, 10), true);
  });

  // Page 7 section 'k' holds the same text twice (ids 1 and 2); 3..6 are distinct.
  const ref = (pageId: number, text: string, sourceUpdated: number | null = null): PassageRef =>
    ({ pageId, source: 'a', heading: 'k', digest: passageDigest(text), sourceUpdated });
  const refs = () => new Map<number, PassageRef>([
    [1, ref(7, 'same')], [2, ref(7, 'same')], [3, ref(8, 'three')], [4, ref(9, 'four')],
    [5, ref(10, 'five')], [6, ref(11, 'six')],
  ]);
  const hitsOf = (...ids: number[]) => ids.map((id, i) => ({ id, score: 100 - i }));
  const rank = { topK: 2, minScore: 0, minVectorScore: 0, recencyBoost: 0, recencyHalfLifeDays: 180, candidates: 2, ceiling: 8 };

  await run('rankCandidates: a widening round reads a prefix, not a new search', () => {
    // The old loop asked the store again per round, redoing the vector scan up
    // to four times. Round 1 (limit 2) sees ids 1 and 2 — one passage, fewer
    // than topK and not exhausted; round 2 (limit 4) reaches id 3.
    const out = rankCandidates({ vectorHits: [], keywordHits: hitsOf(1, 2, 3, 4) }, refs(), rank);
    assert.deepEqual('hits' in out && out.hits.map((h) => h.id), [1, 3]);
    // The duplicate did not consume a rank: 3 is keyword rank 2.
    assert.equal('hits' in out && out.hits[1]!.keyword, 2);
  });

  await run('rankCandidates: the budget stays bounded when every candidate is redundant', () => {
    const out = rankCandidates({ vectorHits: [], keywordHits: hitsOf(1, 2, 1, 2, 1, 2, 1, 2) }, refs(), rank);
    assert.deepEqual('hits' in out && out.hits.map((h) => h.id), [1]);
  });

  await run('rankCandidates: a round without refs names what it misses; a gone id is not missing', () => {
    const partial = new Map([...refs()].filter(([id]) => id <= 2));
    const lists = { vectorHits: [], keywordHits: hitsOf(1, 2, 3, 4) };
    assert.deepEqual(rankCandidates(lists, partial, rank), { missing: [3, 4] });
    const out = rankCandidates(lists, partial, rank, Date.now(), new Set([3, 4]));
    // Nothing further to find: the prefix grows to the ceiling and stops.
    assert.deepEqual('hits' in out && out.hits.map((h) => h.id), [1]);
  });

  await run('rankCandidates: minVectorScore before fusion, minScore before the recency weighting', () => {
    const now = Date.parse('2026-09-26');
    const dated = refs();
    dated.set(4, ref(9, 'four', now));
    const lists = { vectorHits: [{ id: 3, score: 0.9 }, { id: 5, score: 0.2 }], keywordHits: hitsOf(4) };
    const out = rankCandidates(lists, dated, { ...rank, topK: 3, minVectorScore: 0.3, recencyBoost: 0.5 }, now);
    // 5 fell away on its cosine; 4 and 3 tie on rank 1, and the fresh 4 wins.
    assert.deepEqual('hits' in out && out.hits.map((h) => h.id), [4, 3]);
    // minScore on the fused 1/61: the weighting (x1.5) must not lift 4 over it.
    const strict = rankCandidates(lists, dated, { ...rank, minScore: 1 / 60, recencyBoost: 0.5 }, now);
    assert.deepEqual('hits' in strict && strict.hits, []);
  });

  await run('attachChunks: a chunk id that now holds other text is stale, not cited', () => {
    // SQLite hands the highest rowids out again after a delete, so between the
    // ranking and the fetch an id can come to mean another passage.
    const chunk = (id: number, pageId: number, text: string): StoredChunk => ({
      id, pageId, url: 'u', anchorUrl: 'u', pageTitle: 't', heading: 'k', text, source: 'a', sourceTitle: 'A', sourceUpdated: null,
    });
    const ranked = [3, 4, 5].map((id) => ({ id, score: 1, keyword: 1, vector: null }));
    const fine = attachChunks(ranked, refs(), new Map([[3, chunk(3, 8, ' three ')], [4, chunk(4, 9, 'four')], [5, chunk(5, 10, 'five')]]));
    assert.equal(fine.stale, false);
    assert.deepEqual(fine.hits.map((h) => h.id), [3, 4, 5]);
    const changed = attachChunks(ranked, refs(), new Map([[3, chunk(3, 8, 'other')], [4, chunk(4, 99, 'four')]]));
    assert.equal(changed.stale, true);
    assert.deepEqual(changed.hits, []);
  });

  /* ================= store.ts ================= */

  await run('needsFtsRebuild: the flag or a count difference, not the count alone', () => {
    // The old version looked only at the counts and missed every divergence
    // with an equal number of rows.
    assert.equal(needsFtsRebuild(true, 100, 100), true);
    assert.equal(needsFtsRebuild(false, 100, 99), true);
    assert.equal(needsFtsRebuild(false, 100, 100), false);
    assert.equal(needsFtsRebuild(false, 0, 0), false);
  });

  const cache = { model: 'bge-m3', revision: 5, dataVersion: 12 };

  await run('cacheDecision: unchanged means reuse', () => {
    assert.equal(cacheDecision(cache, 'bge-m3', 5, 12), 'reuse');
  });

  await run('cacheDecision: a higher revision invalidates only the changed pages', () => {
    assert.equal(cacheDecision(cache, 'bge-m3', 6, 13), 'invalidate');
  });

  await run('cacheDecision: empty, a different model or a rolled-back revision is a reset', () => {
    assert.equal(cacheDecision(null, 'bge-m3', 5, 12), 'reset');
    assert.equal(cacheDecision(cache, 'mxbai', 5, 12), 'reset');
    assert.equal(cacheDecision(cache, 'bge-m3', 4, 12), 'reset');
  });

  await run('cacheDecision: a foreign writer is a reset, because we do not know what changed', () => {
    // data_version moved up while vectorRevision stayed the same.
    assert.equal(cacheDecision(cache, 'bge-m3', 5, 13), 'reset');
    // Our own writes bump both; that is simply an invalidate.
    assert.equal(cacheDecision(cache, 'bge-m3', 6, 12), 'invalidate');
  });

  await run('mayCache: full is full, and zero bytes is not kept', () => {
    // Nothing is evicted on purpose: under a sequential scan LRU throws away
    // exactly what is due again a few steps later (measured: 5% hit rate
    // instead of 50%).
    assert.equal(mayCache(0, 100, 1000), true);
    assert.equal(mayCache(900, 100, 1000), true);
    assert.equal(mayCache(901, 100, 1000), false);
    assert.equal(mayCache(0, 0, 1000), false);
    assert.equal(mayCache(0, 100, 0), false);
  });

  await run('rewriteAnchor: the fragment moves along with the page', () => {
    assert.equal(rewriteAnchor('https://old.test/a', 'https://new.test/b', 'https://old.test/a#heading'),
      'https://new.test/b#heading');
    assert.equal(rewriteAnchor('https://old.test/a', 'https://new.test/b', 'https://old.test/a'),
      'https://new.test/b');
  });

  await run('rewriteAnchor: if the prefix does not fit, it becomes the top of the page', () => {
    // Sticking a fragment onto a different URL would produce a link that goes
    // nowhere; the top of the page is the honest answer.
    assert.equal(rewriteAnchor('https://old.test/a', 'https://new.test/b', 'https://something/other#heading'),
      'https://new.test/b');
  });

  /* ================= search-worker-client.ts ================= */

  await run('restartDecision: do not restart while shutting down', () => {
    // Otherwise a clean shutdown is a restart loop.
    assert.equal(restartDecision(true, 0, 5, 'exit 0').action, 'stop');
  });

  await run('restartDecision: restart up to the limit, then give up', () => {
    // The worker carries the vector matrices, so OOM is the most likely end
    // here — and that is exactly what is recoverable.
    for (let n = 0; n < 5; n++) {
      const decision = restartDecision(false, n, 5, 'OOM');
      assert.equal(decision.action, 'restart', `attempt ${n}`);
      assert.match((decision as { message: string }).message, new RegExp(`restart ${n + 1}/5`));
    }
    const givenUp = restartDecision(false, 5, 5, 'OOM');
    assert.equal(givenUp.action, 'giveUp');
    assert.match((givenUp as { message: string }).message, /stopped 5× in a row \(OOM\)/);
  });

  /* ================= config.ts ================= */

  await run('normalizeHost: host:port is allowed, because fetch wants a full URL', () => {
    assert.equal(normalizeHost('localhost:11434'), 'http://localhost:11434');
    assert.equal(normalizeHost('  localhost:11434  '), 'http://localhost:11434');
    assert.equal(normalizeHost('http://x.test'), 'http://x.test');
    assert.equal(normalizeHost('HTTPS://x.test'), 'HTTPS://x.test');
  });

  await run('mergeSection: returns a copy and leaves the defaults untouched', () => {
    // Otherwise a later override pollutes the module-global DEFAULTS object,
    // and you only notice that on the second loadConfig in one process.
    const base = { host: 'a', port: 1 };
    const out = mergeSection(base, { host: 'b' }, 'chat', 'test.json');
    assert.deepEqual(out, { host: 'b', port: 1 });
    assert.deepEqual(base, { host: 'a', port: 1 });
    assert.notEqual(out, base);
  });

  await run('mergeSection: an unknown key is an error, not silence', () => {
    // `"timeoutms": 1` loaded without a single word, with the default in it.
    assert.throws(() => mergeSection({ timeoutMs: 1 }, { timeoutms: 2 }, 'chat', 'test.json'),
      /Unknown key "chat\.timeoutms"/);
    assert.throws(() => mergeSection({ a: 1, b: 2 }, { c: 3, d: 4 }, 'chat', 'test.json'),
      /Unknown keys "chat\.c", "chat\.d"/);
  });

  await run('mergeSection: absent is fine, anything other than an object is not', () => {
    assert.deepEqual(mergeSection({ a: 1 }, undefined, 'chat', 'test.json'), { a: 1 });
    assert.throws(() => mergeSection({ a: 1 }, 'text', 'chat', 'test.json'), /must be an object/);
    assert.throws(() => mergeSection({ a: 1 }, [1], 'chat', 'test.json'), /must be an object/);
    assert.throws(() => mergeSection({ a: 1 }, null, 'chat', 'test.json'), /must be an object/);
  });

  await run('checkTypes: a field keeps the type of its default', () => {
    // `concurrency: "four"` ended up as NaN in `Array.from({ length: NaN })`:
    // zero workers, zero pages, and a diagnosis that sent you to the network
    // for a typo in the config.
    assert.throws(() => checkTypes({ warmup: true }, { warmup: 1 as never }, 'chat', 'x'), /true or false/);
    assert.throws(() => checkTypes({ n: 1 }, { n: 'four' as never }, 'chat', 'x'), /must be a number of 0 or higher/);
    assert.throws(() => checkTypes({ n: 1 }, { n: NaN }, 'chat', 'x'), /must be a number of 0 or higher/);
    assert.throws(() => checkTypes({ n: 1 }, { n: -1 }, 'chat', 'x'), /must be a number of 0 or higher/);
  });

  await run('checkTypes: only keepAlive may be a number where text belongs', () => {
    // The number exception applied by accident to *every* text field: `"model": 3`
    // got through that way and only blew up in provider.ts on `.trim()`.
    assert.doesNotThrow(() => checkTypes({ keepAlive: '10m' }, { keepAlive: -1 as never }, 'chat', 'x'));
    assert.throws(() => checkTypes({ model: '' }, { model: 3 as never }, 'chat', 'x'), /must be text/);
  });

  await run('checkTypes: for some fields zero is not a choice but silence', () => {
    assert.throws(() => checkTypes({ topK: 8 }, { topK: 0 }, 'search', 'x'), /at least 1/);
    assert.throws(() => checkTypes({ port: 4173 }, { port: 0 }, 'server', 'x'), /at least 1/);
    // recencyBoost *may* be zero: that turns the recency weighting off.
    assert.doesNotThrow(() => checkTypes({ recencyBoost: 0.15 }, { recencyBoost: 0 }, 'search', 'x'));
  });

  await run('checkTypes: whole numbers and upper bounds', () => {
    assert.throws(() => checkTypes({ port: 4173 }, { port: 80.5 }, 'server', 'x'), /must be a whole number/);
    assert.throws(() => checkTypes({ topK: 8 }, { topK: 8.5 }, 'search', 'x'), /must be a whole number/);
    assert.throws(() => checkTypes({ minVectorScore: 0.35 }, { minVectorScore: 2 }, 'search', 'x'), /must lie between 0 and 1/);
    assert.doesNotThrow(() => checkTypes({ minScore: 0.01 }, { minScore: 0.5 }, 'search', 'x'));
  });

  await run('mergeSection: a prototype key is an unknown key, not a known one', () => {
    // `k in base` walks the prototype, so `toString` and `constructor` loaded
    // without a word. `__proto__` as JSON.parse makes it: an own property.
    for (const key of ['toString', 'constructor', 'hasOwnProperty', '__proto__']) {
      const override = JSON.parse(`{"${key}": 1}`);
      assert.throws(() => mergeSection({ topK: 8 }, override, 'search', 'x'),
        new RegExp(`Unknown key "search\\.${key}"`), key);
    }
    assert.deepEqual(mergeSection({ topK: 8 }, { topK: 5 }, 'search', 'x'), { topK: 5 });
  });

  await run('readText: a wrong-typed dbPath, title, subtitle or answerLanguage is an error, not the default', () => {
    // `"dbPath": 42` silently put the index back on data/index.db instead of on
    // the volume, where it is gone at the next container restart.
    for (const key of ['dbPath', 'title', 'subtitle', 'answerLanguage']) {
      assert.throws(() => readText({ [key]: 42 }, key, 'default', 'cfg.json'),
        new RegExp(`"${key}" in cfg\\.json must be text \\(got: 42\\)`), key);
      assert.throws(() => readText({ [key]: null }, key, 'default', 'cfg.json'), /must be text/, key);
    }
    assert.equal(readText({}, 'dbPath', 'data/index.db', 'x'), 'data/index.db');
    assert.equal(readText({ title: 'Docs' }, 'title', 'SiteMind', 'x'), 'Docs');
    assert.equal(readText({ subtitle: '' }, 'subtitle', 'Ask', 'x'), '');
    assert.throws(() => readText({ dbPath: ' ' }, 'dbPath', 'data/index.db', 'x', true), /"dbPath" in x is empty/);
  });

  await run('checkCrossFields: overlap below the chunk size, topK within the candidates', () => {
    const chunk = { targetChars: 1400, overlapChars: 200, minChars: 120 };
    const search = { candidates: 60, topK: 8 } as Parameters<typeof checkCrossFields>[1];
    assert.doesNotThrow(() => checkCrossFields(chunk, search, 'x'));
    assert.doesNotThrow(() => checkCrossFields(chunk, { ...search, topK: 60 }, 'x'));
    assert.throws(() => checkCrossFields({ ...chunk, overlapChars: 1400 }, search, 'x'),
      /chunk\.overlapChars \(1400\) in x must be smaller than chunk\.targetChars \(1400\)/);
    assert.throws(() => checkCrossFields(chunk, { ...search, topK: 61 }, 'x'),
      /search\.topK \(61\) in x must not exceed search\.candidates \(60\)/);
  });

  /* ================= shutdown.ts ================= */

  /** A closable that records when it was closed. */
  const closable = (log: string[], name: string) => ({ close: async () => { log.push(name); } });

  await run('createShutdown: a signal during startup waits for it and then closes the store', async () => {
    // A signal while `createApp` ran found nothing to close and exited on the
    // spot, with the store open and the WAL not checkpointed.
    const log: string[] = [];
    const exits: number[] = [];
    const shutdown = createShutdown((code) => { exits.push(code); log.push(`exit ${code}`); }, () => {});
    let finish!: () => void;
    shutdown.starting(new Promise((resolve) => {
      finish = () => resolve({ app: closable(log, 'app'), machine: closable(log, 'machine') });
    }));
    shutdown.onSignal();
    assert.equal(shutdown.requested, true);
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(exits, [], 'exited before startup reached a closable state');
    finish();
    for (let i = 0; i < 10 && !exits.length; i++) await new Promise((r) => setImmediate(r));
    // Machine port first: `app.close()` closes the store.
    assert.deepEqual(log, ['machine', 'app', 'exit 0']);
  });

  await run('createShutdown: a second signal forces exit 130', async () => {
    const exits: number[] = [];
    const shutdown = createShutdown((code) => exits.push(code), () => {});
    shutdown.starting(new Promise(() => {}));
    shutdown.onSignal();
    shutdown.onSignal();
    assert.deepEqual(exits, [130]);
  });

  await run('createShutdown: a failed startup or a failed close still exits', async () => {
    const exits: number[] = [];
    const failed = createShutdown((code) => exits.push(code), () => {});
    failed.starting(Promise.reject(new Error('store locked')));
    failed.onSignal();
    for (let i = 0; i < 10 && !exits.length; i++) await new Promise((r) => setImmediate(r));
    assert.deepEqual(exits, [0]);

    const reports: string[] = [];
    const broken = createShutdown((code) => exits.push(code), (m) => reports.push(m));
    broken.starting(Promise.resolve({ app: { close: () => Promise.reject(new Error('busy')) }, machine: null }));
    broken.onSignal();
    for (let i = 0; i < 10 && exits.length < 2; i++) await new Promise((r) => setImmediate(r));
    assert.deepEqual(exits, [0, 1]);
    assert.match(reports[0]!, /Shutting down failed: busy/);
  });

  await run('readSources: a valid list comes back trimmed', () => {
    assert.deepEqual(readSources([{ id: ' jira ', title: ' Jira ' }]), [{ id: 'jira', title: 'Jira' }]);
  });

  await run('readSources: a duplicate id points at the earlier position', () => {
    // Two sources with the same id share their pages, their label and their
    // cleanup, and that is invisible in the index.
    assert.throws(() => readSources([{ id: 'a', title: 'A' }, { id: 'a', title: 'B' }]),
      /sources\[1\]\.id "a" is already used by sources\[0\]/);
  });

  await run('readSources: a bare URL string says *why* that is no longer possible', () => {
    assert.throws(() => readSources(['https://x.test']), /a bare URL string cannot carry an "id"/);
    assert.throws(() => readSources([42]), /must be an object/);
  });

  await run('readSources: id and title are both required', () => {
    assert.throws(() => readSources([{ title: 'A' }]), /sources\[0\] has no "id"/);
    assert.throws(() => readSources([{ id: '  ', title: 'A' }]), /has no "id"/);
    assert.throws(() => readSources([{ id: 'a' }]), /sources\[0\]\.title is missing/);
    assert.throws(() => readSources([{ id: 'a', title: '   ' }]), /title is missing/);
  });

  await run('readSources: the id goes into the query string and is therefore restricted', () => {
    for (const id of ['a b', 'a/b', 'a?b', 'a&b', 'ä']) {
      assert.throws(() => readSources([{ id, title: 'A' }]), /may only contain letters, digits/, id);
    }
    for (const id of ['a.b', 'a_b', 'a-b', 'A1']) {
      assert.doesNotThrow(() => readSources([{ id, title: 'A' }]), id);
    }
  });

  await run('readSources: the crawl fields that moved away are refused by name', () => {
    // "Unknown key" would send you looking for a typo that is not there.
    for (const field of ['url', 'path', 'scope', 'maxPages', 'include', 'exclude']) {
      assert.throws(() => readSources([{ id: 'a', title: 'A', [field]: 'x' }]),
        /no longer belong in the app config/, field);
    }
    assert.throws(() => readSources([{ id: 'a', title: 'A', color: 'red' }]), /unknown key\(s\) "color"/);
  });

  /* ================= upload.ts ================= */

  await run('applyHeadingAnchors: {#id} becomes a real id on the heading', () => {
    assert.equal(applyHeadingAnchors('<h2>Comment — X {#comment-88530}</h2>'),
      '<h2 id="comment-88530">Comment — X</h2>');
  });

  await run('applyHeadingAnchors: inline markup in the heading survives', () => {
    // With `[^<]` the match stopped at the first inline tag: the heading got no
    // id (so the citation landed on the top of the page) and `{#comment-1}`
    // stayed there literally — in the heading text, in FTS and in the embedding.
    assert.equal(applyHeadingAnchors('<h2>Comment — <strong>De Vries</strong> {#comment-1}</h2>'),
      '<h2 id="comment-1">Comment — <strong>De Vries</strong></h2>');
  });

  await run('applyHeadingAnchors: never runs past the next heading', () => {
    // With `[\s\S]` the anchor landed on the wrong chunk.
    const out = applyHeadingAnchors('<h2>First</h2><p>text</p><h2>Second {#two}</h2>');
    assert.equal(out, '<h2>First</h2><p>text</p><h2 id="two">Second</h2>');
  });

  await run('applyHeadingAnchors: without an anchor nothing changes', () => {
    assert.equal(applyHeadingAnchors('<h2>Regular heading</h2>'), '<h2>Regular heading</h2>');
    assert.equal(applyHeadingAnchors('<p>Leave {#this} alone</p>'), '<p>Leave {#this} alone</p>');
  });

  await run('applyHeadingAnchors: whitespace around the anchor goes, whatever the kind', () => {
    assert.equal(applyHeadingAnchors('<h3>A \t\n{#x}  </h3>'), '<h3 id="x">A</h3>');
    assert.equal(applyHeadingAnchors('<h2>{#only}</h2>'), '<h2 id="only"></h2>');
    // Only the last anchor counts; an earlier one is heading text.
    assert.equal(applyHeadingAnchors('<h2>A {#x} {#y}</h2>'), '<h2 id="y">A {#x}</h2>');
  });

  await run('applyHeadingAnchors: a long run of spaces in a heading is not quadratic', () => {
    // `(…)*?\s*\{#` tried the `\s*` from every position in the run: 20,000
    // spaces took 0.9 s, 40,000 about four times that — on uploaded content.
    const html = `<h2>a${' '.repeat(40_000)}b</h2>`.repeat(3);
    const started = performance.now();
    assert.equal(applyHeadingAnchors(html), html);
    const ms = performance.now() - started;
    assert(ms < 250, `took ${ms.toFixed(0)} ms`);
  });

  /* ================= chunk.ts ================= */

  const block = (text: string, extra: Record<string, unknown> = {}) => ({
    text, headingPath: ['Title'], anchor: null, code: false, table: false, ...extra,
  } as never);

  await run('splitOversized: what fits stays one block', () => {
    const pieces = splitOversized(block('short'), 1000);
    assert.equal(pieces.length, 1);
    assert.equal(pieces[0]!.text, 'short');
  });

  await run('splitOversized: every piece stays within the limit', () => {
    const longText = Array.from({ length: 40 }, (_, i) => `Line number ${i} with some text too.`).join(' ');
    const pieces = splitOversized(block(longText), 200);
    assert(pieces.length > 1);
    for (const piece of pieces) assert(piece.text.length <= 200, `${piece.text.length}: ${piece.text}`);
  });

  await run('splitOversized: code is neither trimmed nor duplicated', () => {
    // Indentation and significant spaces are content; together the pieces
    // contain exactly the same code, without overlap.
    // A code block arrives here already fenced; that is the assumption of the
    // code branch, and `fenceCode` is the only place that decides the fence.
    const code = Array.from({ length: 60 }, (_, i) => `    line_${i}()`).join('\n');
    const pieces = splitOversized(block(fenceCode(code), { code: true }), 300);
    assert(pieces.length > 1);
    const together = pieces.map((s) => s.text.replace(/^```\w*\n?|\n?```$/g, '')).join('\n');
    for (let i = 0; i < 60; i++) {
      assert.equal(together.split(`line_${i}()`).length - 1, 1, `line_${i} does not occur exactly once`);
    }
    assert(together.includes('    line_0()'), 'indentation gone');
  });

  await run('splitOversized: a table repeats its header row in every piece', () => {
    // Without that, everything after the first piece is no longer a table and
    // the model cannot see what column 3 means.
    const rows = Array.from({ length: 40 }, (_, i) => `| row${i} | value${i} | third${i} |`).join('\n');
    const table = `| Name | Value | Third |\n| --- | --- | --- |\n${rows}`;
    const pieces = splitOversized(block(table, { table: true }), 300);
    assert(pieces.length > 1);
    for (const piece of pieces) {
      assert.match(piece.text, /\| Name \| Value \| Third \|/);
      assert.match(piece.text, /\| --- \| --- \| --- \|/);
      assert(piece.text.length <= 300, String(piece.text.length));
    }
  });

  await run('splitOversized: one word longer than the limit yields no empty piece', () => {
    const pieces = splitOversized(block('x'.repeat(500)), 100);
    assert(pieces.length >= 1);
    for (const piece of pieces) assert(piece.text.length > 0);
  });

  await run('splitOversized: never cuts a surrogate pair in half', () => {
    const pieces = splitOversized(block('😀'.repeat(200)), 100);
    for (const piece of pieces) assert(!/[\uD800-\uDBFF]$|^[\uDC00-\uDFFF]/.test(piece.text), JSON.stringify(piece.text.slice(-4)));
  });
}
