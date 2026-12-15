/**
 * Unit tests for `public/route-state.js` and `public/view-state.js`.
 *
 * The frontend has no build and therefore no typecheck; a renamed field in
 * `state` goes unnoticed. These two modules were split off from `app.js`
 * precisely because `app.js` touches the DOM the moment it is imported and is
 * therefore untouchable for a test. What lives here is everything that needs no
 * DOM.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseMode, parseQuestion, parseSources, questionUrl, sameSources, shouldReask, sourceChangeAction,
} from '../public/route-state.js';
import {
  allSelected, checkedState, citeNumber, errorText, finishState, knownSources, nextSources,
  MIN_RENDER_INTERVAL_MS, parseI18nAttrs, pickLanguage, readJson, reconnectOutcome, renderDelay, safeSourceHref,
  shouldPollStatus, sourcePickLabel, stripCodeFence,
} from '../public/view-state.js';
import { renderMarkdown } from '../public/markdown.js';
import { numberCitations } from '../public/citations.js';
import { DEFAULT_LANGUAGE, browserLanguage, isLanguage } from '../public/i18n.js';

test('Unit — frontend', async (t) => {

  await t.test('citations start at one in first-use order and reuse one number per page', () => {
    const citations = [
      { n: 1, pageId: 10, url: 'https://docs.test/unused', title: 'Unused' },
      { n: 3, pageId: 20, url: 'https://docs.test/plugins#use', title: 'Plugins' },
      { n: 4, pageId: 20, url: 'https://docs.test/plugins#build', title: 'Plugins' },
      { n: 7, pageId: 30, url: 'https://docs.test/upload', title: 'Upload' },
    ];
    const result = numberCitations(citations, [4, 3, 7, 4]);
    assert.deepEqual([...result.numbers], [[4, 1], [3, 1], [7, 2]]);
    assert.deepEqual(result.citations.map(({ n, pageId }) => [n, pageId]), [[1, 20], [2, 30]]);
    assert.equal(citations[2]!.n, 4, 'retrieval numbers stay unchanged for subsequent streaming renders');
    assert.deepEqual(numberCitations(citations, [99, null]).citations, []);
  });

  await t.test('citations keep distinct page identities even when their URLs match', () => {
    const citations = [
      { n: 1, pageId: 10, pageUrl: 'https://docs.test/same' },
      { n: 2, pageId: 20, pageUrl: 'https://docs.test/same' },
    ];
    assert.deepEqual(numberCitations(citations, [2, 1]).citations.map(({ pageId }) => pageId), [20, 10]);
    const legacy = [
      { n: 1, sourceId: 'docs', pageUrl: 'https://docs.test/same', url: 'https://docs.test/same#first' },
      { n: 2, sourceId: 'docs', pageUrl: 'https://docs.test/same', url: 'https://docs.test/same#second' },
      { n: 3, sourceId: 'other', pageUrl: 'https://docs.test/same' },
    ];
    assert.deepEqual([...numberCitations(legacy, [2, 1, 3]).numbers], [[2, 1], [1, 1], [3, 2]]);
  });

  /* ================= route-state.js ================= */

  await t.test('parseQuestion: trimmed, and absent is the same as empty', () => {
    assert.equal(parseQuestion('?q=%20plugins%20'), 'plugins');
    assert.equal(parseQuestion('?lang=nl'), '');
    assert.equal(parseQuestion(''), '');
    assert.equal(parseQuestion('?q='), '');
  });

  await t.test('parseMode: both spellings, just like parseMode in src/answer.ts', () => {
    // If the client knew only `?refs=true`, the comparison in `route()` stayed
    // permanently false on a `?mode=refs` link — and every back click put the
    // whole question to the model again.
    assert.equal(parseMode('?refs=true'), 'refs');
    assert.equal(parseMode('?mode=refs'), 'refs');
    assert.equal(parseMode('?q=x'), 'page');
    assert.equal(parseMode('?refs=false'), 'page');
    assert.equal(parseMode('?self=true'), 'page');
  });

  await t.test('parseSources: missing is everything, and that is null', () => {
    assert.equal(parseSources('?q=x'), null);
    assert.equal(parseSources('?sources='), null);
    assert.equal(parseSources('?sources=%20%20'), null);
    assert.equal(parseSources('?sources=,,'), null);
    assert.deepEqual(parseSources('?sources=a,b'), new Set(['a', 'b']));
    assert.deepEqual(parseSources('?sources=%20a%20,b'), new Set(['a', 'b']));
  });

  await t.test('sameSources: null is everything and not the same as an empty set', () => {
    assert.equal(sameSources(null, null), true);
    assert.equal(sameSources(null, new Set()), false);
    assert.equal(sameSources(new Set(['a']), new Set(['a'])), true);
    assert.equal(sameSources(new Set(['a']), new Set(['b'])), false);
    assert.equal(sameSources(new Set(['a']), new Set(['a', 'b'])), false);
  });

  await t.test('questionUrl: the language is always there, the source filter only when it filters', () => {
    // `?lang=` belongs in the URL of a question always: the answer *is* written
    // in that language, so a shared link without it delivers something other
    // than what it promises. `sources` exactly not, otherwise the link freezes
    // today's source list.
    const bare = new URL(questionUrl('/', 'plugins', 'page', 'nl', null), 'http://t');
    assert.equal(bare.searchParams.get('lang'), 'nl');
    assert.equal(bare.searchParams.get('q'), 'plugins');
    assert.equal(bare.searchParams.get('sources'), null);
    assert.equal(bare.searchParams.get('refs'), null);
    const full = new URL(questionUrl('/', 'plugins', 'refs', 'fr', new Set(['a', 'b'])), 'http://t');
    assert.equal(full.searchParams.get('refs'), 'true');
    assert.equal(full.searchParams.get('sources'), 'a,b');
    assert.equal(full.searchParams.get('lang'), 'fr');
  });

  await t.test('questionUrl: an empty set does not filter and therefore does not belong in it', () => {
    const url = new URL(questionUrl('/', 'x', 'page', 'nl', new Set()), 'http://t');
    assert.equal(url.searchParams.get('sources'), null);
  });

  await t.test('questionUrl: the same builder serves the site and /api/ask', () => {
    // There used to be two builders for four parameters; `route()` compared
    // against the one while the stream was driven by the other.
    const site = new URL(questionUrl('/', 'plugins', 'refs', 'de', new Set(['a'])), 'http://t');
    const api = new URL(questionUrl('/api/ask', 'plugins', 'refs', 'de', new Set(['a'])), 'http://t');
    assert.equal(api.pathname, '/api/ask');
    for (const key of ['q', 'lang', 'refs', 'sources']) {
      assert.equal(api.searchParams.get(key), site.searchParams.get(key), key);
    }
  });

  const onScreen = {
    question: 'plugins', mode: 'page', answerSources: null,
    answerLanguage: 'nl', language: 'nl', view: 'results',
  };
  const same = { question: 'plugins', mode: 'page', sources: null };

  await t.test('shouldReask: the same question on screen is not asked again', () => {
    // An `#anchor` click fires popstate; without this guard the whole question
    // went to the model again for a click that went nowhere.
    assert.equal(shouldReask(onScreen, same), false);
  });

  await t.test('shouldReask: a different question, mode or source filter means again', () => {
    assert.equal(shouldReask(onScreen, { ...same, question: 'something else' }), true);
    assert.equal(shouldReask(onScreen, { ...same, mode: 'refs' }), true);
    assert.equal(shouldReask(onScreen, { ...same, sources: new Set(['a']) }), true);
  });

  await t.test('sourceChangeAction: a running answer stops and is not restarted', () => {
    // Every tick used to start a new answer while the model was still busy
    // with the last one; now the visitor searches again when the selection is done.
    const results = { question: 'plugins', view: 'results', cancelled: false };
    assert.equal(sourceChangeAction({ ...results, busy: true }), 'stop');
    assert.equal(sourceChangeAction({ ...results, busy: true, cancelled: true }), 'stop');
    assert.equal(sourceChangeAction({ ...results, busy: false, cancelled: true }), 'url',
      'the next tick after a stop must not start the answer anyway');
    assert.equal(sourceChangeAction({ ...results, busy: false }), 'reask');
    assert.equal(sourceChangeAction({ busy: false, cancelled: false, question: '', view: 'home' }), 'url');
  });

  await t.test('shouldReask: a language switch does ask the question again', () => {
    // Without this a language switch did change the buttons and not the answer,
    // and that looks like a half-broken translation.
    assert.equal(shouldReask({ ...onScreen, language: 'fr' }, same), true);
    // `answerLanguage` is separate from `language`, because the latter has
    // already been updated.
    assert.equal(shouldReask({ ...onScreen, answerLanguage: 'fr', language: 'fr' }, same), false);
  });

  await t.test('shouldReask: without a question or without an answer on screen, always again', () => {
    assert.equal(shouldReask(onScreen, { ...same, question: '' }), true);
    assert.equal(shouldReask({ ...onScreen, view: 'home' }, same), true);
  });

  /* ================= view-state.js ================= */

  await t.test('allSelected: null, empty and complete are all three the same thing', () => {
    assert.equal(allSelected(null, 3), true);
    assert.equal(allSelected(new Set(), 3), true);
    assert.equal(allSelected(new Set(['a', 'b', 'c']), 3), true);
    assert.equal(allSelected(new Set(['a']), 3), false);
  });

  const allIds = ['a', 'b', 'c'];

  await t.test('knownSources: a shared link with an unknown id is held to what exists, like the server does', () => {
    // `?sources=gone,b` searched only `b` on the server while the picker said
    // "2 sources selected"; `?sources=gone` alone showed the bare key as the label
    // while the server searched everything.
    assert.deepEqual(knownSources(new Set(['gone', 'b']), allIds), new Set(['b']));
    assert.equal(knownSources(new Set(['gone']), allIds), null);
    assert.equal(knownSources(new Set(['gone', 'a', 'b', 'c']), allIds), null);
    assert.equal(knownSources(null, allIds), null);
  });

  await t.test('knownSources: before the config has loaded there is nothing to hold it against', () => {
    assert.deepEqual(knownSources(new Set(['gone', 'b']), undefined), new Set(['gone', 'b']));
  });

  await t.test('nextSources: checking adds, unchecking removes', () => {
    assert.deepEqual(nextSources(allIds, new Set(['a']), 'b', true), new Set(['a', 'b']));
    assert.deepEqual(nextSources(allIds, new Set(['a', 'b']), 'b', false), new Set(['a']));
  });

  await t.test('nextSources: from "everything", unchecking starts at the full list', () => {
    // Otherwise turning off one checkbox would give a selection of exactly that one.
    assert.deepEqual(nextSources(allIds, null, 'b', false), new Set(['a', 'c']));
  });

  await t.test('nextSources: unchecking the last one falls back to everything', () => {
    // Zero sources is not a usable state: there is nothing left to search then.
    assert.equal(nextSources(allIds, new Set(['a']), 'a', false), null);
    assert.equal(nextSources(allIds, new Set(['a', 'b']), 'c', true), null);
    assert.equal(nextSources(allIds, null, '*', false), null);
    assert.equal(nextSources(allIds, new Set(['a']), '*', true), null);
  });

  await t.test('checkedState: "everything" and every row are on when there is no filter', () => {
    const out = checkedState(null, allIds);
    assert.equal(out.get('*'), true);
    for (const id of allIds) assert.equal(out.get(id), true, id);
  });

  await t.test('checkedState: with a filter only the chosen one is on', () => {
    const out = checkedState(new Set(['b']), allIds);
    assert.equal(out.get('*'), false);
    assert.equal(out.get('a'), false);
    assert.equal(out.get('b'), true);
    assert.equal(out.get('c'), false);
  });

  const translate = (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${JSON.stringify(values)}` : key;

  await t.test('sourcePickLabel: everything, exactly one, or a count', () => {
    const sources = [{ id: 'a', title: 'Handbook' }, { id: 'b', title: 'Jira' }, { id: 'c', title: 'Wiki' }];
    assert.equal(sourcePickLabel(null, sources, translate), 'sources.all');
    assert.equal(sourcePickLabel(new Set(['a', 'b', 'c']), sources, translate), 'sources.all');
    // With exactly one you want to see which one; with more, a list would make
    // the bar expand.
    assert.equal(sourcePickLabel(new Set(['b']), sources, translate), 'Jira');
    assert.equal(sourcePickLabel(new Set(['a', 'b']), sources, translate), 'sources.count:{"n":2}');
  });

  await t.test('sourcePickLabel: a source that no longer exists shows its bare id', () => {
    assert.equal(sourcePickLabel(new Set(['gone']), [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }], translate), 'gone');
  });

  const languages = { isLanguage, browserLanguage, fallback: DEFAULT_LANGUAGE };

  await t.test('pickLanguage: the URL wins over everything', () => {
    // So that a shared link gives the same answer.
    assert.equal(pickLanguage({ fromUrl: 'fr', stored: 'de', browserLanguages: ['es'] }, languages), 'fr');
  });

  await t.test('pickLanguage: then what the visitor chose earlier, then their browser', () => {
    assert.equal(pickLanguage({ fromUrl: null, stored: 'de', browserLanguages: ['es'] }, languages), 'de');
    assert.equal(pickLanguage({ fromUrl: null, stored: null, browserLanguages: ['es-ES'] }, languages), 'es');
  });

  await t.test('pickLanguage: unknown codes are skipped, not used', () => {
    assert.equal(pickLanguage({ fromUrl: 'kl', stored: 'de', browserLanguages: [] }, languages), 'de');
    assert.equal(pickLanguage({ fromUrl: null, stored: 'kl', browserLanguages: ['fr'] }, languages), 'fr');
    assert.equal(pickLanguage({ fromUrl: null, stored: null, browserLanguages: ['kl'] }, languages), DEFAULT_LANGUAGE);
    assert.equal(pickLanguage({ fromUrl: null, stored: null, browserLanguages: [] }, languages), DEFAULT_LANGUAGE);
  });

  await t.test('finishState: an interrupted stream says so, whatever the mode', () => {
    for (const mode of ['refs', 'page']) {
      const out = finishState({ complete: false, hasText: true, citationCount: 3, mode });
      assert.equal(out.statusKey, 'stream.interrupted');
    }
  });

  await t.test('finishState: an answer stopped by a source change asks to search again', () => {
    for (const mode of ['refs', 'page']) {
      const out = finishState({ complete: false, cancelled: true, hasText: true, citationCount: 2, mode });
      assert.equal(out.statusKey, 'stream.cancelled');
    }
  });

  await t.test('finishState: the key follows the mode and whether any text came out', () => {
    assert.equal(finishState({ complete: true, hasText: true, citationCount: 2, mode: 'refs' }).statusKey, 'answer.done');
    assert.equal(finishState({ complete: true, hasText: false, citationCount: 0, mode: 'refs' }).statusKey, 'answer.none');
    assert.equal(finishState({ complete: true, hasText: true, citationCount: 2, mode: 'page' }).statusKey, 'page.done');
    assert.equal(finishState({ complete: true, hasText: false, citationCount: 0, mode: 'page' }).statusKey, 'page.none');
  });

  await t.test('finishState: no copy button without text, no footer without sources', () => {
    const empty = finishState({ complete: true, hasText: false, citationCount: 3, mode: 'page' });
    assert.equal(empty.showActions, false);
    assert.equal(empty.showFoot, false);
    const withoutSources = finishState({ complete: true, hasText: true, citationCount: 0, mode: 'page' });
    assert.equal(withoutSources.showActions, true);
    assert.equal(withoutSources.showFoot, false);
    const full = finishState({ complete: true, hasText: true, citationCount: 3, mode: 'page' });
    assert.equal(full.showFoot, true);
  });

  const i18n = { knows: (code: string) => code === 'error.toolong', translate };

  await t.test('errorText: a known code is translated, with its values', () => {
    assert.equal(errorText({ code: 'error.toolong', message: 'Your question is 1500 characters.', values: { n: 1500 } }, i18n),
      'error.toolong:{"n":1500}');
  });

  await t.test('errorText: an unknown code leaves the English text standing, never the bare key', () => {
    // A new error code from a newer server should give a readable sentence,
    // not "error.toolong".
    const out = errorText({ code: 'error.somethingnew', message: 'Something specific went wrong.' }, i18n);
    assert.equal(out, 'Something specific went wrong.');
  });

  await t.test('errorText: a bare string is the message itself', () => {
    // The UI makes a few of them itself; those are already translated.
    assert.equal(errorText('The connection dropped.', i18n), 'The connection dropped.');
    assert.equal(errorText({ message: 'Without a code.' }, i18n), 'Without a code.');
    assert.equal(errorText({}, i18n), '');
  });

  await t.test('safeSourceHref: only what a browser executes or embeds goes out', () => {
    for (const url of ['javascript:alert(1)', 'JavaScript:alert(1)', 'data:text/html,<p>', 'vbscript:x', 'blob:https://x/y']) {
      assert.equal(safeSourceHref(url), '#', url);
    }
  });

  await t.test('safeSourceHref: a scheme of its own is a perfectly good link', () => {
    // A second brain addresses its notes with obsidian://.
    for (const url of ['https://wiki.test/a', 'http://x/y', 'obsidian://open?vault=work', 'file:///a.md']) {
      assert.equal(safeSourceHref(url), url, url);
    }
    // A missing url is no link at all: null, so the caller sets no href.
    assert.equal(safeSourceHref('sitemind:help/keycloak#port'), '/help/keycloak#port');
    assert.equal(safeSourceHref(undefined), null);
  });

  await t.test('stripCodeFence: removes the fence that models put around it anyway', () => {
    assert.equal(stripCodeFence('```html\n<p>hi</p>\n```'), '<p>hi</p>\n');
    assert.equal(stripCodeFence('```\n<p>hi</p>\n```'), '<p>hi</p>\n');
    assert.equal(stripCodeFence('  ```HTML\n<p>hi</p>```'), '<p>hi</p>');
    // Without a fence everything stays, including a fence in the middle of the text.
    assert.equal(stripCodeFence('<p>hi</p>'), '<p>hi</p>');
    assert.equal(stripCodeFence('<p>a ``` in the text</p>'), '<p>a ``` in the text</p>');
  });

  await t.test('parseI18nAttrs: pairs of attribute and key', () => {
    assert.deepEqual(parseI18nAttrs('placeholder:search.placeholder,aria-label:search.label'),
      [['placeholder', 'search.placeholder'], ['aria-label', 'search.label']]);
    assert.deepEqual(parseI18nAttrs(' placeholder : search.placeholder '), [['placeholder', 'search.placeholder']]);
  });

  await t.test('parseI18nAttrs: a key with a colon in it survives', () => {
    // With `split(':')` it silently fell away, and an untranslated placeholder
    // is exactly what does not stand out.
    assert.deepEqual(parseI18nAttrs('aria-label:index.a:b'), [['aria-label', 'index.a:b']]);
  });

  await t.test('parseI18nAttrs: incomplete pairs are skipped', () => {
    assert.deepEqual(parseI18nAttrs(''), []);
    assert.deepEqual(parseI18nAttrs(undefined), []);
    assert.deepEqual(parseI18nAttrs('placeholder'), []);
    assert.deepEqual(parseI18nAttrs('placeholder:'), []);
    assert.deepEqual(parseI18nAttrs(':key'), []);
  });

  await t.test('citeNumber: knows both renderers', () => {
    // markdown.js sets `data-cite`; what comes out of sanitize.js carries only href.
    assert.equal(citeNumber({ dataCite: '3', href: null }), '3');
    assert.equal(citeNumber({ dataCite: undefined, href: '#source-12' }), '12');
    assert.equal(citeNumber({ dataCite: undefined, href: '#somewhere-else' }), null);
    assert.equal(citeNumber({ dataCite: undefined, href: null }), null);
    assert.equal(citeNumber({ dataCite: undefined, href: undefined }), null);
  });

  await t.test('renderDelay: at least 100 ms, and four times the last render beyond that', () => {
    // A fixed 100 ms spent most of every second rendering once a long page
    // answer cost more than that to render on a slow device.
    assert.equal(MIN_RENDER_INTERVAL_MS, 100);
    assert.equal(renderDelay(0), 100);
    assert.equal(renderDelay(10), 100);
    assert.equal(renderDelay(25), 100);
    assert.equal(renderDelay(40), 160);
    assert.equal(renderDelay(133), 532);
    assert.equal(renderDelay(NaN), 100);
    assert.equal(renderDelay(-5), 100);
    assert.equal(renderDelay(undefined), 100);
  });

  await t.test('shouldPollStatus: never from a hidden tab and never twice at once', () => {
    assert.equal(shouldPollStatus({ hidden: false, inFlight: false }), true);
    assert.equal(shouldPollStatus({ hidden: true, inFlight: false }), false);
    assert.equal(shouldPollStatus({ hidden: false, inFlight: true }), false);
    assert.equal(shouldPollStatus({ hidden: true, inFlight: true }), false);
  });

  await t.test('reconnectOutcome: a 401 refreshes the status instead of drawing the error body', () => {
    // The route takes the access token and a browser never has it: every click
    // drew `{ error: 'Invalid token.' }` as if it were the model status.
    assert.equal(reconnectOutcome(401), 'status');
    assert.equal(reconnectOutcome(403), 'status');
    assert.equal(reconnectOutcome(200), 'render');
    assert.equal(reconnectOutcome(500), 'error');
    assert.equal(reconnectOutcome(503), 'error');
  });

  await t.test('readJson: an error status is a failure, not data', async () => {
    // A 500 from /api/stats left the sheet blank with an unhandled rejection,
    // and one from /api/config made `state.config` the error object.
    const response = (status: number, body: unknown) => ({
      ok: status >= 200 && status < 300, status, json: async () => body,
    });
    assert.deepEqual(await readJson(response(200, { a: 1 })), { a: 1 });
    await assert.rejects(readJson(response(500, { error: 'boom' })), /HTTP 500/);
    await assert.rejects(readJson(response(404, { error: 'gone' })), /HTTP 404/);
  });

  /* ================= markdown.js ================= */

  await t.test('renderMarkdown streaming: an unclosed fence is code to the end, not markdown', () => {
    // Rendered literally, the contents of a code block still being typed became
    // markdown for a moment — `# comment` a heading, `[2]` a citation chip —
    // and jumped into a <pre> as soon as the fence closed.
    const text = 'Run this:\n\n```sh\n# install first\nnpm ci [2]\n';
    const html = renderMarkdown(text, 3, { streaming: true });
    assert.equal(html, '<p>Run this:</p>\n<pre><code># install first\nnpm ci [2]</code></pre>');
  });

  await t.test('renderMarkdown streaming: a closed fence and the text after it are unchanged', () => {
    const text = '```\nnpm test\n```\n\n## Next [1]\n\nMore **text**.';
    assert.equal(renderMarkdown(text, 2, { streaming: true }), renderMarkdown(text, 2));
  });

  await t.test('renderMarkdown final: an unclosed fence stays literal text, as in the upload path', () => {
    // The final render and the upload path keep the rule that a stray fence
    // does not swallow the sections below it.
    const text = '```\n# Heading\n\ntext';
    const html = renderMarkdown(text, 0);
    assert(!html.includes('<pre>'), html);
    assert(html.includes('<h2>Heading</h2>'), html);
  });

  await t.test('renderMarkdown streaming: an unclosed fence inside a quote runs to the end of the quote', () => {
    const html = renderMarkdown('> ```\n> # not a heading', 0, { streaming: true });
    assert.equal(html, '<blockquote><pre><code># not a heading</code></pre></blockquote>');
  });

  // Each of these was quadratic or worse, and the upload path runs this renderer
  // on content from outside. Measured before the fix on a Raspberry Pi 5 at the
  // sizes below: 1.2 s, 2 s, 1.9 s and 1.6 s. The bounds are loose on purpose —
  // linear code does these in a few milliseconds even on a busy machine.
  const renderWithin = (label: string, input: string, check: (html: string) => void) =>
    t.test(`renderMarkdown is not quadratic: ${label}`, () => {
      const started = performance.now();
      const html = renderMarkdown(input, 3);
      const ms = performance.now() - started;
      check(html);
      assert(ms < 300, `took ${ms.toFixed(0)} ms`);
    });

  await renderWithin('16,000 unclosed ** openers', '**a '.repeat(16_000), (html) => {
    assert(!html.includes('<strong>'));
  });
  await renderWithin('32,000 [ without a link', '['.repeat(32_000) + ']', (html) => {
    assert(!html.includes('<a '));
  });
  await renderWithin('a table separator of 20,000 dashes and a stray letter', `a|b\n|${'-'.repeat(20_000)}x`, (html) => {
    assert(!html.includes('<table>'));
  });
  await renderWithin('8,000 unclosed fences', '```x\n'.repeat(8_000), (html) => {
    assert(!html.includes('<pre>'));
  });

  await t.test('renderMarkdown: bold and links keep their exact old behaviour', () => {
    // The regexes were replaced by scanners; these are the edges the regexes
    // defined, checked against their output before the change.
    assert.equal(renderMarkdown('**a ** b**', 0), '<p><strong>a ** b</strong></p>');
    assert.equal(renderMarkdown('***x***', 0), '<p><strong>*x</strong>*</p>');
    assert.equal(renderMarkdown('** a** b**', 0), '<p>** a** b**</p>');
    assert.equal(renderMarkdown('[x [y](http://a)', 0),
      '<p><a href="http://a" target="_blank" rel="noopener">x [y</a></p>');
    assert.equal(renderMarkdown('![i](https://x "t") and [l](http://y)', 0),
      '<p><em>i</em> and <a href="http://y" target="_blank" rel="noopener">l</a></p>');
    assert.equal(renderMarkdown('[a] (http://x) [b](ftp://y)', 0), '<p>[a] (http://x) [b](ftp://y)</p>');
  });
});

