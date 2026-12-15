/**
 * Unit tests for the decisions that, before this round, could only be reached
 * through a running app, a real SQLite database or a model server.
 *
 * They are grouped per module and not per kind of test: if someone later
 * changes one of these functions, the test belongs right next to it.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { truncateToBudget, stripSkillPreamble, tokenCost, parseMode, selectContext } from '../src/answer.js';
import { retryDelayMs, maySplit, takeBatch, documentSlots, QUESTION_WINDOW_MS, batchByteLimit, nextMsPerByte, msPerByteAfterTimeout, BATCH_TARGET_MS, FIRST_BATCH_BYTES } from '../src/embed-batcher.js';
import { decideReuse, isUnchanged } from '../src/ingest.js';
import {
  IDLE_TIMEOUT_MS, ModelError, ModelOutputError, HostLine, withDeadline, hintForStatus, isCompleteFinish, readTimeout, unwrapError, splitLines, unreachableHint,
  IncompleteAnswerError, ReasoningBudgetError, ReasoningOnlyError, finishError,
} from '../src/model.js';
import {
  findModel, looksLikeSystemRoleError, modelAvailable, shouldPreload, initialStatus, modelInfo,
} from '../src/provider.js';
import { attachChunks, isExhausted, passageKey, rankCandidates, rrfFuse } from '../src/search.js';
import {
  cacheDecision, rewriteAnchor, mayCache, needsFtsRebuild, passageDigest, type PassageRef, type StoredChunk, LruMap, pageQueries, topKFromBlocks, type VectorBlock,
} from '../src/store.js';
import { restartDecision } from '../src/search-worker-client.js';
import {
  checkTypes, readSources, mergeSection, normalizeHost, readText, checkCrossFields, type ChatEndpoint, validateEndpoint, readEnv,
} from '../src/config.js';
import { createShutdown, drainWithin, DUPLICATE_SIGNAL_MS } from '../src/shutdown.js';
import { applyHeadingAnchors, malformedField, parseIsoDate, readItem } from '../src/upload.js';
import { splitOversized, embeddableText, mergeTinyChunks } from '../src/chunk.js';
import { fenceCode, applyHeading } from '../src/extract.js';
import { inlineThinkFilter } from '../src/openai.js';
import { abortOnClose, describeError, mayHeartbeat, sseAfterWrite, uploadSummary } from '../src/request.js';
import { dimensionConflict, isEmpty } from '../src/indexer.js';
import { foldSystemIntoUser } from '../src/openai.js';
import { GroupCommit, groupFull, holdGroup, type ItemOutcome } from '../src/group-commit.js';
import { nextCheckpoint, checkpointMode } from '../src/checkpoint-policy.js';
import { vectorChangesFloor } from '../src/store.js';

test('Unit — core logic', async (t) => {

  /* ================= answer.ts ================= */

  await t.test('inlineThinkFilter: a leading <think> block is reasoning, however the stream splits it', () => {
    const run = (pieces: string[]) => {
      const f = inlineThinkFilter();
      const slot: { reasoningChars?: number } = {};
      const out = pieces.map((p) => f.push(p, slot)).join('') + f.flush(slot);
      return { out, reasoning: slot.reasoningChars ?? 0 };
    };
    const whole = '<think>abc def</think>\n\nThe answer.';
    for (let size = 1; size <= whole.length; size++) {
      const pieces = whole.match(new RegExp(`[\\s\\S]{1,${size}}`, 'g'))!;
      const { out, reasoning } = run(pieces);
      assert.equal(out, 'The answer.', `pieces of ${size}`);
      assert.equal(reasoning, 'abc def'.length, `pieces of ${size}`);
    }
    // Leading whitespace before the tag is still the tag.
    assert.equal(run(['\n <think>x</think>ok']).out, 'ok');
  });

  await t.test('inlineThinkFilter: anything else passes untouched from the first character', () => {
    const f = inlineThinkFilter();
    assert.equal(f.push('Plain', {}), 'Plain');
    assert.equal(f.push(' <think>quoted</think>', {}), ' <think>quoted</think>');
    // HTML in page mode starts with a tag too; only `<think>` is held back.
    const g = inlineThinkFilter();
    assert.equal(g.push('<t', {}) + g.push('able>', {}), '<table>');
    // A stream that ends on something that only looked like the tag keeps it.
    const h = inlineThinkFilter();
    assert.equal(h.push('<th', {}) + h.flush({}), '<th');
    // An unclosed think block is all reasoning.
    const i = inlineThinkFilter();
    assert.equal(i.push('<think>never closed', {}) + i.flush({}), '');
  });

  await t.test('inlineThinkFilter: the tail held back inside an unclosed <think> counts as reasoning at the end', () => {
    // `<think>abc` + `def` held all six characters as a possible `</think>`
    // and counted none, so a `length` ending with nothing but reasoning got
    // the generic "ask a shorter question" instead of ReasoningBudgetError.
    const f = inlineThinkFilter();
    const slot: { reasoningChars?: number } = {};
    assert.equal(f.push('<think>abc', slot) + f.push('def', slot) + f.flush(slot), '');
    assert.equal(slot.reasoningChars, 6);
    assert(finishError({ reason: 'length', contentChars: 0, reasoningChars: slot.reasoningChars }, 1500) instanceof ReasoningBudgetError);
  });

  await t.test('finishError: reasoning without an answer is explained for "length" and for "stop"', () => {
    assert.equal(finishError({ reason: 'stop', contentChars: 12 }, 1500), null);
    assert.equal(finishError({ reason: 'stop', contentChars: 12, reasoningChars: 400 }, 1500), null, 'reasoning plus an answer is fine');
    // Nothing at all, neither answer nor reasoning: the UI's "No answer received." stays.
    assert.equal(finishError({ reason: 'stop' }, 1500), null);
    // A reasoning-only stream that stopped normally showed "No answer received." with no hint.
    const stopped = finishError({ reason: 'stop', contentChars: 0, reasoningChars: 812 }, 1500);
    assert(stopped instanceof ReasoningOnlyError);
    assert.match(stopped.message, /812 characters of reasoning.*without an answer.*Turn reasoning off/);
    assert.equal(describeError(stopped).code, undefined, 'the next step is for whoever runs the app, not translated away');
    assert.equal(describeError(stopped).intern, false);
    assert(finishError({ reason: 'length', reasoningChars: 5 }, 1500) instanceof ReasoningBudgetError);
    const cut = finishError({ reason: 'length', contentChars: 3, reasoningChars: 5 }, 1500);
    assert(cut instanceof IncompleteAnswerError && !(cut instanceof ReasoningBudgetError));
    assert.match(finishError({ reason: null }, 1500)!.message, /missing completion/);
  });

  await t.test('tokenCost: never underestimates the measured bytes-per-token anchors', () => {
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

  await t.test('tokenCost: an id list at exactly 20 % punctuation no longer counts as prose', () => {
    // The old threshold was `dense > 0.2`: this list sat on it, counted 1×,
    // and one more comma doubled it.
    const ids = 'PROJ-123, PROJ-124, PROJ-125, PROJ-1260, OPS-77, OPS-78, SEC-9001, SEC-9002';
    assert(tokenCost(ids) > Buffer.byteLength(ids) * 1.4);
  });

  await t.test('tokenCost: the factor rises smoothly with density, without a jump', () => {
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

  await t.test('tokenCost: empty text is zero and not NaN', () => {
    // Without the `!text.length` guard it divides by zero.
    assert.equal(tokenCost(''), 0);
    assert(Number.isFinite(tokenCost('')));
  });

  await t.test('tokenCost: multibyte characters count as bytes, not as characters', () => {
    // Underestimating costs you the system prompt: Ollama truncates at the
    // front, vLLM refuses with HTTP 400.
    assert.equal(tokenCost('éé'), 4);
    assert(tokenCost('日本語のテキストです') > '日本語のテキストです'.length);
  });

  await t.test('truncateToBudget: never cuts in the middle of a multibyte character', () => {
    // Cutting on bytes without walking per code point yields half a character,
    // and that ends up in the prompt as a replacement character.
    for (const budget of [1, 2, 3, 4, 5, 6, 7]) {
      const out = truncateToBudget('😀😀', budget);
      assert(!out.includes('�'), `budget ${budget}: ${JSON.stringify(out)}`);
      assert(Buffer.byteLength(out) <= budget);
    }
  });

  await t.test('truncateToBudget: also fits the dense measure and not just the bytes', () => {
    // Truncating on bytes can still push a dense chunk over the budget, because
    // `tokenCost` counts double there. Without that second step the gain of the
    // estimate falls away exactly here.
    const dense = '{"a":1},'.repeat(50);
    const out = truncateToBudget(dense, 100);
    assert(tokenCost(out) <= 100, `${tokenCost(out)} > 100`);
  });

  await t.test('truncateToBudget: keeps the longest prefix that fits, not half of it', () => {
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

  await t.test('truncateToBudget: if the whole thing fits, the whole thing stays', () => {
    assert.equal(truncateToBudget('short piece of text', 1000), 'short piece of text');
    assert.equal(truncateToBudget('', 1000), '');
  });

  await t.test('stripSkillPreamble: measures the separator line instead of assuming it', () => {
    // This used to be `raw.slice(marker + 4)` — the length of "---\n" — while
    // the regex also allows `--- ` and CRLF. That left a stray character at the
    // top of the system prompt, or ate the first character of the instructions.
    assert.equal(stripSkillPreamble('intro\n---\nDo this.'), 'Do this.');
    assert.equal(stripSkillPreamble('intro\r\n---\r\nDo this.'), 'Do this.');
    assert.equal(stripSkillPreamble('intro\n--- \nDo this.'), 'Do this.');
    assert.equal(stripSkillPreamble('intro\n---\t\nDo this.'), 'Do this.');
  });

  await t.test('stripSkillPreamble: without a separator line the whole file stays', () => {
    assert.equal(stripSkillPreamble('  Do this.  '), 'Do this.');
    assert.equal(stripSkillPreamble(''), '');
    // A dash line of four does not count as a separator.
    assert.equal(stripSkillPreamble('intro\n----\nDo this.'), 'intro\n----\nDo this.');
  });

  /* ================= embed-batcher.ts ================= */

  await t.test('retryDelayMs: only on nothing, on busy or on a crashed server', () => {
    assert.equal(retryDelayMs(new ModelError('gone', undefined, null), 0, false), 1000);
    assert.equal(retryDelayMs(new ModelError('busy', undefined, 429), 0, false), 1000);
    assert.equal(retryDelayMs(new ModelError('broken', undefined, 500), 1, false), 3000);
    // A 400 or 422 is about the input and comes back exactly the same.
    assert.equal(retryDelayMs(new ModelError('bad', undefined, 400), 0, false), null);
    assert.equal(retryDelayMs(new ModelError('too large', undefined, 413), 0, false), null);
    assert.equal(retryDelayMs(new TypeError('something else'), 0, false), null);
  });

  await t.test('retryDelayMs: the backoff runs out and then stops; never undefined in delay()', () => {
    // `[1000, 3000][attempt]!` gave `undefined` on attempt 2 if the guard on
    // `attempt >= 2` were ever to shift.
    assert.equal(retryDelayMs(new ModelError('gone', undefined, null), 2, false), null);
    assert.equal(retryDelayMs(new ModelError('gone', undefined, null), 99, false), null);
  });

  await t.test('retryDelayMs: an unusable answer is not retried, although its status is null', () => {
    assert.equal(retryDelayMs(new ModelOutputError('Ollama gave 1 embeddings for 2 texts.'), 0, false), null);
    assert.equal(maySplit(new ModelOutputError('dimensions differ'), 8), false);
  });

  await t.test('documentSlots: document batches leave one embed slot free while questions come in', () => {
    // With every slot held by a batch, question priority reordered nothing:
    // a search waited for a whole document batch during a bulk upload.
    assert.equal(documentSlots(2, 0), 1);
    assert.equal(documentSlots(4, QUESTION_WINDOW_MS - 1), 3);
    // One slot: nothing to keep free, and indexing must not stop.
    assert.equal(documentSlots(1, 0), 1);
  });

  await t.test('documentSlots: without recent questions an upload is not held to one slot fewer', () => {
    // A slot kept free permanently halved the upload at the default of two
    // slots (measured: -14 % instead of -49 % on a parallel server).
    assert.equal(documentSlots(2, null), 2);
    assert.equal(documentSlots(4, null), 4);
    assert.equal(documentSlots(2, QUESTION_WINDOW_MS), 2);
    assert.equal(documentSlots(1, null), 1);
  });

  await t.test('batchByteLimit: batches shrink to about two seconds on a slow embedder, and only there', () => {
    // bge-m3 on a Pi 5 CPU: ~850 ms for a ~1 KB chunk. A full 128 KiB batch
    // took ~30 s, and every question during an upload waited for it.
    const cpu = 850 / 1000;
    assert.equal(batchByteLimit(cpu, 131072), Math.floor(BATCH_TARGET_MS / cpu));
    assert(batchByteLimit(cpu, 131072) < 3000);
    // A GPU: 32 texts of 1 KB in ~21 ms. The configured limit decides.
    assert.equal(batchByteLimit(21 / 32000, 131072), 131072);
    // Nothing measured yet: a small first batch, never above the configured limit.
    assert.equal(batchByteLimit(null, 131072), FIRST_BATCH_BYTES);
    assert.equal(batchByteLimit(null, 1000), 1000);
    // A pathological measurement cannot stop the batcher.
    assert.equal(batchByteLimit(1e9, 131072), 1);
    assert.equal(batchByteLimit(0, 131072), 131072);
  });

  await t.test('nextMsPerByte: a moving average, so one slow batch does not swing the size', () => {
    assert.equal(nextMsPerByte(null, 1000, 1000), 1);
    assert.equal(nextMsPerByte(1, 10_000, 1000), 0.7 + 3);
    assert.equal(nextMsPerByte(null, 5, 0), 5);  // no division by zero
  });

  await t.test('msPerByteAfterTimeout: a missed deadline shrinks the batches that follow', () => {
    // 120 s spent on 32 KiB without an answer: the cost is at least that.
    const bytes = 32 * 1024;
    const after = msPerByteAfterTimeout(1e-4, 120_000, bytes);
    assert(after >= 120_000 / bytes, String(after));
    assert(batchByteLimit(after, 131072) < bytes / 10, 'the next batch is no smaller than the one that timed out');
    // Never lowers an estimate that already says slower.
    assert.equal(msPerByteAfterTimeout(100, 1000, 1000), nextMsPerByte(100, 1000, 1000));
    assert.equal(msPerByteAfterTimeout(null, 5, 0), 5);
  });

  await t.test('retryDelayMs: a cancelled consumer gets no retry', () => {
    assert.equal(retryDelayMs(new ModelError('gone', undefined, null), 0, true), null);
  });

  await t.test('maySplit: isolates one broken input, and never on a single item', () => {
    for (const status of [400, 413, 422]) {
      assert.equal(maySplit(new ModelError('x', undefined, status), 8), true, String(status));
      assert.equal(maySplit(new ModelError('x', undefined, status), 1), false, String(status));
    }
    assert.equal(maySplit(new ModelError('x', undefined, 500), 8), false);
    assert.equal(maySplit(new TypeError('x'), 8), false);
  });

  await t.test('An embed batch that times out is split, not retried at the same size', () => {
    // bge-m3 on a busy Raspberry Pi 5: a batch of 32 missed the 120 s deadline
    // three times running (366 s) and the page was never indexed. Halving gives
    // each half a deadline of its own.
    const timeout = new ModelError('slow', undefined, null, true);
    assert.equal(retryDelayMs(timeout, 0, false), null);
    assert.equal(maySplit(timeout, 32), true);
    assert.equal(maySplit(timeout, 2), true);
    // One text that still does not fit is that item's error.
    assert.equal(maySplit(timeout, 1), false);
    // A refused connection is still retried as before, and never split.
    const refused = new ModelError('gone', undefined, null, false);
    assert.equal(retryDelayMs(refused, 0, false), 1000);
    assert.equal(maySplit(refused, 32), false);
  });

  await t.test('takeBatch: respects both the count and the byte budget', () => {
    const make = (n: number, bytes: number) => Array.from({ length: n }, (_, i) => ({ id: i, bytes }));
    const queue = make(10, 100);
    assert.equal(takeBatch(queue, 3, 10_000).length, 3);
    assert.equal(queue.length, 7);
    assert.equal(takeBatch(queue, 32, 250).length, 2);
  });

  await t.test('takeBatch: one oversized text goes on its own instead of jamming the queue', () => {
    // Without the `entries.length &&` guard its turn never comes: that is a
    // hang, not an error.
    const queue = [{ bytes: 10_000 }, { bytes: 10 }];
    const batch = takeBatch(queue, 32, 128);
    assert.equal(batch.length, 1);
    assert.equal(batch[0]!.bytes, 10_000);
    assert.equal(queue.length, 1);
  });

  await t.test('takeBatch: an empty queue gives an empty batch', () => {
    assert.deepEqual(takeBatch([], 32, 128), []);
  });

  /* ================= ingest.ts ================= */

  const known = {
    hash: 'h1', inputHash: 'f1', embedModel: 'bge-m3', url: 'https://x.test/a',
  };

  await t.test('decideReuse: an equal fingerprint means the same document', () => {
    // Without this a nightly run of 4000 items went through renderMarkdown 4000
    // times only to say `skipped` 3980 times afterwards.
    assert.equal(decideReuse(known, known.url, 'f1', 'bge-m3', false).reuseHash, true);
  });

  await t.test('decideReuse: each of the five conditions can reject it on its own', () => {
    assert.equal(decideReuse(null, known.url, 'f1', 'bge-m3', false).reuseHash, false);
    assert.equal(decideReuse({ ...known, hash: null }, known.url, 'f1', 'bge-m3', false).reuseHash, false);
    assert.equal(decideReuse(known, known.url, 'other', 'bge-m3', false).reuseHash, false);
    assert.equal(decideReuse(known, known.url, 'f1', 'mxbai', false).reuseHash, false);
    assert.equal(decideReuse(known, 'https://x.test/moved', 'f1', 'bge-m3', false).reuseHash, false);
    assert.equal(decideReuse(known, known.url, 'f1', 'bge-m3', true).reuseHash, false);
  });

  await t.test('isUnchanged: URL, model and content hash must all three match', () => {
    assert.equal(isUnchanged(known, known.url, 'bge-m3', 'h1'), true);
    assert.equal(isUnchanged(known, 'https://x.test/moved', 'bge-m3', 'h1'), false);
    assert.equal(isUnchanged(known, known.url, 'mxbai', 'h1'), false);
    assert.equal(isUnchanged(known, known.url, 'bge-m3', 'h2'), false);
    assert.equal(isUnchanged(null, known.url, 'bge-m3', 'h1'), false);
  });

  /* ================= model.ts ================= */

  await t.test('unwrapError: knows both shapes and falls back on the raw text', () => {
    assert.equal(unwrapError('{"error":"model not found"}'), 'model not found');
    assert.equal(unwrapError('{"error":{"message":"bad request","type":"invalid"}}'), 'bad request');
    assert.equal(unwrapError('plain text'), 'plain text');
    assert.equal(unwrapError('{"something":"other"}'), '{"something":"other"}');
  });

  await t.test('unwrapError: truncated JSON does not throw, because the body gets truncated', () => {
    // The caller cuts at 8192 bytes; half a JSON object is therefore reachable.
    assert.equal(unwrapError('{"error":{"message":"bad req'), '{"error":{"message":"bad req');
    assert.equal(unwrapError(''), '');
  });

  await t.test('hintForStatus: the next step differs per protocol', () => {
    // `ollama pull` against someone running vLLM is the wrong next step, and
    // that message goes to the visitor untranslated.
    assert.match(hintForStatus(404, 'ollama')!, /ollama pull/);
    assert.doesNotMatch(hintForStatus(404, 'openai')!, /ollama/);
    assert.match(hintForStatus(404, 'openai')!, /v1\/models/);
    assert.match(hintForStatus(400, 'ollama')!, /keepAlive/);
    assert.match(hintForStatus(400, 'openai')!, /system role/);
  });

  await t.test('hintForStatus: a refused embed request gets an input hint, not the chat-template hint', () => {
    // An embed 400 carried "Gemma-like chat templates … system role": the
    // wrong half of the config. For an embedding it is the input.
    for (const protocol of ['ollama', 'openai'] as const) {
      for (const status of [400, 422]) {
        const hint = hintForStatus(status, protocol, 'embed')!;
        assert.doesNotMatch(hint, /system role|keepAlive/, `${protocol} ${status}`);
        assert.match(hint, /chunk\.targetChars/, `${protocol} ${status}`);
      }
    }
    assert.match(hintForStatus(413, 'openai', 'embed')!, /embedBatchBytes/);
    // Chat keeps its own hints; 404 and 5xx are the same for both.
    assert.match(hintForStatus(400, 'openai', 'chat')!, /system role/);
    assert.match(hintForStatus(404, 'ollama', 'embed')!, /ollama pull/);
  });

  await t.test('withDeadline: an answer to another request on the host restarts the clock, a bounded number of times', async () => {
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const line = new HostLine();
    const queued = line.enter();
    const other = line.enter();
    const d = withDeadline(undefined, 120, queued);
    await wait(80);
    other.leave(true);  // the host answered the other request: progress
    await wait(80);
    assert.equal(d.signal.aborted, false, 'the clock kept counting while the host made progress');
    await wait(150);
    assert.equal(d.signal.aborted, true, 'one other request gives one restart, not more');
    d.detach();

    // A request that left without an answer (timeout, refused) is no progress.
    const line2 = new HostLine();
    const a = line2.enter();
    const b = line2.enter();
    const d2 = withDeadline(undefined, 120, a);
    await wait(80);
    b.leave(false);
    await wait(80);
    assert.equal(d2.signal.aborted, true);
    d2.detach();
  });

  await t.test('HostLine: the restart budget is the most requests that ever shared the line', () => {
    const line = new HostLine();
    const a = line.enter();
    assert.equal(a.peakOthers(), 0);
    const b = line.enter();
    const c = line.enter();
    assert.equal(a.peakOthers(), 2);
    assert.equal(c.peakOthers(), 2);
    b.leave(true);
    c.leave(true);
    // Leaving lowers the line, not the peak: those were served ahead of `a`.
    assert.equal(a.peakOthers(), 2);
    const seen: number[] = [];
    a.watch(() => seen.push(1));
    const d = line.enter();
    d.leave(true);
    d.leave(true);  // a second leave is a no-op
    assert.deepEqual(seen, [1]);
  });

  await t.test('hintForStatus: 5xx is the only open-ended branch, the rest stays silent', () => {
    assert.match(hintForStatus(500, 'ollama')!, /server log/);
    assert.match(hintForStatus(503, 'openai')!, /server log/);
    assert.equal(hintForStatus(200, 'ollama'), undefined);
    assert.equal(hintForStatus(401, 'openai'), undefined);
    assert.equal(hintForStatus(429, 'ollama'), undefined);
  });

  /* ================= provider.ts ================= */

  await t.test('modelAvailable: without a tag any variant is allowed', () => {
    assert.equal(modelAvailable(['qwen2.5:32b'], 'qwen2.5'), true);
    assert.equal(modelAvailable(['qwen2.5'], 'qwen2.5'), true);
  });

  await t.test('modelAvailable: with a tag that tag really has to be there', () => {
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

  await t.test('findModel: an exact tag wins over the first variant of the same family', () => {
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

  await t.test('isCompleteFinish: stop, eos_token, stop_sequence and end_turn are natural endings', () => {
    // Only `stop` counted, so every TGI answer (`eos_token`) was reported as
    // incomplete.
    for (const reason of ['stop', 'eos_token', 'stop_sequence', 'end_turn']) assert.equal(isCompleteFinish(reason), true, reason);
    for (const reason of ['length', 'content_filter', '', null, undefined]) assert.equal(isCompleteFinish(reason), false, String(reason));
  });

  await t.test('readTimeout: the first-token budget until content arrives, then the idle limit', () => {
    // The idle limit of 60 s started right after the headers, so a vLLM that
    // sent its headers at once and evaluated a long prompt for 90 s was cut off.
    assert.deepEqual(readTimeout({ firstTokenBy: 1_000_000 + 500_000 }, 1_000_000), { ms: 500_000, firstToken: true });
    assert.deepEqual(readTimeout({ firstTokenBy: 0 }, 1_000_000), { ms: IDLE_TIMEOUT_MS, firstToken: false });
    assert.deepEqual(readTimeout(undefined, 1_000_000), { ms: IDLE_TIMEOUT_MS, firstToken: false });
    // An exhausted budget fires at once instead of never.
    assert.equal(readTimeout({ firstTokenBy: 5 }, 1_000_000).ms, 1);
  });

  await t.test('shouldPreload: Ollama only, and only when switched on', () => {
    const ep = { protocol: 'ollama', preload: true } as ChatEndpoint;
    assert.equal(shouldPreload(ep), true);
    assert.equal(shouldPreload({ ...ep, preload: false }), false);
    // An OpenAI server keeps its model loaded and has no load-only request.
    assert.equal(shouldPreload({ ...ep, protocol: 'openai' }), false);
  });

  await t.test('looksLikeSystemRoleError: only a 400 that is about the system role', () => {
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

  await t.test('rrfFuse: the score is weight / (k + rank), with rank starting at 1', () => {
    const chunks = new Map([chunk(1, 'one'), chunk(2, 'two')]);
    const out = rrfFuse([{ hits: [{ id: 1, score: 9 }, { id: 2, score: 8 }], field: 'vector', weight: 1 }], chunks, 60);
    assert.equal(out.get(1)!.score, 1 / 61);
    assert.equal(out.get(2)!.score, 1 / 62);
    assert.equal(out.get(1)!.vector, 1);
    assert.equal(out.get(1)!.keyword, null);
  });

  await t.test('rrfFuse: two lists add up on the same row', () => {
    const chunks = new Map([chunk(1, 'one'), chunk(2, 'two')]);
    const out = rrfFuse([
      { hits: [{ id: 1, score: 9 }], field: 'vector', weight: 1 },
      { hits: [{ id: 1, score: 5 }], field: 'keyword', weight: 1 },
    ], chunks, 60);
    assert.equal(out.get(1)!.score, 2 / 61);
    assert.equal(out.get(1)!.vector, 1);
    assert.equal(out.get(1)!.keyword, 1);
  });

  await t.test('rrfFuse: a dropped duplicate does not consume a rank', () => {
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

  await t.test('rrfFuse: the first id seen represents the passage in both lists', () => {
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

  await t.test('rrfFuse: an id without a chunk is skipped', () => {
    const chunks = new Map([chunk(1, 'one')]);
    const out = rrfFuse([{ hits: [{ id: 99, score: 9 }, { id: 1, score: 8 }], field: 'vector', weight: 1 }], chunks, 60);
    assert.equal(out.size, 1);
    assert.equal(out.get(1)!.vector, 1);
  });

  await t.test('isExhausted: stops the doubling as soon as there is nothing left to fetch', () => {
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

  await t.test('rankCandidates: a widening round reads a prefix, not a new search', () => {
    // The old loop asked the store again per round, redoing the vector scan up
    // to four times. Round 1 (limit 2) sees ids 1 and 2 — one passage, fewer
    // than topK and not exhausted; round 2 (limit 4) reaches id 3.
    const out = rankCandidates({ vectorHits: [], keywordHits: hitsOf(1, 2, 3, 4) }, refs(), rank);
    assert.deepEqual('hits' in out && out.hits.map((h) => h.id), [1, 3]);
    // The duplicate did not consume a rank: 3 is keyword rank 2.
    assert.equal('hits' in out && out.hits[1]!.keyword, 2);
  });

  await t.test('rankCandidates: the budget stays bounded when every candidate is redundant', () => {
    const out = rankCandidates({ vectorHits: [], keywordHits: hitsOf(1, 2, 1, 2, 1, 2, 1, 2) }, refs(), rank);
    assert.deepEqual('hits' in out && out.hits.map((h) => h.id), [1]);
  });

  await t.test('rankCandidates: a round without refs names what it misses; a gone id is not missing', () => {
    const partial = new Map([...refs()].filter(([id]) => id <= 2));
    const lists = { vectorHits: [], keywordHits: hitsOf(1, 2, 3, 4) };
    assert.deepEqual(rankCandidates(lists, partial, rank), { missing: [3, 4] });
    const out = rankCandidates(lists, partial, rank, Date.now(), new Set([3, 4]));
    // Nothing further to find: the prefix grows to the ceiling and stops.
    assert.deepEqual('hits' in out && out.hits.map((h) => h.id), [1]);
  });

  await t.test('rankCandidates: minVectorScore before fusion, minScore before the recency weighting', () => {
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

  await t.test('attachChunks: a chunk id that now holds other text is stale, not cited', () => {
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

  await t.test('needsFtsRebuild: the flag or a count difference, not the count alone', () => {
    // The old version looked only at the counts and missed every divergence
    // with an equal number of rows.
    assert.equal(needsFtsRebuild(true, 100, 100), true);
    assert.equal(needsFtsRebuild(false, 100, 99), true);
    assert.equal(needsFtsRebuild(false, 100, 100), false);
    assert.equal(needsFtsRebuild(false, 0, 0), false);
  });

  const cache = { model: 'bge-m3', revision: 5, dataVersion: 12 };

  await t.test('cacheDecision: unchanged means reuse', () => {
    assert.equal(cacheDecision(cache, 'bge-m3', 5, 12), 'reuse');
  });

  await t.test('cacheDecision: a higher revision invalidates only the changed pages', () => {
    assert.equal(cacheDecision(cache, 'bge-m3', 6, 13), 'invalidate');
  });

  await t.test('cacheDecision: empty, a different model or a rolled-back revision is a reset', () => {
    assert.equal(cacheDecision(null, 'bge-m3', 5, 12), 'reset');
    assert.equal(cacheDecision(cache, 'mxbai', 5, 12), 'reset');
    assert.equal(cacheDecision(cache, 'bge-m3', 4, 12), 'reset');
  });

  await t.test('cacheDecision: a foreign writer is a reset, because we do not know what changed', () => {
    // data_version moved up while vectorRevision stayed the same.
    assert.equal(cacheDecision(cache, 'bge-m3', 5, 13), 'reset');
    // Our own writes bump both; that is simply an invalidate.
    assert.equal(cacheDecision(cache, 'bge-m3', 6, 12), 'invalidate');
  });

  await t.test('mayCache: full is full, and zero bytes is not kept', () => {
    // Nothing is evicted on purpose: under a sequential scan LRU throws away
    // exactly what is due again a few steps later (measured: 5% hit rate
    // instead of 50%).
    assert.equal(mayCache(0, 100, 1000), true);
    assert.equal(mayCache(900, 100, 1000), true);
    assert.equal(mayCache(901, 100, 1000), false);
    assert.equal(mayCache(0, 0, 1000), false);
    assert.equal(mayCache(0, 100, 0), false);
  });

  await t.test('rewriteAnchor: the fragment moves along with the page', () => {
    assert.equal(rewriteAnchor('https://old.test/a', 'https://new.test/b', 'https://old.test/a#heading'),
      'https://new.test/b#heading');
    assert.equal(rewriteAnchor('https://old.test/a', 'https://new.test/b', 'https://old.test/a'),
      'https://new.test/b');
  });

  await t.test('rewriteAnchor: if the prefix does not fit, it becomes the top of the page', () => {
    // Sticking a fragment onto a different URL would produce a link that goes
    // nowhere; the top of the page is the honest answer.
    assert.equal(rewriteAnchor('https://old.test/a', 'https://new.test/b', 'https://something/other#heading'),
      'https://new.test/b');
  });

  /* ================= search-worker-client.ts ================= */

  await t.test('restartDecision: do not restart while shutting down', () => {
    // Otherwise a clean shutdown is a restart loop.
    assert.equal(restartDecision(true, 0, 5, 'exit 0').action, 'stop');
  });

  await t.test('restartDecision: restart up to the limit, then give up', () => {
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

  await t.test('normalizeHost: host:port is allowed, because fetch wants a full URL', () => {
    assert.equal(normalizeHost('localhost:11434'), 'http://localhost:11434');
    assert.equal(normalizeHost('  localhost:11434  '), 'http://localhost:11434');
    assert.equal(normalizeHost('http://x.test'), 'http://x.test');
    assert.equal(normalizeHost('HTTPS://x.test'), 'HTTPS://x.test');
  });

  await t.test('mergeSection: returns a copy and leaves the defaults untouched', () => {
    // Otherwise a later override pollutes the module-global DEFAULTS object,
    // and you only notice that on the second loadConfig in one process.
    const base = { host: 'a', port: 1 };
    const out = mergeSection(base, { host: 'b' }, 'chat', 'test.json');
    assert.deepEqual(out, { host: 'b', port: 1 });
    assert.deepEqual(base, { host: 'a', port: 1 });
    assert.notEqual(out, base);
  });

  await t.test('mergeSection: an unknown key is an error, not silence', () => {
    // `"timeoutms": 1` loaded without a single word, with the default in it.
    assert.throws(() => mergeSection({ timeoutMs: 1 }, { timeoutms: 2 }, 'chat', 'test.json'),
      /Unknown key "chat\.timeoutms"/);
    assert.throws(() => mergeSection({ a: 1, b: 2 }, { c: 3, d: 4 }, 'chat', 'test.json'),
      /Unknown keys "chat\.c", "chat\.d"/);
  });

  await t.test('mergeSection: absent is fine, anything other than an object is not', () => {
    assert.deepEqual(mergeSection({ a: 1 }, undefined, 'chat', 'test.json'), { a: 1 });
    assert.throws(() => mergeSection({ a: 1 }, 'text', 'chat', 'test.json'), /must be an object/);
    assert.throws(() => mergeSection({ a: 1 }, [1], 'chat', 'test.json'), /must be an object/);
    assert.throws(() => mergeSection({ a: 1 }, null, 'chat', 'test.json'), /must be an object/);
  });

  await t.test('checkTypes: a field keeps the type of its default', () => {
    // `concurrency: "four"` ended up as NaN in `Array.from({ length: NaN })`:
    // zero workers, zero pages, and a diagnosis that sent you to the network
    // for a typo in the config.
    assert.throws(() => checkTypes({ warmup: true }, { warmup: 1 as never }, 'chat', 'x'), /true or false/);
    assert.throws(() => checkTypes({ n: 1 }, { n: 'four' as never }, 'chat', 'x'), /must be a number of 0 or higher/);
    assert.throws(() => checkTypes({ n: 1 }, { n: NaN }, 'chat', 'x'), /must be a number of 0 or higher/);
    assert.throws(() => checkTypes({ n: 1 }, { n: -1 }, 'chat', 'x'), /must be a number of 0 or higher/);
  });

  await t.test('checkTypes: only keepAlive may be a number where text belongs', () => {
    // The number exception applied by accident to *every* text field: `"model": 3`
    // got through that way and only blew up in provider.ts on `.trim()`.
    assert.doesNotThrow(() => checkTypes({ keepAlive: '10m' }, { keepAlive: -1 as never }, 'chat', 'x'));
    assert.throws(() => checkTypes({ model: '' }, { model: 3 as never }, 'chat', 'x'), /must be text/);
  });

  await t.test('checkTypes: for some fields zero is not a choice but silence', () => {
    assert.throws(() => checkTypes({ topK: 8 }, { topK: 0 }, 'search', 'x'), /at least 1/);
    assert.throws(() => checkTypes({ port: 4173 }, { port: 0 }, 'server', 'x'), /at least 1/);
    // recencyBoost *may* be zero: that turns the recency weighting off.
    assert.doesNotThrow(() => checkTypes({ recencyBoost: 0.15 }, { recencyBoost: 0 }, 'search', 'x'));
  });

  await t.test('checkTypes: whole numbers and upper bounds', () => {
    assert.throws(() => checkTypes({ port: 4173 }, { port: 80.5 }, 'server', 'x'), /must be a whole number/);
    assert.throws(() => checkTypes({ topK: 8 }, { topK: 8.5 }, 'search', 'x'), /must be a whole number/);
    assert.throws(() => checkTypes({ minVectorScore: 0.35 }, { minVectorScore: 2 }, 'search', 'x'), /must lie between 0 and 1/);
    assert.doesNotThrow(() => checkTypes({ minScore: 0.01 }, { minScore: 0.5 }, 'search', 'x'));
  });

  await t.test('mergeSection: a prototype key is an unknown key, not a known one', () => {
    // `k in base` walks the prototype, so `toString` and `constructor` loaded
    // without a word. `__proto__` as JSON.parse makes it: an own property.
    for (const key of ['toString', 'constructor', 'hasOwnProperty', '__proto__']) {
      const override = JSON.parse(`{"${key}": 1}`);
      assert.throws(() => mergeSection({ topK: 8 }, override, 'search', 'x'),
        new RegExp(`Unknown key "search\\.${key}"`), key);
    }
    assert.deepEqual(mergeSection({ topK: 8 }, { topK: 5 }, 'search', 'x'), { topK: 5 });
  });

  await t.test('readText: a wrong-typed dbPath, title, subtitle or answerLanguage is an error, not the default', () => {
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

  await t.test('checkCrossFields: overlap below the chunk size, topK within the candidates', () => {
    const chunk = { targetChars: 1400, overlapChars: 200, minChars: 120, stripTopLevelChrome: true };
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

  await t.test('drainWithin: waits for in-flight work at most the bound, and says how much is left', async () => {
    // The upload preClose waited without a bound, past Fastify's close deadline.
    const never = new Promise(() => {});
    const failed = Promise.reject(new Error('item failed'));
    const started = Date.now();
    assert.equal(await drainWithin([Promise.resolve(), failed, never], 50), 1);
    assert(Date.now() - started < 1000);
    // Everything settled: back at once, not after the bound.
    const quick = Date.now();
    assert.equal(await drainWithin([Promise.resolve(), Promise.reject(new Error('x'))], 60_000), 0);
    assert(Date.now() - quick < 1000);
    assert.equal(await drainWithin([], 60_000), 0);
  });

  await t.test('createShutdown: a signal during startup waits for it and then closes the store', async () => {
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

  await t.test('createShutdown: a second signal forces exit 130', async () => {
    const exits: number[] = [];
    let clock = 0;
    const shutdown = createShutdown((code) => exits.push(code), () => {}, () => clock);
    shutdown.starting(new Promise(() => {}));
    shutdown.onSignal();
    clock += DUPLICATE_SIGNAL_MS;
    shutdown.onSignal();
    assert.deepEqual(exits, [130]);
  });

  await t.test('createShutdown: the same signal relayed by tsx or npm is not a second request', async () => {
    // `kill -INT -- -pgid` on a `bash -c "tsx src/server.ts"` job with an upload
    // in flight: the app got its own SIGINT plus the launcher's relayed copy, took
    // that for impatience, exited 130 and left the WAL behind in 4 of 9 tries.
    const exits: number[] = [];
    let clock = 5_000;
    const shutdown = createShutdown((code) => exits.push(code), () => {}, () => clock);
    shutdown.starting(new Promise(() => {}));
    shutdown.onSignal();
    clock += 60;
    shutdown.onSignal();
    clock += 30;
    shutdown.onSignal();
    assert.deepEqual(exits, [], 'copies within the window are ignored; the clean close goes on');
    clock += DUPLICATE_SIGNAL_MS;
    shutdown.onSignal();
    assert.deepEqual(exits, [130], 'a real second request after the window still forces the exit');
  });

  await t.test('createShutdown: a failed startup or a failed close still exits', async () => {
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

  await t.test('createShutdown: a failed listen closes machine and app, then exits 1', async () => {
    const log: string[] = [];
    const reports: string[] = [];
    const shutdown = createShutdown((code) => log.push(`exit ${code}`), (m) => reports.push(m));
    shutdown.starting(Promise.resolve({ app: closable(log, 'app'), machine: closable(log, 'machine') }));
    shutdown.fail(new Error('listen EADDRINUSE: address already in use'));
    assert.equal(shutdown.requested, true);
    // A signal during that close is the same stop, not a second request.
    shutdown.onSignal();
    for (let i = 0; i < 10 && !log.includes('exit 1'); i++) await new Promise((r) => setImmediate(r));
    assert.deepEqual(log, ['machine', 'app', 'exit 1']);
    assert.match(reports[0]!, /EADDRINUSE/);
  });

  await t.test('readSources: a valid list comes back trimmed', () => {
    assert.deepEqual(readSources([{ id: ' jira ', title: ' Jira ' }]), [{ id: 'jira', title: 'Jira' }]);
  });

  await t.test('readSources: a duplicate id points at the earlier position', () => {
    // Two sources with the same id share their pages, their label and their
    // cleanup, and that is invisible in the index.
    assert.throws(() => readSources([{ id: 'a', title: 'A' }, { id: 'a', title: 'B' }]),
      /sources\[1\]\.id "a" is already used by sources\[0\]/);
  });

  await t.test('readSources: a bare URL string says *why* that is no longer possible', () => {
    assert.throws(() => readSources(['https://x.test']), /a bare URL string cannot carry an "id"/);
    assert.throws(() => readSources([42]), /must be an object/);
  });

  await t.test('readSources: id and title are both required', () => {
    assert.throws(() => readSources([{ title: 'A' }]), /sources\[0\] has no "id"/);
    assert.throws(() => readSources([{ id: '  ', title: 'A' }]), /has no "id"/);
    assert.throws(() => readSources([{ id: 'a' }]), /sources\[0\]\.title is missing/);
    assert.throws(() => readSources([{ id: 'a', title: '   ' }]), /title is missing/);
  });

  await t.test('readSources: the id goes into the query string and is therefore restricted', () => {
    for (const id of ['a b', 'a/b', 'a?b', 'a&b', 'ä']) {
      assert.throws(() => readSources([{ id, title: 'A' }]), /may only contain letters, digits/, id);
    }
    for (const id of ['a.b', 'a_b', 'a-b', 'A1']) {
      assert.doesNotThrow(() => readSources([{ id, title: 'A' }]), id);
    }
  });

  await t.test('readSources: the crawl fields that moved away are refused by name', () => {
    // "Unknown key" would send you looking for a typo that is not there.
    for (const field of ['url', 'path', 'scope', 'maxPages', 'include', 'exclude']) {
      assert.throws(() => readSources([{ id: 'a', title: 'A', [field]: 'x' }]),
        /no longer belong in the app config/, field);
    }
    assert.throws(() => readSources([{ id: 'a', title: 'A', color: 'red' }]), /unknown key\(s\) "color"/);
  });

  /* ================= upload.ts ================= */

  await t.test('applyHeadingAnchors: {#id} becomes a real id on the heading', () => {
    assert.equal(applyHeadingAnchors('<h2>Comment — X {#comment-88530}</h2>'),
      '<h2 id="comment-88530">Comment — X</h2>');
  });

  await t.test('applyHeadingAnchors: inline markup in the heading survives', () => {
    // With `[^<]` the match stopped at the first inline tag: the heading got no
    // id (so the citation landed on the top of the page) and `{#comment-1}`
    // stayed there literally — in the heading text, in FTS and in the embedding.
    assert.equal(applyHeadingAnchors('<h2>Comment — <strong>De Vries</strong> {#comment-1}</h2>'),
      '<h2 id="comment-1">Comment — <strong>De Vries</strong></h2>');
  });

  await t.test('applyHeadingAnchors: never runs past the next heading', () => {
    // With `[\s\S]` the anchor landed on the wrong chunk.
    const out = applyHeadingAnchors('<h2>First</h2><p>text</p><h2>Second {#two}</h2>');
    assert.equal(out, '<h2>First</h2><p>text</p><h2 id="two">Second</h2>');
  });

  await t.test('applyHeadingAnchors: without an anchor nothing changes', () => {
    assert.equal(applyHeadingAnchors('<h2>Regular heading</h2>'), '<h2>Regular heading</h2>');
    assert.equal(applyHeadingAnchors('<p>Leave {#this} alone</p>'), '<p>Leave {#this} alone</p>');
  });

  await t.test('applyHeadingAnchors: whitespace around the anchor goes, whatever the kind', () => {
    assert.equal(applyHeadingAnchors('<h3>A \t\n{#x}  </h3>'), '<h3 id="x">A</h3>');
    assert.equal(applyHeadingAnchors('<h2>{#only}</h2>'), '<h2 id="only"></h2>');
    // Only the last anchor counts; an earlier one is heading text.
    assert.equal(applyHeadingAnchors('<h2>A {#x} {#y}</h2>'), '<h2 id="y">A {#x}</h2>');
  });

  await t.test('applyHeadingAnchors: a long run of spaces in a heading is not quadratic', () => {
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

  await t.test('splitOversized: what fits stays one block', () => {
    const pieces = splitOversized(block('short'), 1000);
    assert.equal(pieces.length, 1);
    assert.equal(pieces[0]!.text, 'short');
  });

  await t.test('splitOversized: every piece stays within the limit', () => {
    const longText = Array.from({ length: 40 }, (_, i) => `Line number ${i} with some text too.`).join(' ');
    const pieces = splitOversized(block(longText), 200);
    assert(pieces.length > 1);
    for (const piece of pieces) assert(piece.text.length <= 200, `${piece.text.length}: ${piece.text}`);
  });

  await t.test('splitOversized: code is neither trimmed nor duplicated', () => {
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

  await t.test('splitOversized: a table repeats its header row in every piece', () => {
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

  await t.test('splitOversized: one word longer than the limit yields no empty piece', () => {
    const pieces = splitOversized(block('x'.repeat(500)), 100);
    assert(pieces.length >= 1);
    for (const piece of pieces) assert(piece.text.length > 0);
  });

  await t.test('splitOversized: never cuts a surrogate pair in half', () => {
    const pieces = splitOversized(block('😀'.repeat(200)), 100);
    for (const piece of pieces) assert(!/[\uD800-\uDBFF]$|^[\uDC00-\uDFFF]/.test(piece.text), JSON.stringify(piece.text.slice(-4)));
  });
});

/**
 * A second round of unit tests on the core: what was still sitting behind a
 * route, a cheerio walk or a SQLite connection after the first round, plus a
 * number of functions that were exported but never called directly — those
 * showed up in the coverage as "covered" because some integration test happened
 * to pass by.
 */
test('Unit — core logic, round two', async (t) => {

  /* ================= request.ts, second round ================= */

  await t.test('abortOnClose: a completed response is not an aborted request', () => {
    // Without this guard *every* successful response aborted the work behind it.
    assert.equal(abortOnClose(true), false);
    assert.equal(abortOnClose(false), true);
  });

  await t.test('sseAfterWrite: a full socket means waiting, not an error', () => {
    assert.equal(sseAfterWrite(true), 'continue');
    assert.equal(sseAfterWrite(false), 'wait');
  });

  await t.test('mayHeartbeat: do not knock on a socket that is already full or closed', () => {
    // The heartbeat skipped the write as soon as `writableNeedDrain` was set,
    // and therefore did not notice that the consumer was not reading.
    assert.equal(mayHeartbeat(false, false), true);
    assert.equal(mayHeartbeat(false, true), false);
    assert.equal(mayHeartbeat(true, false), false);
  });

  await t.test('uploadSummary: the four statuses are counted separately', () => {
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

  await t.test('uploadSummary: queueMs is the waiting time, totalMs the whole request', () => {
    const out = uploadSummary([], { started: 100, processingStarted: 150.4, now: 900.6 });
    assert.equal(out.timings.queueMs, 50);
    assert.equal(out.timings.totalMs, 801);
    assert.equal(out.new + out.updated + out.skipped + out.failed, 0);
  });

  /* ================= model.ts ================= */

  await t.test('splitLines: keeps the unfinished tail apart', () => {
    // A line that falls across two network chunks is the normal course of
    // events; without keeping the rest, every second `data:` line misses its
    // beginning.
    assert.deepEqual(splitLines('one\ntwo\nth'), { lines: ['one', 'two'], rest: 'th' });
    assert.deepEqual(splitLines('one\ntwo\n'), { lines: ['one', 'two'], rest: '' });
    assert.deepEqual(splitLines('nothing yet'), { lines: [], rest: 'nothing yet' });
    assert.deepEqual(splitLines(''), { lines: [], rest: '' });
  });

  await t.test('splitLines: empty lines stay, because SSE separates with them', () => {
    assert.deepEqual(splitLines('data: 1\n\ndata: 2\n'), { lines: ['data: 1', '', 'data: 2'], rest: '' });
  });

  await t.test('unreachableHint: `ollama serve` only where that is the next step', () => {
    // With protocol `openai` you start nothing with `ollama serve`; sending that
    // hint is the wrong next step for someone running vLLM.
    assert.doesNotMatch(unreachableHint('openai'), /ollama serve/);
    assert.match(unreachableHint('ollama'), /ollama serve/);
    assert.match(unreachableHint(null), /ollama serve/);
  });

  /* ================= indexer.ts ================= */

  await t.test('dimensionConflict: measures against the first *new* vector', () => {
    // Not against `vectors[0]`: that one may be reused and therefore come from
    // the old model.
    const old = new Float32Array(1024);
    const fresh = new Float32Array(768);
    const vectors: Float32Array[] = [old, fresh];
    assert.equal(dimensionConflict(vectors, 1), true);
    assert.equal(dimensionConflict([new Float32Array(768), new Float32Array(768)], 1), false);
  });

  await t.test('dimensionConflict: skips the holes, because the array is sparsely filled', () => {
    // `vectors` is assigned per index; `.some()` skips holes, and that breaks
    // the moment someone turns it into a plain for loop.
    const vectors: Float32Array[] = [];
    vectors[0] = new Float32Array(768);
    vectors[3] = new Float32Array(768);
    assert.equal(dimensionConflict(vectors, 3), false);
    assert.equal(dimensionConflict([], 0), false);
  });

  await t.test('isEmpty: distinguishes an empty extraction from an indexed page', () => {
    assert.equal(isEmpty({ empty: true, url: 'https://x' } as never), true);
    assert.equal(isEmpty({ chunks: 3 } as never), false);
  });

  /* ================= config.ts ================= */

  const endpoint = () => ({ host: 'localhost:11434', protocol: 'auto', keepAlive: '10m' });

  await t.test('validateEndpoint: normalizes the host in place', () => {
    // `"localhost:11434"` loaded just fine and only died on the first request
    // with `Invalid URL`, presented as "start `ollama serve`".
    const ep = endpoint();
    validateEndpoint(ep, 'chat');
    assert.equal(ep.host, 'http://localhost:11434');
  });

  await t.test('validateEndpoint: keepAlive as a string needs a unit', () => {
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

  await t.test('validateEndpoint: protocol knows exactly three values', () => {
    for (const p of ['auto', 'ollama', 'openai']) {
      assert.doesNotThrow(() => validateEndpoint({ ...endpoint(), protocol: p }, 'chat'), p);
    }
    assert.throws(() => validateEndpoint({ ...endpoint(), protocol: 'vllm' }, 'chat'), /"auto", "ollama" or "openai"/);
  });

  await t.test('validateEndpoint: a host without a hostname is an error', () => {
    assert.throws(() => validateEndpoint({ ...endpoint(), host: 'http://' }, 'chat'), /is not a usable URL/);
    assert.throws(() => validateEndpoint({ ...endpoint(), host: '' }, 'chat'), /is not a usable URL/);
  });

  await t.test('readEnv: the old AI_SITE_ name is an error, not silence', () => {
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

  await t.test('applyHeading: the heading path follows the level', () => {
    const s = state();
    applyHeading(s, 1, 'Title', undefined);
    assert.deepEqual(s.headingPath, ['Title']);
    applyHeading(s, 2, 'Section', undefined);
    assert.deepEqual(s.headingPath, ['Title', 'Section']);
    applyHeading(s, 2, 'Other section', undefined);
    assert.deepEqual(s.headingPath, ['Title', 'Other section']);
  });

  await t.test('applyHeading: a skipped level pads instead of inheriting', () => {
    // Going from h2 to h4 must not take over a heading from another branch.
    const s = state();
    applyHeading(s, 2, 'Section', undefined);
    applyHeading(s, 4, 'Deep', undefined);
    assert.deepEqual(s.headingPath, ['', 'Section', '', 'Deep']);
  });

  await t.test('applyHeading: an own id becomes the anchor for everything below it', () => {
    let s = applyHeading(state(), 2, 'FAQ', 'faq');
    assert.equal(s.anchor, 'faq');
    assert.equal(s.anchorLevel, 2);
    // A deeper heading without an id keeps the anchor of the enclosing section.
    s = applyHeading(s, 3, 'Subquestion', undefined);
    assert.equal(s.anchor, 'faq');
  });

  await t.test('applyHeading: a sibling without an id does *not* inherit the anchor', () => {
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

  await t.test('fenceCode: the fence is longer than the longest run of backticks inside it', () => {
    // Otherwise the code closes itself halfway.
    assert.match(fenceCode('plain code'), /^```\n/);
    const fenced = fenceCode('there is a ``` in here');
    const fence = /^(`+)\n/.exec(fenced)![1]!;
    assert(fence.length >= 4, `fence is ${fence.length} long`);
    assert(fenced.endsWith(`\n${fence}`));
  });

  /* ================= store.ts ================= */

  await t.test('pageQueries: the id goes before the URL', () => {
    const q = pageQueries({ source: 'a', externalId: 'PROJ-1', url: 'https://x.test/a' });
    assert.equal(q.length, 2);
    assert.match(q[0]!.sql, /external_id = \?/);
    assert.deepEqual(q[0]!.params, ['a', 'PROJ-1']);
  });

  await t.test('pageQueries: with an id only a legacy row may be taken over', () => {
    // Without `external_id IS NULL` one item hijacks the row of another: two
    // items with the same URL find each other, and the first one wins.
    const withId = pageQueries({ source: 'a', externalId: 'PROJ-1', url: 'https://x.test/a' });
    assert.match(withId[1]!.sql, /external_id IS NULL/);
    const withoutId = pageQueries({ source: 'a', url: 'https://x.test/a' });
    assert.equal(withoutId.length, 1);
    assert.doesNotMatch(withoutId[0]!.sql, /external_id IS NULL/);
  });

  await t.test('pageQueries: without a url and without an id there is nothing to look up', () => {
    assert.deepEqual(pageQueries({ source: 'a' }), []);
    assert.equal(pageQueries({ source: 'a', externalId: 'x' }).length, 1);
  });

  await t.test('LruMap: reading moves an entry to the back, so the hottest one stays', () => {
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

  await t.test('LruMap: the limit is never exceeded', () => {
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

  await t.test('topKFromBlocks: returns the highest scores in order', () => {
    const b = block([1, 2, 3], [[1, 0], [0.9, 0.1], [0, 1]]);
    const out = topKFromBlocks(Float32Array.from([1, 0]), [b], 2);
    assert.deepEqual(out.map((h) => h.id), [1, 2]);
    assert(out[0]!.score > out[1]!.score);
  });

  await t.test('topKFromBlocks: fewer vectors than limit gives fewer, not empty slots', () => {
    const out = topKFromBlocks(Float32Array.from([1, 0]), [block([7], [[1, 0]])], 5);
    assert.equal(out.length, 1);
    assert.equal(out[0]!.id, 7);
  });

  await t.test('topKFromBlocks: a block with a different dimension does not count', () => {
    // That is a block from *another* embed model; comparing those produces a
    // number that means nothing.
    const other = block([9], [[1, 0, 0]]);
    const out = topKFromBlocks(Float32Array.from([1, 0]), [other, block([1], [[1, 0]])], 5);
    assert.deepEqual(out.map((h) => h.id), [1]);
  });

  await t.test('topKFromBlocks: the pruning never drops a real hit', () => {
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

  await t.test('LruMap: setting the same key again does not grow it', () => {
    const cache = new LruMap<string, number>(3);
    for (let i = 0; i < 10; i++) cache.set('a', i);
    assert.equal(cache.size, 1);
    assert.equal(cache.get('a'), 9);
  });

  await t.test('LruMap: a limit of zero stores nothing instead of holding one entry', () => {
    const cache = new LruMap<string, number>(0);
    cache.set('a', 1);
    assert.equal(cache.size, 0);
    assert.equal(cache.get('a'), undefined);
  });

  await t.test('topKFromBlocks: equal scores keep arrival order, and a later tie never evicts an earlier one', () => {
    // Pins what the insertion loop did implicitly, so that a faster structure
    // cannot change which of two equal passages makes the cut.
    const b = block([1, 2, 3, 4, 5], [[1, 0], [1, 0], [0.5, 0], [1, 0], [1, 0]]);
    assert.deepEqual(topKFromBlocks(Float32Array.from([1, 0]), [b], 3, undefined, null).map((h) => h.id), [1, 2, 4]);
    assert.deepEqual(topKFromBlocks(Float32Array.from([1, 0]), [b], 5, undefined, null).map((h) => h.id), [1, 2, 4, 5, 3]);
  });

  await t.test('topKFromBlocks: a large K over ascending scores stays O(N log K)', () => {
    // Every row beats the K-th best, the worst case for a sorted-array insert:
    // 400,000 rows × K 4096 is ~1.6 billion moves. K reaches 4096 through the
    // doubling candidate budget in `search`.
    const rows = 400_000;
    const matrix = new Float32Array(rows);
    const ids = new Float64Array(rows);
    for (let i = 0; i < rows; i++) { matrix[i] = i + 1; ids[i] = i; }
    const started = performance.now();
    const out = topKFromBlocks(Float32Array.from([1]), [{ ids, matrix, dim: 1 }], 4096, undefined, null);
    const elapsed = performance.now() - started;
    assert.equal(out.length, 4096);
    assert.equal(out[0]!.id, rows - 1);
    assert.equal(out[4095]!.id, rows - 4096);
    assert(elapsed < 1000, `took ${Math.round(elapsed)} ms`);
  });

  /* ================= openai.ts ================= */

  await t.test('foldSystemIntoUser: the system text goes before the first user turn', () => {
    // Gemma-like chat templates refuse the system role with HTTP 400 from the
    // Jinja template.
    const out = foldSystemIntoUser([
      { role: 'system', content: 'Instructions.' },
      { role: 'user', content: 'Question?' },
    ]);
    assert.deepEqual(out, [{ role: 'user', content: 'Instructions.\n\nQuestion?' }]);
  });

  await t.test('foldSystemIntoUser: multiple system messages are merged', () => {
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

  await t.test('foldSystemIntoUser: without a system message everything stays as it is', () => {
    const input = [{ role: 'user' as const, content: 'Question?' }];
    assert.equal(foldSystemIntoUser(input), input);
  });

  await t.test('foldSystemIntoUser: without a user turn the system text becomes one itself', () => {
    const out = foldSystemIntoUser([{ role: 'system', content: 'Instructions.' }]);
    assert.deepEqual(out, [{ role: 'user', content: 'Instructions.' }]);
  });

  /* ================= provider.ts ================= */

  const cfg = (embed: unknown) => ({
    chat: { host: 'http://h', model: 'chat', protocol: 'openai' },
    embed,
  }) as never;

  await t.test('modelInfo: without an embed endpoint the search mode is keyword-only', () => {
    // That value drives both the terminal line and the text in the UI.
    assert.equal(modelInfo(cfg(null)).searchMode, 'keyword');
    assert.equal(modelInfo(cfg(null)).embedModel, null);
    assert.equal(modelInfo(cfg({ model: 'bge-m3', protocol: 'ollama' })).searchMode, 'hybrid');
    assert.equal(modelInfo(cfg({ model: 'bge-m3', protocol: 'ollama' })).embedProtocol, 'ollama');
  });

  await t.test('initialStatus: the initial state is not-ok and carries the same fields', () => {
    const status = initialStatus(cfg(null), 'not connected yet');
    assert.equal(status.ok, false);
    assert.equal(status.message, 'not connected yet');
    assert.equal(status.host, 'http://h');
    assert.equal(status.searchMode, 'keyword');
  });

  /* ================= chunk.ts ================= */

  await t.test('embeddableText: title and heading as context, then the text', () => {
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

  await t.test('mergeTinyChunks: small chunks are absorbed into their predecessor', () => {
    const out = mergeTinyChunks([chunk('a'.repeat(500)), chunk('short')], 100);
    assert.equal(out.length, 1);
    assert.match(out[0]!.text, /\nshort$/);
  });

  await t.test('mergeTinyChunks: only within the same page, heading and anchor', () => {
    // Otherwise text moves to a section it is not in, together with the deep
    // link of that other section.
    for (const other of [{ heading: 'Other heading' }, { anchorUrl: 'https://x.test/a#b' }, { url: 'https://x.test/b' }]) {
      const out = mergeTinyChunks([chunk('a'.repeat(500)), chunk('short', other)], 100);
      assert.equal(out.length, 2, JSON.stringify(other));
    }
  });

  await t.test('mergeTinyChunks: a heading keeps a short chunk alive', () => {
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

  await t.test('mergeTinyChunks: never throws *everything* away', () => {
    // If nothing is left, the noise threshold is the wrong answer: apparently
    // this was all that was on the page.
    const out = mergeTinyChunks([chunk('short', { heading: '' })], 100);
    assert.equal(out.length, 1);
  });

  /* ================= answer.ts ================= */

  await t.test('parseMode: both spellings, just like the client', () => {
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

  await t.test('selectContext: takes as many passages as the budget allows', () => {
    // Measured with three passages of 3000 characters: a 6000 window gives
    // three, 4000 gives two, 3000 gives one.
    const hits = [1, 2, 3].map((n) => hit(n, String.fromCharCode(96 + n).repeat(3000)));
    assert.equal(selectContext('Question?', hits, budget(6_000), 0, 'FENCE').length, 3);
    assert.equal(selectContext('Question?', hits, budget(4_000), 0, 'FENCE').length, 2);
    assert.equal(selectContext('Question?', hits, budget(3_000), 0, 'FENCE').length, 1);
  });

  await t.test('selectContext: identical passages from the same page count once', () => {
    // Only identical text within the same page *and* section is redundant.
    const same = [hit(1, 'exactly the same text'), hit(1, 'exactly the same text')];
    assert.equal(selectContext('Question?', same, budget(32_000), 0, 'FENCE').length, 1);
  });

  await t.test('selectContext: maxTokens counts in full against the budget', () => {
    // The answer has to fit too. Measured with one passage of 40,000 characters
    // in a window of 16,000: 40000, 35213 and 23213 characters.
    const hits = [hit(1, 'a'.repeat(40_000))];
    const length = (maxTokens: number) => selectContext('Question?', hits, budget(16_000, maxTokens), 0, 'FENCE')[0]!.text.length;
    assert(length(8000) < length(4000), `${length(8000)} must be shorter than ${length(4000)}`);
    assert(length(4000) < length(1000), `${length(4000)} must be shorter than ${length(1000)}`);
  });

  await t.test('selectContext: a single passage that does not fit is truncated, not left out', () => {
    // If we leave it whole, Ollama truncates it itself — and that may hit
    // exactly the instructions at the top of the prompt.
    const out = selectContext('Question?', [hit(1, 'a'.repeat(40_000))], budget(3_000), 0, 'FENCE');
    assert.equal(out.length, 1);
    assert(out[0]!.text.length < 40_000, `not truncated: ${out[0]!.text.length}`);
    assert(out[0]!.text.length > 0);
  });

  await t.test('selectContext: a window that does not even fit the instructions is an error', () => {
    assert.throws(() => selectContext('Question?', [hit(1, 'x')], budget(1024, 1000), 0, 'FENCE'),
      (err: unknown) => (err as { code?: string }).code === 'error.context');
  });

  /* ================= upload.ts ================= */

  await t.test('readItem: the url is checked before the id', () => {
    // An item missing both has to report the url: that is the more fundamental
    // error.
    const out = readItem({ body: 'text' }, 0) as { reason: string };
    assert.match(out.reason, /url/);
  });

  await t.test('readItem: a seconds epoch is refused, milliseconds are not', () => {
    // Anything below 1e11 ms is before 1973 and therefore almost certainly
    // seconds; accepting that silently would push the item to 1970 and let it
    // land at the bottom.
    const base = { id: 'a', url: 'https://x.test/a', body: 'text' };
    const seconds = readItem({ ...base, lastUpdated: 1_700_000_000 }, 0) as { reason?: string };
    assert(seconds.reason, 'seconds epoch was accepted');
    const ms = readItem({ ...base, lastUpdated: 1_700_000_000_000 }, 0) as { lastUpdated?: number };
    assert.equal(ms.lastUpdated, 1_700_000_000_000);
  });

  await t.test('readItem: a numeric id is "must be a string", not "missing"', () => {
    // "field id is missing" on `"id": 10001` sent people looking for a field
    // that was plainly there.
    const out = readItem({ id: 10001, url: 'https://x.test/a', body: 'text' }, 0) as { reason: string };
    assert.match(out.reason, /"id" must be a string \(got: number\)/);
    assert.match((readItem({ url: 'https://x.test/a', body: 'text' }, 0) as { reason: string }).reason, /"id" is missing/);
  });

  await t.test('readItem: a lone surrogate is refused, naming the field', () => {
    // SQLite stores U+FFFD in its place, so the stored item never equals the
    // sent one and it was processed again on every run.
    const base = { id: 'a', url: 'https://x.test/a', body: 'text', title: 'T' };
    for (const field of ['id', 'url', 'title', 'body'] as const) {
      const value = field === 'url' ? 'https://x.test/\ud83d' : `cut \ud83d`;
      const out = readItem({ ...base, [field]: value }, 0) as { reason?: string };
      assert.match(out.reason ?? '', new RegExp(`"${field}" contains a lone surrogate`), field);
    }
    assert.equal(malformedField({ body: 'emoji 😀 whole' }), null);
    assert.equal(malformedField({ body: 'low first \ude00' }), 'body');
  });

  await t.test('parseIsoDate: ISO-8601 only; the lenient Date parse is gone', () => {
    // Each of these was finite under `new Date()`, and so a wrong date that
    // looked right: "1" was 2000-12-31, "12345" the year 12345.
    for (const text of ['1', '12345', 'Sep 7', '+275000-01-01', '2026-02-30', '2026-13-01', '2026-09-07T24:00',
      '2026-09-07T10:03:00+25:00', 'yesterday', '2026-9-7', ' 2026-09-07']) {
      assert.equal(parseIsoDate(text), null, text);
    }
    assert.equal(parseIsoDate('2026-09-07'), Date.UTC(2026, 8, 7));
    // Without a zone the time is UTC, whatever the server's own zone is.
    assert.equal(parseIsoDate('2026-09-07T10:03'), Date.UTC(2026, 8, 7, 10, 3));
    assert.equal(parseIsoDate('2026-09-07T10:03:00'), Date.UTC(2026, 8, 7, 10, 3));
    assert.equal(parseIsoDate('2026-09-07T10:03:00.5Z'), Date.UTC(2026, 8, 7, 10, 3, 0, 500));
    assert.equal(parseIsoDate('2026-09-07 10:03:00+02:00'), Date.UTC(2026, 8, 7, 8, 3));
    assert.equal(parseIsoDate('2026-09-07T10:03:00-0130'), Date.UTC(2026, 8, 7, 11, 33));
    assert.equal(parseIsoDate('2024-02-29T00:00:00Z'), Date.UTC(2024, 1, 29));
    // Linear on a long near-miss.
    const start = Date.now();
    parseIsoDate('2026-09-07T10:03:00.' + '1'.repeat(200_000));
    assert(Date.now() - start < 1000);
  });

  await t.test('readItem: a lastUpdated that is not ISO-8601, or lies in the future, is refused', () => {
    const now = Date.UTC(2026, 8, 27, 12);
    const base = { id: 'a', url: 'https://x.test/a', body: 'text' };
    const reason = (lastUpdated: unknown) => (readItem({ ...base, lastUpdated }, 0, now) as { reason?: string }).reason;
    assert.match(reason('1') ?? '', /ISO-8601/);
    assert.match(reason('Sep 7') ?? '', /ISO-8601/);
    // A future date keeps the maximum recency weight until it arrives.
    assert.match(reason('2062-09-27') ?? '', /in the future/);
    assert.match(reason(now + 2 * 86_400_000) ?? '', /in the future/);
    // Within a day is clock skew, not a wrong date.
    assert.equal(reason('2026-09-28T06:00:00Z'), undefined);
    const ok = readItem({ ...base, lastUpdated: '2026-09-07T10:03:00' }, 0, now) as { lastUpdated: number };
    assert.equal(ok.lastUpdated, Date.UTC(2026, 8, 7, 10, 3));
  });

  await t.test('readItem: a valid item comes out as an UploadItem', () => {
    const out = readItem({ id: 'a', url: 'https://x.test/a', body: 'text', title: 'T' }, 0) as { id: string; reason?: string };
    assert.equal(out.reason, undefined);
    assert.equal(out.id, 'a');
  });
});

test('Unit — group commit, checkpoint policy, vector_changes floor', async (t) => {

  /* ================= group-commit.ts ================= */

  // A runner like the store's: every work in order, each isolated.
  const isolating = (log: string[]) => (works: (() => unknown)[]): ItemOutcome[] => {
    log.push(`group of ${works.length}`);
    return works.map((work): ItemOutcome => {
      try { return { ok: true, value: work() }; } catch (error) { return { ok: false, error }; }
    });
  };

  await t.test('groupFull: a full group commits at once, a group of one when grouping is off', () => {
    assert.equal(groupFull(31, 32), false);
    assert.equal(groupFull(32, 32), true);
    assert.equal(groupFull(1, 1), true);
    assert.equal(groupFull(1, 0), true, 'a size below one means no grouping, not never committing');
  });

  await t.test('GroupCommit: items that finish together share one commit, each settles with its own outcome', async () => {
    const log: string[] = [];
    const group = new GroupCommit(isolating(log), { maxItems: 32, maxDelayMs: 5 });
    const results = await Promise.allSettled([
      group.enqueue(() => 'a'),
      group.enqueue(() => { throw new Error('b broke'); }),
      group.enqueue(() => 'c'),
    ]);
    assert.deepEqual(log, ['group of 3']);
    assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'rejected', 'fulfilled']);
    assert.equal((results[0] as PromiseFulfilledResult<string>).value, 'a');
    assert.match(String((results[1] as PromiseRejectedResult).reason), /b broke/);
    assert.equal(group.groups, 1);
  });

  await t.test('GroupCommit: a full group does not wait for the timer', async () => {
    const log: string[] = [];
    const group = new GroupCommit(isolating(log), { maxItems: 2, maxDelayMs: 60_000 });
    const both = Promise.all([group.enqueue(() => 1), group.enqueue(() => 2)]);
    assert.deepEqual(log, ['group of 2'], 'committed synchronously on the second item');
    assert.deepEqual(await both, [1, 2]);
    const third = group.enqueue(() => 3);
    assert.equal(group.size, 1);
    group.close();
    assert.equal(await third, 3);
  });

  await t.test('GroupCommit: close() writes the pending group and refuses new work', async () => {
    const log: string[] = [];
    const group = new GroupCommit(isolating(log), { maxItems: 32, maxDelayMs: 60_000 });
    const pending = group.enqueue(() => 'kept');
    group.close();
    assert.deepEqual(log, ['group of 1']);
    assert.equal(await pending, 'kept');
    await assert.rejects(group.enqueue(() => 'late'), /closed/);
  });

  await t.test('GroupCommit: a group that fails to commit fails every item in it', async () => {
    const group = new GroupCommit(() => { throw new Error('database is locked'); }, { maxItems: 2, maxDelayMs: 5 });
    const results = await Promise.allSettled([group.enqueue(() => 1), group.enqueue(() => 2)]);
    assert.deepEqual(results.map((r) => r.status), ['rejected', 'rejected']);
    assert.equal(group.groups, 0);
  });

  /* ================= checkpoint-policy.js ================= */

  const quiet = {
    dirty: false, sinceCheckpointMs: 0, intervalMs: 1000, walBytes: 0, walBytesAtCheckpoint: 0,
    growthBytes: 16 << 20, idleMs: 0, idleAfterMs: 10_000, lastComplete: false, truncateAboveBytes: 64 << 20,
    walUsedBytes: 0, catchUpAboveBytes: 32 << 20,
    // The burst rule off; it has a test of its own below.
    quietMs: 0, burstWalBytes: 256 << 20,
  };

  await t.test('nextCheckpoint: passive after writes, at most once per interval, at once on a burst', () => {
    assert.equal(nextCheckpoint(quiet), 'none', 'nothing written, nothing to do');
    assert.equal(nextCheckpoint({ ...quiet, dirty: true, sinceCheckpointMs: 400 }), 'none');
    assert.equal(nextCheckpoint({ ...quiet, dirty: true, sinceCheckpointMs: 1000 }), 'passive');
    assert.equal(nextCheckpoint({ ...quiet, dirty: true, sinceCheckpointMs: 10, walBytes: 17 << 20 }), 'passive');
  });

  await t.test('nextCheckpoint: a WAL the passive checkpoints cannot catch up with gets a catch-up', () => {
    // Under steady commits a passive checkpoint never reaches the last frame,
    // SQLite never reuses the WAL from the top, and the file grew to ~100 MiB
    // for 1000 items.
    const busy = { ...quiet, dirty: true, sinceCheckpointMs: 1000 };
    assert.equal(nextCheckpoint({ ...busy, walUsedBytes: 20 << 20 }), 'passive');
    assert.equal(nextCheckpoint({ ...busy, walUsedBytes: 40 << 20 }), 'catch-up');
    assert.equal(nextCheckpoint({ ...busy, sinceCheckpointMs: 10, walUsedBytes: 40 << 20 }), 'none', 'still once per interval');
    // The file never shrinks; after a reset its size says nothing.
    assert.equal(nextCheckpoint({ ...busy, walBytes: 200 << 20, walBytesAtCheckpoint: 200 << 20 }), 'passive');
  });

  await t.test('nextCheckpoint: no checkpoint while the writer is in a burst, up to a WAL cap', () => {
    // A checkpoint ends in an fsync, and on ext4 that is a journal commit the
    // main thread's WAL appends wait behind: 1000 Confluence items on the Pi's
    // SD card took 23.6 s with a checkpoint every second, 8.7 s without.
    const burst = { ...quiet, quietMs: 1000, dirty: true, sinceCheckpointMs: 5000, idleMs: 30 };
    assert.equal(nextCheckpoint({ ...burst, walBytes: 100 << 20 }), 'none', 'deferred while commits keep coming');
    assert.equal(nextCheckpoint({ ...burst, walBytes: 100 << 20, walUsedBytes: 100 << 20 }), 'none', 'a catch-up waits too');
    assert.equal(nextCheckpoint({ ...burst, idleMs: 1000, walBytes: 100 << 20 }), 'passive', 'the writer paused: copy now');
    assert.equal(nextCheckpoint({ ...burst, walBytes: 256 << 20 }), 'passive', 'past the cap the burst no longer matters');
    assert.equal(nextCheckpoint({ ...burst, walBytes: 256 << 20, walUsedBytes: 256 << 20 }), 'catch-up');
    assert.equal(nextCheckpoint({ ...burst, idleMs: 1000, sinceCheckpointMs: 10 }), 'none', 'still once per interval');
  });

  await t.test('holdGroup: a catch-up holds the commit back, but never longer than maxHoldMs', () => {
    assert.equal(holdGroup(false, 0, 1000), false);
    assert.equal(holdGroup(true, 999, 1000), true);
    assert.equal(holdGroup(true, 1000, 1000), false, 'a hung checkpoint worker must not stop uploads');
  });

  await t.test('GroupCommit: a held group commits once the hold ends, on the timer, not on the event loop', async () => {
    const log: string[] = [];
    let holding = true;
    const group = new GroupCommit(isolating(log), { maxItems: 1, maxDelayMs: 5, maxHoldMs: 60_000 }, () => holding);
    const pending = group.enqueue(() => 'held');
    assert.deepEqual(log, [], 'a full group waits too while held');
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(log, []);
    holding = false;
    assert.equal(await pending, 'held');
    assert.deepEqual(log, ['group of 1']);
  });

  await t.test('nextCheckpoint: truncate only an idle, fully copied, large WAL', () => {
    const idle = { ...quiet, idleMs: 20_000, lastComplete: true, walBytes: 100 << 20 };
    assert.equal(nextCheckpoint(idle), 'truncate');
    assert.equal(nextCheckpoint({ ...idle, idleMs: 5000 }), 'none', 'the writer may still be busy');
    assert.equal(nextCheckpoint({ ...idle, lastComplete: false }), 'none', 'frames left: truncate would hold the write lock while copying');
    assert.equal(nextCheckpoint({ ...idle, walBytes: 1 << 20 }), 'none', 'a small WAL is not worth a write lock');
    assert.equal(nextCheckpoint({ ...idle, dirty: true, sinceCheckpointMs: 5000 }), 'passive', 'new writes come first');
  });

  await t.test('checkpointMode: a silent worker or a runaway WAL moves checkpointing back inline', () => {
    const ok = { heartbeatAgeMs: 300, staleMs: 60_000, walBytes: 40 << 20, hardLimitBytes: 512 << 20 };
    assert.equal(checkpointMode(ok), 'worker');
    assert.equal(checkpointMode({ ...ok, heartbeatAgeMs: 61_000 }), 'inline');
    assert.equal(checkpointMode({ ...ok, walBytes: 600 << 20 }), 'inline');
  });

  /* ================= vector_changes ================= */

  await t.test('vectorChangesFloor: prunes in steps, keeping the most recent revisions', () => {
    assert.equal(vectorChangesFloor(100, 0, 4096, 1024), null);
    assert.equal(vectorChangesFloor(4096 + 1023, 0, 4096, 1024), null);
    assert.equal(vectorChangesFloor(4096 + 1024, 0, 4096, 1024), 1024);
    assert.equal(vectorChangesFloor(4096 + 1500, 1024, 4096, 1024), null, 'not again before the next step');
  });

  await t.test('cacheDecision: a cache older than the pruned floor resets instead of invalidating', () => {
    const cache = { model: 'bge-m3', revision: 5, dataVersion: 12 };
    assert.equal(cacheDecision(cache, 'bge-m3', 9, 13, 0, 5), 'invalidate', 'every marker above 5 is still there');
    assert.equal(cacheDecision(cache, 'bge-m3', 9, 13, 0, 6), 'reset', 'the marker of revision 6 may be gone');
  });
});