/* Review of 2026-11-27: cancelled answers, the source picker, copying, the list. */
test('Unit — frontend: answer lifecycle and citations', async (t) => {
  const { finishState: finish, sourceChangeSettler, safeSourceHref: safeHref } = await import('../public/view-state.js');
  const { sourceChangeAction: action } = await import('../public/route-state.js');
  const { listedCitations, renumberCitations } = await import('../public/citations.js');

  await t.test('finishState: a cancelled answer is not presented as finished', () => {
    for (const mode of ['page', 'refs']) {
      const got = finish({ complete: false, cancelled: true, hasText: true, citationCount: 2, mode });
      assert.equal(got.statusKey, 'stream.cancelled');
      assert.equal(got.showActions, false, 'no copy button on a cut-off answer');
      assert.equal(got.showFoot, false, 'no source footer either');
      assert.equal(got.showSources, false);
      assert.equal(got.showCancelled, true, 'but a visible notice');
    }
    const done = finish({ complete: true, hasText: true, citationCount: 2, mode: 'page' });
    assert.equal(done.showCancelled, false);
    assert.equal(done.showActions, true);
  });

  await t.test('source picker: finished, then two quick changes ask again once and cancel nothing', () => {
    const timers = new Map<number, () => void>();
    let next = 0;
    const answer = { busy: false, cancelled: false, question: 'plugins', view: 'results' };
    const actions: string[] = [];
    const settle = sourceChangeSettler({
      apply: () => {
        const what = action(answer);
        actions.push(what);
        if (what === 'reask') answer.busy = true;
        if (what === 'stop') answer.cancelled = true;
      },
      setTimer: ((fn: () => void) => (timers.set(++next, fn), next)) as unknown as typeof setTimeout,
      clearTimer: ((id: number) => void timers.delete(id)) as unknown as typeof clearTimeout,
    });
    settle.change();
    settle.change();
    assert.equal(timers.size, 1, 'the second tick replaces the first timer');
    assert.deepEqual(actions, [], 'nothing happens while ticks keep coming');
    for (const [id, fn] of [...timers]) (timers.delete(id), fn());
    assert.deepEqual(actions, ['reask']);
    assert.equal(answer.cancelled, false);
    assert.equal(settle.pending, false);
    settle.flush();
    assert.deepEqual(actions, ['reask'], 'a flush with nothing pending does nothing');

    // Closing the menu acts at once, without waiting for the timer.
    answer.busy = false;
    settle.change();
    settle.flush();
    assert.deepEqual(actions, ['reask', 'reask']);
    assert.equal(timers.size, 0);

    // A new question cancels what was pending.
    settle.change();
    settle.cancel();
    assert.equal(settle.pending, false);
    assert.equal(timers.size, 0);
  });

  await t.test('copy: passage numbers become the numbers on screen, code stays as written', () => {
    const numbers = new Map([[4, 1], [3, 1], [7, 2]]);
    const raw = '## Plugins\n\nFirst [4]. Again [3][7]. Unknown [9].\n\nCode `[4]`.\n\n```\n[3]\n```\nAfter [7].';
    assert.equal(renumberCitations(raw, numbers),
      '## Plugins\n\nFirst [1]. Again [1][2]. Unknown [9].\n\nCode `[4]`.\n\n```\n[3]\n```\nAfter [2].');
    assert.equal(renumberCitations('open ```\n[4]', numbers), 'open ```\n[4]', 'an unclosed fence runs to the end');
    assert.equal(renumberCitations('a ` stray [4]\nnext [3]', numbers), 'a ` stray [1]\nnext [1]',
      'a lone backtick is text');
    assert.equal(renumberCitations('[4]', new Map()), '[4]');
  });

  await t.test('listedCitations: an answer without a single [n] still lists its pages', () => {
    const citations = [
      { n: 1, pageId: 10, url: 'https://docs.test/a#x' },
      { n: 2, pageId: 20, url: 'https://docs.test/b' },
      { n: 3, pageId: 10, url: 'https://docs.test/a#y' },
    ];
    const cited = [{ n: 1, pageId: 20, url: 'https://docs.test/b' }];
    assert.equal(listedCitations(citations, cited, true), cited, 'referenced pages win');
    assert.deepEqual(listedCitations(citations, [], true).map((c: { n: number; pageId: number }) => [c.n, c.pageId]), [[1, 10], [2, 20]]);
    assert.deepEqual(listedCitations(citations, [], false), [], 'no text, no list');
  });

  await t.test('safeSourceHref: a missing url gives no href at all', () => {
    assert.equal(safeHref(undefined), null);
    assert.equal(safeHref(''), null);
  });

  await t.test('latestRequest: cancel and a newer start abort and invalidate earlier requests', async () => {
    const { latestRequest } = await import('../public/view-state.js');
    const gate = latestRequest();
    const first = gate.start();
    assert.equal(first.current(), true);
    assert.equal(first.signal.aborted, false);
    gate.cancel();
    assert.equal(first.current(), false);
    assert.equal(first.signal.aborted, true);
    const second = gate.start();
    const third = gate.start();
    assert.equal(second.current(), false);
    assert.equal(second.signal.aborted, true);
    assert.equal(third.current(), true);
    assert.equal(third.signal.aborted, false);
  });
});
