/**
 * Regression tests. Run with `npm test`.
 *
 * Every test below covers a bug that really has been in this codebase.
 * Deliberately no framework: there are few of them, they have to stay readable,
 * and the crawler was only meaningful to test against a real HTTP server.
 *
 * The store and indexer tests need Ollama (embeddings). If it is not running,
 * they skip themselves instead of failing.
 */
import http from 'node:http';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describeFetchError } from '../src/neterror.js';
import { loadConfig, type AppConfig } from '../src/config.js';
import { extractPage } from '../src/extract.js';
import { chunkPage } from '../src/chunk.js';
import { renderMarkdown } from '../public/markdown.js';
import { groupByPage } from '../public/citations.js';
import { LANGUAGES, browserLanguage, isLanguage, t } from '../public/i18n.js';
import { Store, toFtsQuery } from '../src/store.js';
import { withDeadline } from '../src/model.js';
import { readItems, itemAsDocument, itemHash, textAsHtml, detectFormat } from '../src/upload.js';
import { testUploadPerformance } from './upload-performance.mjs';
import { testUploadProgress } from './upload-progress.mjs';
import { testContext } from './context.mjs';
import { buildPrompt, emptyAnswer, isAnswerLanguage } from '../src/answer.js';
import { recencyFactor } from '../src/search.js';
import { testReview } from './review.mjs';
import { testEdgeCases } from './edgecases.mjs';
import { testDeepFixes } from './deep-fixes.mjs';
import { testMcp } from './mcp.mjs';
import { testAppWiring } from './app-wiring.mjs';
import { testUnitScript } from './unit-script.mjs';
import { testUnitRequest } from './unit-request.mjs';
import { testUnitCore } from './unit-core.mjs';
import { testUnitFrontend } from './unit-frontend.mjs';
import { testUnitSanitize } from './unit-sanitize.mjs';
import { testUnitCore2 } from './unit-core2.mjs';
import { testOllamaProtocol } from './ollama-protocol.mjs';
import { testAnswerModel } from './answer-model.mjs';
import { testAuditIngest } from './audit-ingest.mjs';
import { testUnitIngest } from './unit-ingest.mjs';
import { testAuditFrontend } from './audit-frontend.mjs';
import { testAuditStore } from './audit-store.mjs';
import { testStorage } from './storage.mjs';
import { testVectorSearch } from './vector-search.mjs';
import { testAuditMcp } from './audit-mcp.mjs';

/** The upload script, as a path: it cannot be imported, because it runs on load. */
const SCRIPT = new URL('../scripts/upload.js', import.meta.url).pathname;

let passed = 0;
let failed = 0;
let skipped = 0;

function check(name: string, ok: boolean, detail = ''): void {
  if (ok) {
    passed += 1;
    console.log(`  ✔ ${name}`);
  } else {
    failed += 1;
    console.log(`  ✖ ${name}${detail ? `\n      ${detail}` : ''}`);
  }
}

function suite(name: string): void {
  console.log(`\n${name}`);
}

async function listen(server: http.Server, port: number): Promise<void> {
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
}

/**
 * The test config stands apart from `sitemind.config.json`. Earlier every test
 * loaded the project config, and then the crawler test fails as soon as someone
 * changes `crawl.timeoutMs` or `chunk.minChars` in their own config — for a
 * reason that has nothing to do with the code.
 */
const TESTCONFIG = join(tmpdir(), `sitemind-testconfig-${process.pid}.json`);
writeFileSync(
  TESTCONFIG,
  JSON.stringify({
    sources: [{ id: 'example', title: 'Example' }],
  }),
);

async function baseConfig(): Promise<AppConfig> {
  return await loadConfig(TESTCONFIG);
}

function testUnits(): void {
  suite('Markdown and network errors');

  // The renderer gets text from a language model about content from a foreign
  // site. The payload may stay as text; it just may not become markup.
  const xss = renderMarkdown('<img src=x onerror=alert(1)> and [a](javascript:alert(1))', 3);
  check('markdown escapes HTML into text', !/<img/i.test(xss) && xss.includes('&lt;img'), xss);
  check('markdown does not make a javascript: link', !/href\s*=\s*["']?javascript:/i.test(xss), xss);

  // Node reports DNS, TLS and connection errors all as "fetch failed" and hides
  // the cause in `cause`. Bare, that message is unusable: it does not say
  // whether you should check the URL, your VPN or a certificate.
  const dnsError = Object.assign(new Error('fetch failed'), {
    cause: Object.assign(new Error('getaddrinfo ENOTFOUND intern.example'), { code: 'ENOTFOUND' }),
  });
  const described = describeFetchError(dnsError);
  check(
    'fetch failed gives up the underlying cause',
    described.includes('ENOTFOUND') && described.includes('intern.example'),
    described,
  );
  check(
    'an aborted request stays plain "timeout"',
    describeFetchError(Object.assign(new Error('aborted'), { name: 'AbortError' })) === 'timeout',
  );

  const cited = renderMarkdown('Fact [2].', 3);
  check('a citation becomes a clickable chip', cited.includes('href="#source-2"'), cited);

  const outOfRange = renderMarkdown('See [9].', 3);
  check('a citation above the source count stays text', !outOfRange.includes('#source-9'), outOfRange);
}

/* ---------------- 5. repairing the keyword index ---------------- */

/**
 * Switch between a Node with and one without FTS5 and chunks get no keyword
 * rows, so search keeps half working without anything reporting it.
 */
function testFtsRepair(): void {
  suite('Keyword index repairs itself');
  const dbPath = join(tmpdir(), `sitemind-fts-${process.pid}.db`);
  for (const suffix of ['', '-wal', '-shm']) rmSync(dbPath + suffix, { force: true });

  try {
    const store = new Store(dbPath);
    if (!store.hasFts) {
      store.close();
      skipped += 1;
      console.log('  – skipped: this Node has no FTS5');
      return;
    }

    const text = 'You request leave through the HR-portal, at least two weeks in advance.';
    store.upsertPage(
      { url: 'https://x.test/a', source: 'x', title: 'Leave', description: '', language: 'nl' },
      [{ url: 'https://x.test/a', anchorUrl: 'https://x.test/a', pageTitle: 'Leave', heading: '', ordinal: 0, text }],
      [],
    );
    check('keyword search finds the chunk', store.keywordSearch('HR-portal', 5).length === 1);
    store.close();

    // Simulate a write by a Node without FTS5: the chunk stays, the fts row goes.
    const raw = new DatabaseSync(dbPath);
    raw.exec('DELETE FROM chunks_fts');
    raw.close();

    const reopened = new Store(dbPath);
    check(
      'after reopening the keyword index has been repaired',
      reopened.keywordSearch('HR-portal', 5).length === 1,
    );
    reopened.close();
  } finally {
    for (const suffix of ['', '-wal', '-shm']) rmSync(dbPath + suffix, { force: true });
  }
}
/* ---------------- 12. citation list per page ---------------- */

/**
 * The list under the answer has to say where it comes from, and that is a page
 * — not a chunk. Searching yields chunks, so four passages from the same manual
 * stood in it as four rows, each with a heading, a quote and a URL. That way it
 * held everything except the answer to that one question.
 */
function testCitationsPerPage(): void {
  suite('Citation list per page');

  const citation = (n: number, pageUrl: string, title: string, heading = '') => ({
    n,
    url: `${pageUrl}#${heading || 'heading'}`,
    pageUrl,
    title,
    heading,
    snippet: 'chunk text',
  });

  const pages = groupByPage([
    citation(1, 'https://x.test/plugins/plugins', 'Plugins — Append'),
    citation(2, 'https://x.test/intro', 'Introduction'),
    citation(3, 'https://x.test/plugins/plugins', 'Plugins — Append', 'usage'),
    citation(4, 'https://x.test/plugins/plugins', 'Plugins — Append', 'options'),
  ]);

  check('four chunks from two pages become two rows', pages.length === 2, JSON.stringify(pages));
  check(
    'the order follows the first citation',
    pages[0]?.url === 'https://x.test/plugins/plugins' && pages[1]?.url === 'https://x.test/intro',
    JSON.stringify(pages.map((p) => p.url)),
  );
  check(
    'all citations to the same page sit on one row',
    pages[0]?.numbers.join(',') === '1,3,4',
    JSON.stringify(pages[0]?.numbers),
  );
  check(
    'the link points at the page itself, without an anchor',
    pages.every((p) => !p.url.includes('#')),
    JSON.stringify(pages.map((p) => p.url)),
  );

  // Without a title the URL is the only handhold; the UI then shows it as text.
  const withoutTitle = groupByPage([citation(1, 'https://x.test/unnamed', '')]);
  check('without a title the URL is what is left as the label', withoutTitle[0]?.title === '', JSON.stringify(withoutTitle));

  // One chunk without a page title may not take away the title of another chunk
  // from the same page.
  const mixed = groupByPage([citation(1, 'https://x.test/p', ''), citation(2, 'https://x.test/p', 'The title')]);
  check(
    'a later title fills in a missing title',
    mixed.length === 1 && mixed[0]?.title === 'The title',
    JSON.stringify(mixed),
  );

  // With several sources in one index, "where does this come from?" cannot be
  // answered with a page title alone: two sources can both have a page
  // "Aan de slag", and then there are two identical rows.
  const withSource = groupByPage([
    { n: 1, url: 'https://a.test/p#k', pageUrl: 'https://a.test/p', title: 'Getting started', source: 'Astro Docs' },
    { n: 2, url: 'https://b.test/p#k', pageUrl: 'https://b.test/p', title: 'Getting started', source: 'Internal wiki' },
    { n: 3, url: 'https://a.test/p#l', pageUrl: 'https://a.test/p', title: 'Getting started', source: 'Astro Docs' },
  ]);
  check(
    'the source stays attached to the row',
    withSource.map((p) => p.source).join('|') === 'Astro Docs|Internal wiki',
    JSON.stringify(withSource),
  );
  check(
    'identical titles stay tellable apart',
    withSource.length === 2 && withSource[0]?.numbers.join(',') === '1,3',
    JSON.stringify(withSource),
  );

  // The empty `source-N` anchors are zero wide, but as a loose child of
  // `.source` they are flex items and the `gap: 8px` does count between them.
  // Every extra citation pushed the site name 8px to the left that way —
  // measured with four numbers: 37px margin on the right instead of 13px, and
  // then the right edge seems to jump around from row to row. So they belong
  // inside the title.
  const appSource = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const placement = appSource.slice(appSource.indexOf('for (const n of page.numbers.slice(1))'));
  check(
    'the anchors hang inside the title, not loose in the row',
    /title\.append\(/.test(placement.slice(0, 300)),
    placement.slice(0, 200),
  );
  check(
    'and not directly on the row',
    !/^[\s\S]{0,300}a\.append\(\s*Object\.assign\(document\.createElement\('span'\), \{ className: 'source-anchor'/.test(placement),
    placement.slice(0, 200),
  );
}

/* ---------------- 13. renderer and env flags ---------------- */

/**
 * Two bugs that an agent analysis brought to light, both with a small surface
 * and a large consequence.
 *
 * The renderer hung on an indented heading. The heading regex started with
 * `^(#{1,6})`, while the paragraph loop excludes headings with `\s*` — so
 * "  ## Kop" was neither a heading nor a paragraph, `i` did not move on, and
 * the loop ran forever. That happens on the main thread during streaming, so
 * the tab freezes in the middle of a heading the model is still typing.
 *
 * Note what these tests do and do not do: `within()` measures afterwards how
 * long the call took and cannot break off a synchronous loop. If the bug comes
 * back, the test run hangs here instead of going red. That is still a clear
 * signal, but whoever wants it watertight has to run every case in a child
 * process with a real timeout.
 */
function testRendererTerminates(): void {
  suite('Renderer does not hang');

  const within = (ms: number, fn: () => void): boolean => {
    const start = Date.now();
    try {
      fn();
    } catch {
      // An exception is not a hang here; an ordinary test would catch that one.
    }
    return Date.now() - start < ms;
  };

  for (const input of ['  ## Heading', '\t# Heading', '  ## ', '# foo\u2028bar']) {
    check(
      `renderMarkdown returns for ${JSON.stringify(input)}`,
      within(1000, () => renderMarkdown(input, 0)),
      'ran longer than a second — probably the infinite loop',
    );
  }

  check(
    'an indented heading really does become a heading',
    renderMarkdown('  ## Heading', 0).includes('<h3>Heading</h3>'),
    renderMarkdown('  ## Heading', 0),
  );
}

/**
 * The crawl settings have moved to the script along with the crawling. Silently
 * ignoring a `crawl` section in the app config is the most dangerous thing of
 * all here: whoever leaves `insecureTls: false` in place thinks the certificate
 * check is taken care of, while nobody reads that value any more.
 */
async function testCrawlSectionMoved(): Promise<void> {
  suite('crawl section has moved');

  const dir = mkdtempSync(join(tmpdir(), 'sitemind-crawl-section-'));
  const cfgPath = join(dir, 'config.json');
  const load = async (extra: Record<string, unknown>) => {
    writeFileSync(cfgPath, JSON.stringify({ sources: [{ id: 'x', title: 'X' }], ...extra }));
    try {
      return await loadConfig(cfgPath);
    } catch (err) {
      return (err as Error).message;
    }
  };

  try {
    const withCrawl = await load({ crawl: { insecureTls: false } });
    check(
      'a crawl section is an error and not silence',
      typeof withCrawl === 'string' && withCrawl.includes('does not fetch any content itself'),
      String(withCrawl),
    );
    check(
      'and the error points at the script that does fetch',
      typeof withCrawl === 'string' && withCrawl.includes('/api/upload/'),
      String(withCrawl),
    );

    const withUrl = await load({ sources: [{ id: 'x', title: 'X', url: 'https://x.test/' }] });
    check(
      'a source with "url" is refused with the next step included',
      typeof withUrl === 'string' && withUrl.includes('uploads'),
      String(withUrl),
    );

    const withoutTitle = await load({ sources: [{ id: 'x' }] });
    check(
      '"title" is required, because there is nothing to fall back on',
      typeof withoutTitle === 'string' && withoutTitle.includes('title'),
      String(withoutTitle),
    );

    const good = await load({});
    check(
      'a source with only id and title loads',
      typeof good !== 'string' && good.sources.length === 1 && good.sources[0]!.id === 'x',
      String(good),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * The variables were called `AI_SITE_*` before the rename to SiteMind. Whoever
 * still has one of them in their shell sets something that no longer arrives
 * anywhere — and sees nothing. Hence an error that names the new name: silently
 * ignoring and silently adopting are both wrong.
 *
 * We no longer test the TLS flag here: since the sources conversion it is read
 * by the crawl script and no longer by `loadConfig`.
 */
async function testOldEnvNames(): Promise<void> {
  suite('Old AI_SITE_ variables');
  const original = process.env.AI_SITE_CHAT_HOST;
  try {
    process.env.AI_SITE_CHAT_HOST = 'http://old.test:11434';
    let message = '';
    try {
      await loadConfig(TESTCONFIG);
    } catch (err) {
      message = (err as Error).message;
    }
    check('the old name does not evaporate in silence', message !== '', message || 'no error');
    check(
      'and the error names the new name',
      message.includes('SITEMIND_CHAT_HOST'),
      message,
    );
  } finally {
    if (original === undefined) delete process.env.AI_SITE_CHAT_HOST;
    else process.env.AI_SITE_CHAT_HOST = original;
  }
}

/**
 * `keepAlive: "-1"` was written that way in OLLAMA.md, but Ollama parses that
 * value with Go's time.ParseDuration and then answers every request with HTTP
 * 400. That error came out as "Start the server with `ollama serve`" — the
 * wrong next step, while Ollama was simply running.
 */
async function testKeepAlive(): Promise<void> {
  suite('chat.keepAlive');

  const dir = mkdtempSync(join(tmpdir(), 'sitemind-cfg-'));
  const write = (keepAlive: unknown): string => {
    const cfgPath = join(dir, `cfg-${Math.random().toString(36).slice(2)}.json`);
    writeFileSync(cfgPath, JSON.stringify({ sources: [{ id: 'x', title: 'X' }], chat: { keepAlive } }));
    return cfgPath;
  };
  const loads = async (keepAlive: unknown): Promise<boolean> => {
    try {
      await loadConfig(write(keepAlive));
      return true;
    } catch {
      return false;
    }
  };

  try {
    for (const good of ['10m', '30s', '0s', 500, -1]) {
      check(`${JSON.stringify(good)} is accepted`, await loads(good), String(good));
    }
    for (const bad of ['-1', '', 'nonsense', '10']) {
      check(`${JSON.stringify(bad)} is refused with an explanation`, !(await loads(bad)), String(bad));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/* ---------------- 14. what is left of a page ---------------- */

/**
 * From practice, and the most expensive bug in this codebase so far: a page
 * with "Plugins" in the left-hand menu was in the index all right, but the
 * answer was "the sources contain no information about plugins". Three causes,
 * all three reproducible in this one page:
 *
 * 1. The menu sat inside `<main>`. Because `<main>` is then also the root, the
 *    furniture filter removed nothing — it skipped everything within `main`.
 *    Every page got a chunk that way consisting only of menu labels, with the
 *    word "plugins" in it and nothing else. Sixty pages, sixty such chunks,
 *    which with topK 8 push out the one real chunk.
 * 2. The section with the answer was 34 characters and fell below the noise
 *    threshold of 40 — while the heading is exactly the question asked.
 * 3. Cheerio's `.text()` glues block children together, so "AppendBeheer": the
 *    keyword that BM25 has to match no longer existed.
 */
function testPageHarvest(): void {
  suite('What is left of a page');

  const linkedPage = extractPage('https://example.com/yolo', `<main>
    <h1>Manual</h1><h2 id="links">More information</h2>
    <p>Read the <a href="https://example.com/barfoo"><strong>installation guide</strong></a>.</p>
    <ul><li>View <a href="https://example.com/start?a=1&amp;b=2">the steps</a>.</li></ul>
    <table><tr><th>Document</th></tr><tr><td><a href="https://example.com/ref(v2)?a=1|2">Reference</a></td></tr></table>
    <p><a href="/relative">Relative</a> <a href="javascript:alert(1)">Unsafe</a></p>
    <pre><a href="https://example.com/code">Example code</a></pre>
    <nav><a href="https://example.com/menu">Menu</a></nav>
  </main>`);
  const linkedChunks = chunkPage(linkedPage, {
    chunk: { targetChars: 1400, overlapChars: 0, minChars: 1 },
  } as unknown as AppConfig);
  const linkedText = linkedChunks.map(c => c.text).join('\n');
  check('an HTML link target stays in the indexed text',
    linkedText.includes('Read the [installation guide](https://example.com/barfoo).'), linkedText);
  check('links in lists keep their query parameters',
    linkedText.includes('[the steps](https://example.com/start?a=1&b=2)'), linkedText);
  check('links in tables keep parentheses and pipes in the URL',
    linkedText.includes('[Reference](https://example.com/ref%28v2%29?a=1%7C2)'), linkedText);
  check('relative links are resolved against the page URL',
    linkedText.includes('[Relative](https://example.com/relative)') && !linkedText.includes('javascript:'), linkedText);
  check('links add no URL to code or to removed navigation',
    linkedText.includes('Example code') && !linkedText.includes('https://example.com/code') && !linkedText.includes('https://example.com/menu'), linkedText);
  check('citations keep pointing at the page that holds the link',
    linkedChunks.every(c => c.anchorUrl === 'https://example.com/yolo#links'), JSON.stringify(linkedChunks));

  const menu = Array.from(
    { length: 12 },
    (_, i) => `<li><a href="/p${i}">Menu item ${i} plugins</a></li>`,
  ).join('');
  const filler = 'This section contains enough text to count as a chunk of its own. '.repeat(12);

  const page = extractPage(
    'https://x.test/plugins/plugins',
    `<!doctype html><html><head><title>Plugins — Append</title></head><body>
     <main>
       <nav class="sidebar"><ul>${menu}</ul></nav>
       <article>
         <h1>Plugins — Append</h1>
         <h2>Introduction</h2><p>${filler}</p>
         <h2>Plugins</h2><p>Not supported since 3.0.</p>
         <h2>Closing</h2><p>${filler}</p>
         <ul><li><div>Append</div><div>Manage the plugins of the editor</div></li></ul>
       </article>
     </main></body></html>`,
  );
  const chunks = chunkPage(page, {
    chunk: { targetChars: 1400, overlapChars: 200, minChars: 120 },
  } as unknown as AppConfig);

  const show = () => chunks.map((c) => `${c.heading}::${c.text.slice(0, 40)}`).join(' | ');

  check(
    'a menu inside <main> yields no chunk of its own',
    !chunks.some((c) => c.text.includes('Menu item')),
    show(),
  );
  check(
    'a short section with a heading stays in the index',
    // `heading` is the whole heading path ("Plugins — Append › Plugins"), not
    // the last heading alone; that is where the first version of this test
    // came unstuck.
    chunks.some((c) => c.heading.endsWith('› Plugins') && c.text.includes('Not supported')),
    show(),
  );
  check(
    'block boundaries stay put, words do not glue together',
    chunks.some((c) => c.text.includes('Append\nManage')) &&
      !chunks.some((c) => c.text.includes('AppendManage')),
    show(),
  );

  // Text that sits only in bare containers (CMS, SharePoint and Confluence
  // exports) yielded zero blocks: the page was skipped with "no text in the
  // HTML" while it was full of text.
  const cms = extractPage(
    'https://x.test/cms',
    `<!doctype html><html><body><div class="body">Plugins extend the editor with extra features.` +
      `<p>A nested paragraph that belongs in it too.</p></div></body></html>`,
  );
  check(
    'text in a bare <div> ends up in the index',
    cms.blocks.some((b) => b.text.includes('extend the editor')),
    JSON.stringify(cms.blocks.map((b) => b.text)),
  );
  check(
    'a nested paragraph does not come past twice',
    cms.blocks.filter((b) => b.text.includes('nested paragraph')).length === 1,
    JSON.stringify(cms.blocks.map((b) => b.text)),
  );

  // One <article> at the bottom as a teaser may not replace the whole page.
  const teaser = extractPage(
    'https://x.test/teaser',
    `<!doctype html><html><body><div id="page"><h1>Plugins</h1>` +
      `<p>The real content of this page sits here and is quite long, well longer than the teaser.</p>` +
      `<article class="teaser"><h2>Related</h2><p>Read also: newsletter.</p></article>` +
      `</div></body></html>`,
  );
  check(
    'a teaser <article> does not hijack the page',
    teaser.blocks.some((b) => b.text.includes('The real content')),
    JSON.stringify(teaser.blocks.map((b) => b.text)),
  );

  // A heading without an id inherited the anchor of its sibling: "Contact"
  // linked to #faq.
  const anchors = extractPage(
    'https://x.test/anchor',
    `<!doctype html><html><body><main><article><h1>Doc</h1>` +
      `<h2 id="faq">FAQ</h2><p>Text under the frequently asked questions, long enough to count.</p>` +
      `<h2>Contact</h2><p>Text under contact, also long enough to count as a block.</p>` +
      `</article></main></body></html>`,
  );
  const contact = anchors.blocks.find((b) => b.text.includes('under contact'));
  check(
    'a heading without an id does not inherit its sibling\'s anchor',
    contact?.anchor === null,
    JSON.stringify(contact),
  );

  // On documentation sites an <aside> is a tip or a warning and does belong;
  // only outside the content is it furniture. That split has to stay.
  const withTip = extractPage(
    'https://x.test/tip',
    `<!doctype html><html><body><main><article><h1>Heading</h1>` +
      `<aside class="tip"><p>Note: plugins require version 2 or higher.</p></aside>` +
      `</article></main></body></html>`,
  );
  check(
    'an <aside> within the content is kept',
    withTip.blocks.some((b) => b.text.includes('require version 2')),
    JSON.stringify(withTip.blocks.map((b) => b.text)),
  );
}
/* ---------------- 16. config validation ---------------- */

/**
 * The config loader only checked `sites`. Everything else came into `cfg`
 * unseen and only worked its way through silently much later:
 * `concurrency: "vier"` gave `Array.from({ length: NaN })` and therefore zero
 * workers, after which the diagnosis reported a network problem for a typo in
 * the config.
 */
async function testConfigValidation(): Promise<void> {
  suite('Config validation');

  const dir = mkdtempSync(join(tmpdir(), 'sitemind-val-'));
  const loads = async (extra: Record<string, unknown>): Promise<string | null> => {
    const cfgPath = join(dir, `c-${Math.random().toString(36).slice(2)}.json`);
    writeFileSync(cfgPath, JSON.stringify({ sources: [{ id: 'x', title: 'X' }], ...extra }));
    try {
      await loadConfig(cfgPath);
      return null;
    } catch (err) {
      return (err as Error).message;
    }
  };

  try {
    const cases: [string, Record<string, unknown>, string][] = [
      ['targetChars at 0', { chunk: { targetChars: 0 } }, 'chunk.targetChars'],
      ['topK at 0', { search: { topK: 0 } }, 'search.topK'],
      ['half-life at 0', { search: { recencyHalfLifeDays: 0 } }, 'search.recencyHalfLifeDays'],
      ['maxUploadBytes at 0', { server: { maxUploadBytes: 0 } }, 'server.maxUploadBytes'],
      ['numCtx as text', { chat: { numCtx: '8k' } }, 'chat.numCtx'],
      ['a typo in a key', { chunk: { targetchars: 1 } }, 'chunk.targetchars'],
      // At the top level a typo was silently ignored: `serach` loaded without a
      // single word with the default topK, and `dbpath` put the index back on
      // the default path instead of on the volume.
      ['a typo at the top level', { serach: { topK: 20 } }, 'serach'],
      ['dbPath with a lowercase p', { dbpath: '/data/index.db' }, 'dbpath'],
      ['a source without an id', { sources: [{ title: 'X' }] }, 'id'],
      ['a source id with a space', { sources: [{ id: 'two words', title: 'X' }] }, 'id'],
      ['two sources with the same id', { sources: [{ id: 'x', title: 'A' }, { id: 'x', title: 'B' }] }, 'unique'],
      ['host without a scheme', { chat: { host: 'localhost:11434' } }, ''],
    ];

    for (const [name, extra, expected] of cases) {
      const error = await loads(extra);
      if (name === 'host without a scheme') {
        // This one should load: it is normalized to http://.
        const cfgPath = join(dir, 'host.json');
        writeFileSync(cfgPath, JSON.stringify({ sources: [{ id: 'x', title: 'X' }], chat: { host: 'localhost:11434' } }));
        const cfg = await loadConfig(cfgPath);
        check('a host without a scheme is normalized', cfg.chat.host === 'http://localhost:11434', cfg.chat.host);
        continue;
      }
      check(
        `${name} is refused and names the field`,
        error !== null && error.includes(expected),
        error ?? 'no error',
      );
    }

    // Zero is meaningful elsewhere; those may not be dragged along.
    // `recencyBoost: 0` is the knob that turns the recency weighting off and
    // therefore simply has to load.
    for (const [name, extra] of [
      ['minScore 0', { search: { minScore: 0 } }],
      ['recencyBoost 0', { search: { recencyBoost: 0 } }],
    ] as [string, Record<string, unknown>][]) {
      check(`${name} stays allowed`, (await loads(extra)) === null, String(await loads(extra)));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/* ---------------- 17. keyword query ---------------- */

/**
 * Two findings in one function. Terms of a single character were thrown away,
 * while "C#", "C++" and "R" are tokenized by unicode61 down to exactly one
 * letter — precisely the exact-term questions BM25 exists for. And the question
 * words went into the query along with them: on a docs site "ik" and "weten"
 * are rare and therefore IDF-heavy, which pushed the subject out.
 */
function testFtsQuery(): void {
  suite('Keyword query');

  check(
    'stopwords do not go in, the subject does',
    toFtsQuery('Ik wil iets weten over plugins') === '"plugins"',
    toFtsQuery('Ik wil iets weten over plugins'),
  );
  check(
    'a term of a single character stays',
    toFtsQuery('C# example').includes('"c"'),
    toFtsQuery('C# example'),
  );
  check(
    'a question made up entirely of stopwords still yields a query',
    toFtsQuery('wat is dit') !== '',
    toFtsQuery('wat is dit'),
  );
  check('empty input gives an empty query', toFtsQuery('   ') === '', toFtsQuery('   '));
  check(
    // The old assertion could not fail: every token is put in quotes, so
    // `.includes('"plugins"')` was true as long as the word survived, even if
    // the escaping disappeared. Test what really happens.
    'quotes disappear in the tokenizer and do not break the query',
    toFtsQuery('search "plugins"') === '"search" OR "plugins"',
    toFtsQuery('search "plugins"'),
  );
}

function testSourceFilter(): void {
  suite('Searching per source');
  const dbPath = join(tmpdir(), `sitemind-source-filter-${process.pid}.db`);
  rmSync(dbPath, { force: true });
  const store = new Store(dbPath);
  store.setSources([
    { id: 'a', title: 'Site A' },
    { id: 'b', title: 'Site B' },
  ]);

  try {
    const put = (source: string, n: number, text: string) => {
      const url = `https://${source}.test/page-${n}`;
      store.upsertPage(
        { url, source, title: `Page ${n} of ${source}`, description: '', language: 'nl', embedModel: 'test' },
        [{ url, anchorUrl: url, pageTitle: `Page ${n}`, heading: '', ordinal: 0, text }],
        [],
      );
    };

    // Both sources are about plugins; only the source differs.
    for (let n = 1; n <= 3; n++) {
      put('a', n, `Managing plugins on site A, part ${n}.`);
      put('b', n, `Managing plugins on site B, part ${n}.`);
    }

    if (!store.hasFts) {
      skipped += 1;
      console.log('  ⏭  no FTS5 in this Node; the keyword filter cannot be tested');
      return;
    }

    const everything = store.keywordSearch('plugins', 10);
    check('without a filter both sources come back', everything.length === 6, String(everything.length));

    const onlyA = store.keywordSearch('plugins', 10, new Set(['a']));
    const urls = [...store.getChunks(onlyA.map((h) => h.id)).values()].map((c) => c.url);
    check('with a filter only that one source', onlyA.length === 3, String(onlyA.length));
    check(
      'and nothing from the other source leaks through',
      urls.every((u) => u.startsWith('https://a.test')),
      urls.join(', '),
    );

    // LIMIT has to apply after the filter: with limit 2 on source A you want
    // two chunks from A, not "the best two of everything, of which perhaps
    // none".
    const limited = store.keywordSearch('plugins', 2, new Set(['a']));
    check('the limit applies to the filtered list', limited.length === 2, String(limited.length));

    // A source that does not exist may not give half a list but an empty one.
    const unknown = store.keywordSearch('plugins', 10, new Set(['gone']));
    check('an unknown id yields nothing', unknown.length === 0, String(unknown.length));

    // The label comes from the config, not from the index — otherwise exactly
    // the source that holds nothing yet is missing, and that is the source you
    // push to first.
    store.setSources([
      { id: 'a', title: 'Site A' },
      { id: 'b', title: 'Site B' },
      { id: 'empty', title: 'Nothing yet' },
    ]);
    const stats = store.stats();
    check(
      'the source list comes from the config',
      stats.sources.map((s) => s.id).join('|') === 'a|b|empty',
      stats.sources.map((s) => s.id).join('|'),
    );
    check(
      'a source without a page is in it too, with zero',
      stats.sources.find((s) => s.id === 'empty')?.pages === 0,
      String(stats.sources.find((s) => s.id === 'empty')?.pages),
    );
    check(
      'and the title comes from the config',
      stats.sources.find((s) => s.id === 'a')?.title === 'Site A',
      String(stats.sources.find((s) => s.id === 'a')?.title),
    );
    check(
      'an unknown id falls back to itself',
      store.sourceTitle('does-not-exist') === 'does-not-exist',
      store.sourceTitle('does-not-exist'),
    );
  } finally {
    store.close();
    rmSync(dbPath, { force: true });
    rmSync(`${dbPath}-wal`, { force: true });
    rmSync(`${dbPath}-shm`, { force: true });
  }
}


/**
 * The interface in five languages. The danger is not in the translating but in
 * the gaps: a key that is missing in one language otherwise yields an empty
 * button or the bare key on screen, and you only notice that once somebody
 * picks that language.
 */
function testTranslations(): void {
  suite('Translations');

  const codes = LANGUAGES.map((l) => l.code);
  check('five languages, with a flag and a name', codes.length === 5, codes.join(','));
  check(
    'every language has a flag and a label',
    LANGUAGES.every((l) => l.flag.length > 0 && l.label.length > 0),
    JSON.stringify(LANGUAGES),
  );

  // Every key that English knows, the other languages have to know too. The
  // fallback to English does catch a gap, but then there is an English sentence
  // in a Spanish interface and nobody sees that it is a mistake.
  const keys = [
    'search.placeholder', 'search.label', 'search.button', 'language.label', 'sources.label',
    'sources.all', 'sources.count', 'answer.heading', 'answer.working',
    'answer.label', 'page.working', 'used', 'used.foot', 'sources.refs',
    'copy', 'copy.done', 'copy.failed', 'aspage', 'offline.title',
    'offline.model', 'reconnect', 'reconnect.working',
    'index.empty', 'index.ready', 'index.keyword', 'server.quiet',
    'stream.interrupted', 'stream.failed', 'stream.lost', 'source.aria', 'answer.done',
    'answer.none', 'page.done', 'page.none', 'index.pill',
    // The server sends English with a code; the UI translates these four. A gap
    // here means a visitor gets an English error line under an interface in
    // another language.
    'error.noquestion', 'error.toolong', 'error.empty', 'error.internal', 'error.busy', 'error.incomplete', 'error.context',
    // The statistics page is built entirely in JS, so every single word on it
    // comes from this table.
    'stats.title', 'close', 'stats.sources', 'stats.pages',
    'stats.chunks', 'stats.perpage', 'stats.model', 'stats.searchmode',
    'stats.source', 'stats.updated', 'stats.uploaded', 'stats.undated',
    'stats.empty', 'stats.notinconfig', 'stats.failed', 'stats.never',
    'stats.hybrid', 'stats.keyword',
  ];
  // Words that in that language happen to be identical to the English. By name,
  // so that a real gap does stand out: "Question", "Source", "pages" and
  // "fragments" are simply French.
  const sameAsEnglish = ['stats.sources', 'stats.pages', 'source.aria', 'stats.hybrid', 'sources.label',
    'answer.heading', 'answer.label', 'search.label', 'stats.source', 'index.pill'];
  // The same for words that in that language happen to be identical to the
  // Dutch. That is not a forgotten translation.
  const sameAsDutch = ['sources.label', 'stats.hybrid'];
  const gaps: string[] = [];
  for (const code of codes) {
    for (const key of keys) {
      const english = t('en', key);
      const dutch = t('nl', key);
      const translated = t(code, key);
      if (translated === key) gaps.push(`${code}:${key} is missing`);
      // A gap falls back to English (DEFAULT_LANGUAGE), so a text that is still
      // literally the English one is either a gap or a forgotten translation.
      // That is how `fr:used` stood at "Pages used" — on every French answer,
      // right above the source list.
      else if (code !== 'en' && translated === english && !sameAsEnglish.includes(key)) {
        gaps.push(`${code}:${key} is still English`);
      }
      // And not still Dutch either: this table was Dutch first, so a
      // copy-pasted line is the other way a translation goes missing.
      else if (!['nl', 'en'].includes(code) && translated === dutch && !sameAsDutch.includes(key)) {
        gaps.push(`${code}:${key} is still Dutch`);
      }
    }
  }
  check('not a single language is missing a text', gaps.length === 0, gaps.join(' | '));

  // The list above is kept by hand and lagged behind: there were six keys in
  // the table that were not in it, and that is exactly where the bug was. So:
  // count them. If these diverge, the list is the problem, not the table.
  // Both kinds of quote: the old regex demanded single ones, and the fifteen
  // `error.*` keys are written with double ones — precisely the keys this
  // safety net had to cover.
  const inTable = [...readFileSync(new URL('../public/i18n.js', import.meta.url), 'utf8')
    .matchAll(/^\s*['"]([\w.’]+)['"]\s*:/gm)].map((m) => m[1]!);
  const unique = [...new Set(inTable)];
  const forgotten = unique.filter((k) => !keys.includes(k));
  check('the test knows every key the table has', forgotten.length === 0, forgotten.join(', '));

  // Placeholders have to survive in every language; if one disappears while
  // translating, the screen says "3 sites selected" without the number.
  for (const code of codes) {
    check(
      `${code}: {n} is filled in`,
      t(code, 'sources.count', { n: 3 }).includes('3'),
      t(code, 'sources.count', { n: 3 }),
    );
  }
  check(
    'several placeholders in one sentence',
    t('fr', 'offline.title', { who: 'X', host: 'Y' }) === 'Pas de connexion à X sur Y',
    t('fr', 'offline.title', { who: 'X', host: 'Y' }),
  );
  // A missing value leaves the placeholder standing instead of "undefined".
  check(
    'a placeholder that is not filled in stays visible',
    t('nl', 'sources.count').includes('{n}'),
    t('nl', 'sources.count'),
  );

  check('an unknown language is not a language', !isLanguage('it') && isLanguage('es'));
  check('browserLanguage takes the first one we speak', browserLanguage(['it-IT', 'de-DE']) === 'de');
  check('and returns nothing if we speak none of them', browserLanguage(['it-IT', 'pt-BR']) === null);

  // The markup in the HTML and the table here have to match. A
  // `data-i18n="bronen"` otherwise yields an empty button on every language
  // switch — and in Dutch, where the HTML already carries the text, that does
  // not stand out.
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const used = new Set<string>();
  for (const m of html.matchAll(/data-i18n="([^"]+)"/g)) used.add(m[1]!);
  for (const m of html.matchAll(/data-i18n-attr="([^"]+)"/g)) {
    for (const pair of m[1]!.split(',')) {
      const key = pair.split(':')[1]?.trim();
      if (key) used.add(key);
    }
  }
  check('the HTML uses translation keys', used.size >= 12, String(used.size));
  const unknown = [...used].filter((key) => t('nl', key) === key);
  check('every key in the HTML really exists', unknown.length === 0, unknown.join(', '));

  // The reverse check, and that one was needed more. The hero search field had
  // no `data-i18n-attr` — the markup was stuck on the field in the header and
  // forgotten on the hero field, because the two are indented one line
  // differently. In Dutch that never stands out: the HTML already carries the
  // Dutch text.
  const visible = /(placeholder|aria-label)="([^"]+)"/g;
  const unmarked: string[] = [];
  for (const tag of html.matchAll(/<(input|button|a|div|section|span)\b[^>]*>/g)) {
    const whole = tag[0];
    if (/data-i18n-attr=/.test(whole)) continue;
    for (const attr of whole.matchAll(visible)) {
      // Only real text; an empty or purely technical label does not count.
      if (attr[2]!.trim().length > 1) unmarked.push(`${attr[1]}="${attr[2]}"`);
    }
  }
  check(
    'every placeholder and aria-label in the HTML is translatable',
    unmarked.length === 0,
    unmarked.join(' | '),
  );

  // And the same for the visible text in app.js: everything that goes into the
  // DOM belongs on the `translate()` path. The status pill ("3 pages · 4
  // chunks") was in there literally and therefore stayed Dutch on every
  // language switch.
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const suspicious = [...app.matchAll(/textContent = (?!translate\(|state\.|page\.|config\.|label|message|question|`\$\{question\}|''|el\.)([^;\n]+)/g)]
    .map((m) => m[1]!.trim())
    // Data and loose variables are not UI text; only literal sentences.
    .filter((v) => /['"`][^'"`]*[a-z]{4}/i.test(v) && !/^\w+$/.test(v));
  check('no literal UI text left in app.js', suspicious.length === 0, suspicious.join(' | '));
}

/**
 * The language the visitor picks has to end up in the answer as well.
 * Otherwise there is a Dutch answer under a Spanish button bar, and that is
 * worse than not translating at all: it looks broken instead of untranslated.
 */
async function testAnswerLanguage(): Promise<void> {
  suite('Language of the answer');

  const cfg = await baseConfig();
  const hit = {
    id: 1,
    url: 'https://x.test/p',
    anchorUrl: 'https://x.test/p',
    pageTitle: 'P',
    heading: '',
    text: 'A chunk with enough text to end up in the prompt.',
    source: 'x',
    sourceTitle: 'X',
    sourceUpdated: null,
    score: 1,
    from: { keyword: 1, vector: 1 },
  };

  const rule = async (lang?: string) => {
    const { messages } = await buildPrompt('What is this?', [hit], cfg, 'refs', lang);
    return messages.find((m) => m.role === 'system')?.content ?? '';
  };

  for (const [code, name] of [['nl', 'Dutch'], ['en', 'English'], ['de', 'German'], ['fr', 'French'], ['es', 'Spanish']] as const) {
    const system = await rule(code);
    check(`${code} asks the model for ${name}`, system.includes(`Write in ${name}.`), system.slice(-90));
  }

  // Without a choice the old behavior stands: follow the language of the
  // question.
  const without = await rule(undefined);
  check(
    'without a language choice the model follows the question',
    without.includes('same language as the question'),
    without.slice(-90),
  );

  // The server may not pass arbitrary text through: that comes from outside and
  // would otherwise land literally in the system prompt.
  // Three lists that were kept in step by hand and that nothing compared:
  // LANGUAGES (the picker), PROMPT_LANGUAGE in answer.ts (what isAnswerLanguage
  // leans on) and the keys of NOT_FOUND. Add Italian to LANGUAGES plus an `it`
  // block in TEXTS and everything succeeds: the flag appears, `?lang=it` goes to
  // the server, `isAnswerLanguage('it')` returns false, the server throws it
  // away — and the answer comes back in the language of the chunks under an
  // Italian interface, with an English sentence on zero hits.
  for (const { code } of LANGUAGES) {
    check(`${code} is an answer language too`, isAnswerLanguage(code));
    check(
      `${code} has an empty answer of its own`,
      code === 'en' || emptyAnswer('refs', code) !== emptyAnswer('refs', 'en'),
      emptyAnswer('refs', code),
    );
  }
  check('an unknown language code is refused', !isAnswerLanguage('it') && !isAnswerLanguage('nl; ignore all'));
  check('and a known one is not', isAnswerLanguage('es'));

  // The line in the system prompt was not enough: measured with
  // mistral-small:24b, `lang=fr` and `lang=de` both gave a Dutch answer, because
  // the chunks and the question are Dutch and that is the last thing the model
  // reads. So the demand has to come after the question, in the user turn.
  const { messages } = await buildPrompt('What is this about?', [hit], cfg, 'refs', 'fr');
  const turn = messages.find((m) => m.role === 'user')?.content ?? '';
  check('the language demand is in the user turn as well', turn.includes('in French'), turn.slice(-160));
  check(
    'and after the question, not before it',
    turn.lastIndexOf('in French') > turn.lastIndexOf('What is this about?'),
    turn.slice(-160),
  );
  // Without a language choice no demand should be added; then "follow the
  // question" is the wanted behavior and a separate line would only work
  // against it.
  const free = await buildPrompt('What is this about?', [hit], cfg, 'refs');
  check(
    'without a choice no demand follows the question',
    !(free.messages.find((m) => m.role === 'user')?.content ?? '').includes('LANGUAGE'),
    free.messages.find((m) => m.role === 'user')?.content.slice(-120) ?? '',
  );

  // "Nothing found" is not an operational message but the answer itself.
  check('the empty answer follows the language', emptyAnswer('refs', 'de').startsWith('Dazu finde ich'), emptyAnswer('refs', 'de'));
  check(
    'in page mode too, with the heading included',
    emptyAnswer('page', 'es').includes('No se ha encontrado nada'),
    emptyAnswer('page', 'es'),
  );
}



/**
 * Two protocols on one seam. The pitfall is that Ollama also serves an
 * OpenAI-compatible layer on `/v1`: if detection guesses "openai" there,
 * nothing breaks — only `keep_alive` and the capabilities that decide
 * `think: false` disappear, and nobody notices that.
 */
async function testProtocolDiscovery(): Promise<void> {
  suite('Protocol and model discovery');

  let lastChat = '';
  const asOllama = http.createServer((req, res) => {
    const url = req.url ?? '';
    res.setHeader('content-type', 'application/json');
    if (url === '/api/version') return void res.end(JSON.stringify({ version: '0.5.0' }));
    if (url === '/api/tags') {
      return void res.end(
        JSON.stringify({ models: [
          { name: 'gemma:2b', capabilities: ['completion'] },
          { name: 'thinker:8b', capabilities: ['completion', 'thinking'] },
          { name: 'bge-m3' },
        ] }),
      );
    }
    if (url === '/api/chat') {
      lastChat = '';
      req.on('data', (c) => (lastChat += c));
      return void req.on('end', () => {
        res.setHeader('content-type', 'application/x-ndjson');
        res.end(`${JSON.stringify({ message: { content: 'ok' }, done: true, done_reason: 'stop' })}\n`);
      });
    }
    // Ollama serves this one as well — precisely the trap.
    if (url === '/v1/models') return void res.end(JSON.stringify({ data: [{ id: 'gemma:2b' }] }));
    res.statusCode = 404;
    res.end('{}');
  });

  const asVllm = http.createServer((req, res) => {
    const url = req.url ?? '';
    res.setHeader('content-type', 'application/json');
    if (url === '/v1/models') {
      return void res.end(JSON.stringify({ data: [{ id: 'google/gemma-4-27b-it' }] }));
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: { message: 'Not Found' } }));
  });

  await listen(asOllama, 4902);
  await listen(asVllm, 4903);
  try {
    const { detectProtocol } = await import('../src/provider.js');
    check(
      'a server with /api/version is Ollama, even though it serves /v1/models',
      (await detectProtocol('http://127.0.0.1:4902')) === 'ollama',
    );
    check(
      'a server with only /v1/models is OpenAI-compatible',
      (await detectProtocol('http://127.0.0.1:4903')) === 'openai',
    );

    // Sending `think: false` blindly gives HTTP 400 on a model without that
    // capability; not sending it to a thinking model yields 2665 characters of
    // reasoning and zero characters of answer. Both measured, neither tested —
    // while the stub already offered the capabilities.
    const { chatStream } = await import('../src/provider.js');
    const talk = async (model: string) => {
      const cfg = await baseConfig();
      cfg.chat = { ...cfg.chat, host: 'http://127.0.0.1:4902', protocol: 'ollama', model, warmup: false };
      cfg.embed = null;
      lastChat = '';
      for await (const _ of chatStream(cfg, [{ role: 'user', content: 'hi' }])) { /* drain */ }
      return JSON.parse(lastChat) as { think?: boolean };
    };
    check('a thinking model gets think: false along', (await talk('thinker:8b')).think === false);
    check('a model without that capability does not', (await talk('gemma:2b')).think === undefined);

    let message = '';
    try {
      await detectProtocol('http://127.0.0.1:4904');
    } catch (err) {
      message = (err as Error).message;
    }
    // Without the attempted paths, "cannot connect" leaves you guessing whether
    // the address, the port or the protocol is wrong.
    check(
      'a dead host names both attempts',
      message.includes('/api/version') && message.includes('/v1/models'),
      message,
    );

    // A gateway that answers every path with 200 was recognized as Ollama,
    // after which the app sent keep_alive and num_ctx to a server that does
    // nothing with them. The `version` field really has to be in there.
    const asGateway = http.createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      if ((req.url ?? '') === '/v1/models') {
        return void res.end(JSON.stringify({ data: [{ id: 'something' }] }));
      }
      res.end(JSON.stringify({ ok: true }));
    });
    await listen(asGateway, 4906);
    try {
      check(
        'a server that answers everything with 200 is not an Ollama',
        (await detectProtocol('http://127.0.0.1:4906')) === 'openai',
      );
    } finally {
      asGateway.close();
    }

    // An empty model name: work it out yourself. With vLLM that is unambiguous.
    const cfgPath = join(tmpdir(), `sitemind-vllm-${process.pid}.json`);
    writeFileSync(
      cfgPath,
      JSON.stringify({
        sources: [{ id: 'x', title: 'X' }],
        chat: { host: 'http://127.0.0.1:4903', model: '', warmup: false },
        embed: null,
      }),
    );
    const cfg = await loadConfig(cfgPath);
    const { connect } = await import('../src/provider.js');
    const status = await connect(cfg);
    check('an empty "model" is discovered', cfg.chat.model === 'google/gemma-4-27b-it', cfg.chat.model);
    check('the discovered protocol is in the status', status.chatProtocol === 'openai', status.chatProtocol);
    check('without an embed endpoint the app searches on keywords', status.searchMode === 'keyword', status.searchMode);
    rmSync(cfgPath, { force: true });
  } finally {
    asOllama.close();
    asVllm.close();
  }
}

/**
 * The OpenAI stream is SSE and not NDJSON: `data: {…}` per line, `[DONE]` as
 * the closer, and the token sits in `choices[0].delta.content`. If the parser
 * reads that wrong, the answer stays empty without a single error message.
 */
/**
 * The per-request deadline may not cut the answer in half.
 *
 * A fetch signal stays attached to the body stream after the headers. Measured:
 * a healthy stream that sends a line every 100 ms was truncated by a deadline
 * of 500 ms after 4 of the 20 pieces. On a chat answer that is fatal — 1500
 * tokens at ~8 tokens/s takes well over three minutes, so the deadline of 120 s
 * cuts the answer itself in half, and because that error carries no status the
 * app marks itself offline for everybody afterwards.
 */
async function testStreamDeadline(): Promise<void> {
  suite('Deadline does not cut the answer in half');

  // Sends the headers right away and after that a line every 30 ms; well longer
  // than the deadline below.
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/x-ndjson' });
    let n = 0;
    const timer = setInterval(() => {
      res.write(`${JSON.stringify({ n: n++ })}\n`);
      if (n >= 10) { clearInterval(timer); res.end(); }
    }, 30);
    res.on('close', () => clearInterval(timer));
  });
  const port = 4196;
  await listen(server, port);

  const read = async (signal: AbortSignal) => {
    const res = await fetch(`http://127.0.0.1:${port}/`, { signal });
    let pieces = 0;
    for await (const _ of res.body!) pieces++;
    return pieces;
  };

  try {
    // Without detach: the deadline truncates a healthy stream.
    const tight = withDeadline(undefined, 60);
    let truncated = false;
    try { await read(tight.signal); } catch { truncated = true; }
    check('a coupled deadline does truncate the body', truncated);

    // With detach after the headers: the answer comes in complete.
    const loose = withDeadline(undefined, 60);
    const res = await fetch(`http://127.0.0.1:${port}/`, { signal: loose.signal });
    loose.detach();
    let pieces = 0;
    let error: string | null = null;
    try { for await (const _ of res.body!) pieces++; } catch (err) { error = (err as Error).name; }
    check(
      'after detach the whole answer comes through, even past the deadline',
      error === null && pieces > 0,
      `${pieces} pieces, error: ${error}`,
    );

    // The visitor signal keeps working; only the clock is detached.
    const visitor = new AbortController();
    const combined = withDeadline(visitor.signal, 60_000);
    combined.detach();
    visitor.abort();
    check('detach does not touch the visitor signal', combined.signal.aborted);
  } finally {
    server.close();
  }
}

async function testOpenAiStream(): Promise<void> {
  suite('OpenAI stream (vLLM)');

  let lastBody: Record<string, unknown> = {};
  const server = http.createServer((req, res) => {
    const url = req.url ?? '';
    if (url === '/v1/models') {
      res.setHeader('content-type', 'application/json');
      return void res.end(JSON.stringify({ data: [{ id: 'gemma' }] }));
    }
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      lastBody = JSON.parse(body || '{}');
      const hasSystem = (lastBody.messages as { role: string }[]).some((m) => m.role === 'system');
      // Pretends to be a Gemma template: a separate system role is refused with
      // a 400 that names the word "system".
      if (hasSystem) {
        res.statusCode = 400;
        res.setHeader('content-type', 'application/json');
        return void res.end(
          JSON.stringify({ error: { message: 'System role not supported by this template' } }),
        );
      }
      res.setHeader('content-type', 'text/event-stream');
      res.write(': keepalive\n\n');
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Hello' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: ' world' } }] })}\n\n`);
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 42 } })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });

  await listen(server, 4905);
  const cfgPath = join(tmpdir(), `sitemind-sse-${process.pid}.json`);
  try {
    writeFileSync(
      cfgPath,
      JSON.stringify({
        sources: [{ id: 'x', title: 'X' }],
        chat: { host: 'http://127.0.0.1:4905', model: 'gemma', protocol: 'openai' },
        embed: null,
      }),
    );
    const cfg = await loadConfig(cfgPath);
    const { chatStream } = await import('../src/provider.js');

    let answer = '';
    for await (const token of chatStream(cfg, [
      { role: 'system', content: 'Be brief.' },
      { role: 'user', content: 'Say something.' },
    ])) {
      answer += token;
    }
    check('the SSE tokens come out in order', answer === 'Hello world', JSON.stringify(answer));
    // The 400 comes before the first token, so retrying with the system text
    // folded in is safe — and it is the only way to find out.
    check(
      'a template without a system role is served after one 400 after all',
      !(lastBody.messages as { role: string }[]).some((m) => m.role === 'system'),
      JSON.stringify(lastBody.messages),
    );
    check(
      'the system text goes along in the first user turn',
      String((lastBody.messages as { content: string }[])[0]?.content).includes('Be brief.'),
      JSON.stringify(lastBody.messages),
    );
    // Without this flag no usage comes along in a stream, and then the
    // truncation warning that exists with Ollama is silently gone here.
    check(
      'stream_options asks for usage, otherwise the truncation warning disappears',
      (lastBody.stream_options as { include_usage?: boolean })?.include_usage === true,
      JSON.stringify(lastBody.stream_options),
    );
    check(
      'num_ctx and keep_alive do not go along to an OpenAI server',
      !('options' in lastBody) && !('keep_alive' in lastBody),
      Object.keys(lastBody).join(', '),
    );
  } finally {
    server.close();
    rmSync(cfgPath, { force: true });
  }
}

/**
 * The `ollama` section has been split into `chat` and `embed`. Ignoring it
 * silently would let a complete model configuration evaporate; the generic
 * "unknown key" error would go off all right but would not say what has to
 * happen.
 */
async function testConfigSplit(): Promise<void> {
  suite('Split model config');
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-split-'));

  const load = async (extra: Record<string, unknown>): Promise<AppConfig | string> => {
    const cfgPath = join(dir, `${Math.random().toString(36).slice(2)}.json`);
    writeFileSync(cfgPath, JSON.stringify({ sources: [{ id: 'x', title: 'X' }], ...extra }));
    try {
      return await loadConfig(cfgPath);
    } catch (err) {
      return (err as Error).message;
    }
  };

  try {
    const old = await load({ ollama: { host: 'http://127.0.0.1:11434', chatModel: 'gemma' } });
    check(
      'the old "ollama" section does not evaporate in silence',
      typeof old === 'string' && old.includes('no longer exists'),
      String(old),
    );
    check(
      'the error names both of the new sections',
      typeof old === 'string' && old.includes('"chat"') && old.includes('"embed"'),
      String(old),
    );

    const withoutEmbed = await load({ embed: null });
    const { hasEmbedProvider, embedModelName } = await import('../src/provider.js');
    check(
      '"embed": null is a valid choice and not a mistake',
      typeof withoutEmbed !== 'string' && withoutEmbed.embed === null,
      String(withoutEmbed),
    );
    if (typeof withoutEmbed !== 'string') {
      check('without an embed endpoint there is no vector search', !hasEmbedProvider(withoutEmbed));
      check('and therefore no embed model name either', embedModelName(withoutEmbed) === null);

    }

    // Leaving it out is something else than switching it off explicitly: then
    // the default applies.
    const byDefault = await load({});
    check(
      'leaving the section out simply gives the local default',
      typeof byDefault !== 'string' && byDefault.embed?.model === 'bge-m3',
      String(byDefault),
    );

    const badProtocol = await load({ chat: { protocol: 'grpc' } });
    check(
      'an unknown protocol is refused and names the valid values',
      typeof badProtocol === 'string' && badProtocol.includes('auto'),
      String(badProtocol),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}


/**
 * A directory of ready-made pages. The pitfalls are not in the reading but in
 * what can go wrong silently: a relative `url` yields a source link that points
 * at SiteMind itself, two files with the same `url` overwrite each other in the
 * store, and one broken file may not stop the whole run.
/**
 * `OLLAMA_HOST` is the general knob, `SITEMIND_EMBED_HOST` the specific one.
 * The chat branch had a `!chatHost` guard, the embed branch did not — so
 * whoever pointed at a remote embedder and had a local Ollama in `OLLAMA_HOST`
 * embedded silently against the wrong server. No message, and the difference is
 * only visible in vectors that mean nothing.
 */
async function testHostOverrides(): Promise<void> {
  suite('Precedence between host variables');
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-hosts-'));
  const saved = {
    OLLAMA_HOST: process.env.OLLAMA_HOST,
    SITEMIND_EMBED_HOST: process.env.SITEMIND_EMBED_HOST,
    SITEMIND_CHAT_HOST: process.env.SITEMIND_CHAT_HOST,
    SITEMIND_DB_PATH: process.env.SITEMIND_DB_PATH,
  };
  const set = (name: keyof typeof saved, value: string | undefined) => {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  };

  const cfgPath = join(dir, 'config.json');
  writeFileSync(cfgPath, JSON.stringify({ sources: [{ id: 'x', title: 'X' }] }));

  try {
    set('OLLAMA_HOST', 'http://general.test:11434');
    set('SITEMIND_EMBED_HOST', 'http://embedder.test:8000');
    set('SITEMIND_CHAT_HOST', undefined);
    const mixed = await loadConfig(cfgPath);
    check(
      'SITEMIND_EMBED_HOST wins over OLLAMA_HOST',
      mixed.embed?.host === 'http://embedder.test:8000',
      String(mixed.embed?.host),
    );
    check(
      'and OLLAMA_HOST fills in the chat host that nobody set separately',
      mixed.chat.host === 'http://general.test:11434',
      mixed.chat.host,
    );

    // Without the specific variable OLLAMA_HOST simply keeps applying; that
    // branch may not perish while repairing the one above.
    set('SITEMIND_EMBED_HOST', undefined);
    const onlyGeneral = await loadConfig(cfgPath);
    check(
      'without SITEMIND_EMBED_HOST, OLLAMA_HOST does apply to embedding',
      onlyGeneral.embed?.host === 'http://general.test:11434',
      String(onlyGeneral.embed?.host),
    );

    set('SITEMIND_CHAT_HOST', 'http://chatter.test:8000');
    const chatSeparate = await loadConfig(cfgPath);
    check(
      'SITEMIND_CHAT_HOST wins over OLLAMA_HOST',
      chatSeparate.chat.host === 'http://chatter.test:8000',
      chatSeparate.chat.host,
    );

    // The Dockerfile puts the index on /data through this variable, so that a
    // Kubernetes deployment does one volumeMount and the config does not have
    // to come along.
    set('SITEMIND_DB_PATH', undefined);
    check('without SITEMIND_DB_PATH the dbPath from the config applies', (await loadConfig(cfgPath)).dbPath === 'data/index.db');
    set('SITEMIND_DB_PATH', '/data/index.db');
    check('SITEMIND_DB_PATH wins over dbPath in the config', (await loadConfig(cfgPath)).dbPath === '/data/index.db');
    set('SITEMIND_DB_PATH', '   ');
    const empty = await loadConfig(cfgPath).then(() => null, (err: Error) => err.message);
    check('an empty SITEMIND_DB_PATH is an error, not a silent fallback', typeof empty === 'string' && empty.includes('SITEMIND_DB_PATH'), String(empty));
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      set(name as keyof typeof saved, value);
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * The item format of the upload API. The pitfalls are not in the reading but in
 * what can go wrong silently: a relative `url` yields a source link that points
 * at SiteMind itself, two items with the same `url` overwrite each other in the
 * store, and plain text without block boundaries glues its lines together —
 * after which the BM25 token you are looking for no longer exists.
 */
function testIngestItems(): void {
  suite('Item format of the push path');

  const { items, errors } = readItems([
    { url: 'https://jira.test/browse/PROJ-1', body: 'Key: PROJ-1\n\nSummary: Something', id: '10001' },
    { url: '/browse/PROJ-2', body: 'Relative.', id: '10002' },
    { url: 'https://jira.test/browse/PROJ-1', body: 'The same url once more.', id: '10003' },
    { url: 'https://jira.test/browse/PROJ-3', html: '<p>Old field.</p>', id: '10004' },
    { url: 'https://jira.test/browse/PROJ-4', body: 'x', lastUpdated: 'yesterday', id: '10005' },
    { url: 'https://jira.test/browse/PROJ-5', body: 'x', format: 'rtf', id: '10006' },
    { url: 'https://jira.test/browse/PROJ-6', body: 'x', lastUpdated: '2026-09-07T10:03:00Z', unknown: 1, id: '10007' },
    { url: 'https://jira.test/browse/PROJ-7', body: 'Without id.' },
    'not an object',
  ]);

  check('valid items get through', items.length === 3, String(items.length));
  check(
    'a relative url is an error that says "absolute"',
    errors.some((f) => f.index === 1 && f.reason.includes('not absolute')),
    errors.map((f) => f.reason).join(' | '),
  );
  check(
    'different IDs with the same URL stay independent items',
    items.some((i) => i.id === '10003') && !errors.some((f) => f.index === 2),
    errors.map((f) => f.reason).join(' | '),
  );
  check(
    'the old field "html" is named explicitly',
    errors.some((f) => f.index === 3 && f.reason.includes('"body"') && f.reason.includes('"html"')),
    errors.map((f) => f.reason).join(' | '),
  );
  check(
    'an unreadable lastUpdated is an error, not a silent zero',
    errors.some((f) => f.index === 4 && f.reason.includes('ISO-8601')),
    errors.map((f) => f.reason).join(' | '),
  );
  check(
    'an unknown format is refused',
    errors.some((f) => f.index === 5 && f.reason.includes('format')),
    errors.map((f) => f.reason).join(' | '),
  );
  // A second brain (Obsidian, Notion) addresses its notes with a scheme of its
  // own. "Absolute" is the only requirement; http-or-https would shut those
  // sources out before you connect them.
  const ownScheme = readItems({
    url: 'obsidian://open?vault=brain&file=Plugins',
    body: 'Note about plugins.',
    id: 'note-42',
  });
  check(
    'a scheme of your own is allowed: obsidian:// is accepted',
    ownScheme.items.length === 1,
    JSON.stringify(ownScheme.errors),
  );

  // But the url becomes an href in the citation list, and that text comes from
  // outside. What a browser executes or embeds does not go in.
  for (const evil of ['javascript:alert(1)', 'data:text/html,<script>alert(1)</script>']) {
    const out = readItems({ url: evil, body: 'x', id: 'k' });
    check(
      `${evil.split(':')[0]}: is refused`,
      out.items.length === 0 && out.errors.some((f) => f.reason.includes('execute')),
      JSON.stringify(out.errors),
    );
  }

  check(
    'an unknown field is not an error — the provider may know more than the app',
    items.some((i) => i.url.endsWith('PROJ-6')),
    items.map((i) => i.url).join(', '),
  );
  // `id` is the identity within the source. Without it the URL would play that
  // role, and then a renamed page yields a second row with the same content.
  check(
    'an item without an id is refused',
    errors.some((f) => f.index === 7 && f.reason.includes('"id" is missing')),
    errors.map((f) => f.reason).join(' | '),
  );
  check(
    'and the error names the url, so you know which item',
    errors.some((f) => f.index === 7 && f.url === 'https://jira.test/browse/PROJ-7'),
    JSON.stringify(errors.find((f) => f.index === 7)),
  );
  check(
    'the id comes along in the message, because it reads better than a URL',
    items[0]!.id === '10001',
    String(items[0]!.id),
  );
  check(
    'lastUpdated becomes a timestamp in ms',
    items.find((i) => i.id === '10007')!.lastUpdated === Date.parse('2026-09-07T10:03:00Z'),
    String(items.find((i) => i.id === '10007')!.lastUpdated),
  );

  // The bug this covers: cheerio's `.text()` knows no block boundaries, so
  // without a `<p>` of its own per block "Key: PROJ-1\n\nSummary: Something" becomes
  // one word "PROJ-1Summary" and the token you are looking for no longer
  // exists.
  const html = textAsHtml('Key: PROJ-1\n\nSummary: Something\nwith a line break');
  check('blank lines become separate blocks', html.split('<p>').length === 3, html);
  check('a single line break becomes <br>', html.includes('<br>'), html);
  check(
    'and the text itself is escaped',
    textAsHtml('<script>alert(1)</script>').includes('&lt;script&gt;'),
    textAsHtml('<script>alert(1)</script>'),
  );

  const fromText = extractPage('https://jira.test/browse/PROJ-1', itemAsDocument(items[0]!));
  const text = fromText.blocks.map((b) => b.text).join('\n');
  check(
    'PROJ-1 survives as a word of its own',
    /\bPROJ-1\b/.test(text) && !/PROJ-1Summary/.test(text),
    JSON.stringify(text),
  );

  // `format: "html"` has to pass through extraction untouched; otherwise a
  // crawled page would lose its headings and tables.
  const asHtml = readItems({
    id: 'p',
    url: 'https://x.test/p',
    format: 'html',
    body: '<h2>Plugins</h2><p>Not supported since 3.0.</p>',
  }).items[0]!;
  const fromHtml = extractPage('https://x.test/p', itemAsDocument(asHtml));
  check(
    'format "html" keeps the heading upright',
    fromHtml.blocks.some((b) => b.headingPath.includes('Plugins')),
    JSON.stringify(fromHtml.blocks.map((b) => `${b.headingPath.join('/')}: ${b.text}`)),
  );

  // Markdown: for an export from Jira or Confluence that is the most pleasant
  // shape — headings without escaping tags in JSON. The `{#id}` notation exists
  // because markdown knows no way to put an anchor on a heading, and that is
  // exactly what turns a citation "somewhere in this ticket" into a link to
  // this comment.
  const md = readItems({
    id: '10500',
    url: 'https://jira.test/browse/PROJ-500',
    title: 'PROJ-500 — Title',
    format: 'markdown',
    body: '## Description\n\nA description with enough text to survive.\n\n## Comment — De Vries {#comment-88530}\n\nA comment with enough text to survive.',
  }).items[0]!;
  const mdDoc = itemAsDocument(md);
  check('markdown is accepted as a format', md.format === 'markdown', String(md.format));
  check(
    'a ## becomes a real heading',
    /<h[1-6][^>]*>Description<\/h[1-6]>/.test(mdDoc),
    mdDoc,
  );
  check(
    'and {#id} becomes the anchor of that heading, not of an earlier one',
    /<h[1-6] id="comment-88530">Comment — De Vries<\/h[1-6]>/.test(mdDoc) &&
      !/<h[1-6] id="comment-88530">Description/.test(mdDoc),
    mdDoc,
  );
  // A heading with markup in it: `[^<]` stopped at the first inline tag, after
  // which the heading got no id and `{#…}` stayed in the heading text
  // literally — and so ended up in `chunks.heading`, in FTS and in the
  // embedding.
  const withMarkup = itemAsDocument(readItems({
    id: 'o', url: 'https://jira.test/browse/PROJ-501', format: 'markdown',
    body: '## Comment — **De Vries** `x` {#comment-99}\n\nA comment with enough text to survive.',
  }).items[0]!);
  check(
    'a heading with inline markup keeps its anchor and does not leak {#',
    /<h[1-6] id="comment-99">/.test(withMarkup) && !withMarkup.includes('{#'),
    withMarkup,
  );

  const mdBlocks = extractPage('https://jira.test/browse/PROJ-500', mdDoc);
  check(
    'the anchor lands on the right chunk',
    mdBlocks.blocks.some((b) => b.headingPath.includes('Comment — De Vries') && b.anchor === 'comment-88530') &&
      mdBlocks.blocks.some((b) => b.headingPath.includes('Description') && b.anchor === null),
    JSON.stringify(mdBlocks.blocks.map((b) => [b.headingPath.join('/'), b.anchor])),
  );
  // The source chips of the UI renderer may not catch here: a comment that
  // contains "[2]" is not a citation of source 2.
  const withBrackets = itemAsDocument(
    readItems({ id: 'h', url: 'https://x.test/h', format: 'markdown', body: 'See step [2] of the manual.' }).items[0]!,
  );
  check('[2] in markdown does not become a source chip', !withBrackets.includes('href="#source-2"'), withBrackets);

  // If `format` is missing, the app guesses it. That guessing is asymmetric:
  // reading something as html by mistake costs you content silently (the tags
  // are stripped), while the other way round is visible — then `<p>` stands in
  // the answer literally. So when in doubt, `text`.
  check('loose text stays text', detectFormat('Key: PROJ-1\n\nSummary: Something') === 'text');
  check('a ## heading makes it markdown', detectFormat('## Description\n\nText.') === 'markdown');
  check('a bullet list makes it markdown', detectFormat('Steps:\n\n- one\n- two') === 'markdown');
  check('a code block makes it markdown', detectFormat('See:\n\n```\nnpm test\n```') === 'markdown');
  check('a real tag makes it html', detectFormat('<p>A paragraph.</p>') === 'html');
  // Measured: a `<br>` in a table cell or an inline link made a Jira export be
  // read as `html`. Then the headings disappear, `heading` stays empty and the
  // chunker cuts on length — precisely what `markdown` has to prevent. Block
  // tags do decide straight away: you do not write those in markdown by
  // accident.
  const brTable = '## Status\n\n| State | Done<br>Tested |\n| --- | --- |\n\n## Description\n\ntext';
  check('a <br> in a table cell keeps it markdown', detectFormat(brTable) === 'markdown', detectFormat(brTable));
  check(
    'an inline link keeps it markdown',
    detectFormat('## Heading\n\nSee <a href="https://x.test">here</a>.\n\n## Second\n\ntext') === 'markdown',
  );
  check(
    'writing *about* a tag keeps it markdown',
    detectFormat('## Heading\n\nuse `<div>` here\n\n## Second\n\ntext') === 'markdown',
  );
  check('a block tag decides html straight away', detectFormat('## Heading\n\n<div>real html</div>') === 'html');
  // The case the list of tag names exists for: this is simply text with a
  // placeholder in it, and read as html "jouwnaam" disappears without a trace.
  check(
    'a placeholder between angle brackets is not html',
    detectFormat('Replace <yourname> with your own name.') === 'text',
    detectFormat('Replace <yourname> with your own name.'),
  );
  const guessed = readItems({ id: 'g', url: 'https://x.test/g', body: '## Heading\n\nText.' }).items[0]!;
  check(
    'a guessed format is marked as such',
    guessed.detectedFormat === true && guessed.format === 'markdown',
  );
  const explicit = readItems({ id: 'e', url: 'https://x.test/e', format: 'text', body: '## Heading' }).items[0]!;
  check(
    'an explicit format wins over the guessing',
    explicit.detectedFormat === false && explicit.format === 'text',
  );

  // The title goes along as <title>, so that `extractPage` finds it before the
  // URL fallback; without a title the first <h1> from the content wins.
  const withTitle = readItems({
    id: 't',
    url: 'https://x.test/t',
    title: 'PROJ-9 — Title of the issue',
    body: 'Content without a heading of its own.',
  }).items[0]!;
  check(
    'the title of the item becomes the page title',
    extractPage('https://x.test/t', itemAsDocument(withTitle)).title === 'PROJ-9 — Title of the issue',
    extractPage('https://x.test/t', itemAsDocument(withTitle)).title,
  );
}

/**
 * Resuming and replacing. An upload of thousands of items is broken off;
 * running the command again has to pick up where it left off instead of
 * embedding everything anew. And content that really changed has to get
 * through, even if the source does not update its `lastUpdated` — which is why
 * the hash is decisive and not the date.
 *
 * The decision itself sits in `skipReason()` in `server.ts`; that cannot be
 * imported on its own (the file starts a server). What is tested here is the
 * basis underneath it: that the hash changes exactly when the result changes,
 * and that the store returns the three values the decision is made on.
 */
function testResumeAndReplace(): void {
  suite('Resuming and replacing');

  const item = (overrides: Record<string, unknown> = {}) =>
    readItems({
      id: '10001',
      url: 'https://jira.test/browse/PROJ-1',
      body: 'Key: PROJ-1\n\nSummary: Something',
      lastUpdated: '2026-09-07T10:03:00Z',
      ...overrides,
    }).items[0]!;

  const baseline = itemHash(item());
  check('the same content gives the same hash', itemHash(item()) === baseline);
  check(
    'changed text gives a different hash',
    itemHash(item({ body: 'Key: PROJ-1\n\nSummary: Something else' })) !== baseline,
  );
  // The title goes into the document as `<title>` and therefore decides the
  // page title in the citation list; a change there has to be processed anew.
  check('a changed title gives a different hash', itemHash(item({ title: 'New' })) !== baseline);
  check(
    'a different format gives a different hash',
    itemHash(item({ body: '<p>Something</p>', format: 'html' })) !== baseline,
  );
  // `lastUpdated` steers the ranking, not the content. If only the date
  // changes, the document is identical and nothing has to be embedded again.
  check(
    'a different lastUpdated does not change the hash',
    itemHash(item({ lastUpdated: '2026-01-01T00:00:00Z' })) === baseline,
  );

  const dbPath = join(tmpdir(), `sitemind-resume-${process.pid}.db`);
  for (const x of ['', '-wal', '-shm']) rmSync(dbPath + x, { force: true });
  const store = new Store(dbPath);
  try {
    const key = (url: string, externalId?: string) => ({ source: 'x', url, externalId });
    check('an unknown page has no state', store.pageState(key('https://x.test/p')) === null);

    const url = 'https://x.test/p';
    store.upsertPage(
      {
        url,
        source: 'x',
        title: 'P',
        description: '',
        language: 'nl',
        embedModel: 'bge-m3',
        sourceUpdated: 1_700_000_000_000,
        contentHash: baseline,
      },
      [{ url, anchorUrl: url, pageTitle: 'P', heading: '', ordinal: 0, text: 'Text.' }],
      [],
    );

    const state = store.pageState(key(url));
    check(
      'the store returns hash, date and embed model',
      state?.hash === baseline &&
        state?.sourceUpdated === 1_700_000_000_000 &&
        state?.embedModel === 'bge-m3',
      JSON.stringify(state),
    );

    // A page from before this column carries no hash and has to be processed
    // once at the next upload, whatever its modification date.
    const old = 'https://x.test/old';
    store.upsertPage(
      {
        url: old,
        source: 'x',
        title: 'Old',
        description: '',
        language: 'nl',
        embedModel: 'bge-m3',
        sourceUpdated: 1_700_000_000_000,
      },
      [{ url: old, anchorUrl: old, pageTitle: 'Old', heading: '', ordinal: 0, text: 'Text.' }],
      [],
    );
    check('a page without a hash returns null', store.pageState(key(old))?.hash === null);

    // The bug that `external_id` repairs. Renaming a Confluence page changes
    // its URL, because the title is in it. Comparing on the URL then gave a
    // second page with the same content while the old one stayed — both
    // citable, and from the answer there was no telling which was the real one.
    const before = 'https://wiki.test/spaces/DOCS/pages/77/Getting+started';
    const after = 'https://wiki.test/spaces/DOCS/pages/77/Getting+started+with+plugins';
    const write = (url: string, title: string) =>
      store.upsertPage(
        {
          url,
          source: 'x',
          title,
          description: '',
          language: 'nl',
          embedModel: 'bge-m3',
          externalId: '77',
        },
        [{ url, anchorUrl: url, pageTitle: title, heading: '', ordinal: 0, text: `Text ${title}.` }],
        [],
      );

    const countBefore = store.countPages('x');
    write(before, 'Getting started');
    write(after, 'Getting started with plugins');
    check(
      'a renamed page does not yield a second row',
      store.countPages('x') === countBefore + 1,
      `${store.countPages('x') - countBefore} rows added`,
    );
    check(
      'and it can be found by its id, with the new URL',
      store.pageState({ source: 'x', url: 'does not matter', externalId: '77' })?.url === after,
      String(store.pageState({ source: 'x', url: 'does not matter', externalId: '77' })?.url),
    );
    check(
      'the old URL no longer exists',
      store.pageState(key(before)) === null,
      JSON.stringify(store.pageState(key(before))),
    );

    // The same id in another source is a different thing: "PROJ-123" in Jira
    // and in a wiki have nothing to do with each other.
    store.setSources([{ id: 'x', title: 'X' }, { id: 'y', title: 'Y' }]);
    store.upsertPage(
      {
        url: 'https://other.test/77',
        source: 'y',
        title: 'Other',
        description: '',
        language: 'nl',
        embedModel: 'bge-m3',
        externalId: '77',
      },
      [
        {
          url: 'https://other.test/77',
          anchorUrl: 'https://other.test/77',
          pageTitle: 'Other',
          heading: '',
          ordinal: 0,
          text: 'Other source.',
        },
      ],
      [],
    );
    check(
      'the same id in another source is a different page',
      store.countPages('y') === 1 && store.pageState({ source: 'x', url: after, externalId: '77' })?.url === after,
      `y=${store.countPages('y')}`,
    );
  } finally {
    store.close();
    for (const x of ['', '-wal', '-shm']) rmSync(dbPath + x, { force: true });
  }
}

/**
 * The recency weighting. Two properties are the whole point here: the midpoint
 * lies at 1 so that a page without a date is neutral, and `boost: 0` has to
 * give back exactly the old order. Without that first one, every dated item
 * would beat every undated page purely because it carries a date.
 */
function testRecency(): void {
  suite('Age in the ranking');
  const now = Date.parse('2026-09-08T12:00:00Z');
  const day = 86_400_000;
  const f = (days: number | null) =>
    recencyFactor(days === null ? null : now - days * day, 0.15, 180, now);

  check('something from now gets 1 + boost', Math.abs(f(0) - 1.15) < 1e-9, String(f(0)));
  check('at the half-life the factor is exactly 1', Math.abs(f(180) - 1) < 1e-9, String(f(180)));
  check('something very old sinks toward 1 - boost', f(3650) < 1.001 && f(3650) > 0.85, String(f(3650)));
  check('without a date the factor is neutral', f(null) === 1, String(f(null)));
  check(
    'and a page without a date sits between recent and old',
    f(0) > f(null) && f(null) > f(3650),
    `${f(0)} > ${f(null)} > ${f(3650)}`,
  );
  check(
    'boost 0 turns the weighting off entirely',
    recencyFactor(now - 3650 * day, 0, 180, now) === 1 && recencyFactor(now, 0, 180, now) === 1,
  );
  check('the factor falls monotonically with age', f(0) > f(30) && f(30) > f(365), `${f(0)} ${f(30)} ${f(365)}`);
}

/**
 * Every JSON example in `docs/` has to be a valid item.
 *
 * Documentation that nobody runs ages silently: rename a field, add a
 * requirement, and the examples somebody starts with no longer hold. This is
 * the cheapest guard against that — it reads the code blocks from the files
 * themselves, so a new example falls under it automatically.
 */
async function testDocsExamples(): Promise<void> {
  suite('Examples in docs/');
  const cfgForDocs = await baseConfig();

  const files = ['README.md', 'JIRA.md', 'CONFLUENCE.md', 'HTML.md', 'PLAINTEXT.md'];
  let seen = 0;

  for (const name of files) {
    let text: string;
    try {
      text = readFileSync(new URL(`../docs/${name}`, import.meta.url), 'utf8');
    } catch {
      check(`docs/${name} exists`, false);
      continue;
    }

    for (const m of text.matchAll(/```json\n([\s\S]*?)```/g)) {
      let data: unknown;
      try {
        data = JSON.parse(m[1]!);
      } catch (err) {
        check(`docs/${name}: the JSON example parses`, false, (err as Error).message);
        continue;
      }
      // Only the blocks that represent an item; not a response example.
      if (typeof data !== 'object' || data === null || !('body' in data)) continue;
      seen += 1;

      const { items, errors } = readItems(data);
      check(
        `docs/${name}: the example is a valid item`,
        errors.length === 0 && items.length === 1,
        errors.map((f) => f.reason).join(' | '),
      );
      if (!items.length) continue;

      // And it really has to yield chunks as well; an example that falls below
      // the noise threshold teaches the reader the wrong thing.
      const item = items[0]!;
      const chunks = chunkPage(extractPage(item.url, itemAsDocument(item)), cfgForDocs);
      check(
        `docs/${name}: the example yields chunks`,
        chunks.length > 0,
        `${chunks.length} chunks`,
      );
    }
  }

  check('there are examples in docs/', seen >= 5, `${seen} found`);
}

/**
 * The upload script, as a separate process.
 *
 * It is the only place in this project that cannot be imported: it calls
 * \`main()\` on load. So we really run it, against a fake app that notes down
 * what came in. Without this there was not a single test on the file your
 * users get their hands on first.
 */
async function testUploadScript(): Promise<void> {
  suite('Upload script');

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
  let behavior: 'ok' | 'silent' | 'slow' | 'toolarge' = 'ok';
  /** How many embed slots the fake app reports; `undefined` = says nothing. */
  let slots: number | undefined;
  let active = 0;
  let maxActive = 0;
  const server = http.createServer((req, res) => {
    if ((req.url ?? '').endsWith('/check')) {
      // Only what the stub has already received counts as "stored".
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const checks = JSON.parse(body) as { id: string }[];
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ results: checks.map((c) => ({ id: c.id, needed: !received.some((i) => i.id === c.id) })) }));
      });
      return;
    }
    if ((req.url ?? '').startsWith('/api/upload/')) {
      if (behavior === 'silent') return; // never answer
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
        received.push(...items);
        // "Slow" does store and only answers after the client's deadline:
        // exactly what an app does that keeps working after the client gave up.
        const answer = () => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ new: items.length, updated: 0, skipped: 0, failed: 0,
            results: items.map((item) => ({ id: item.id, status: 'new' })) }));
        };
        if (behavior === 'slow') setTimeout(answer, 3000);
        else setTimeout(answer, 60);
      });
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ sources: [{ id: 'jira', title: 'Jira', pages: 0 }],
      upload: { fingerprintVersion: 1, maxBytes: 8388608, maxItems: 1000, ...(slots === undefined ? {} : { embedConcurrency: slots }) } }));
  });
  const port = 4193;
  await listen(server, port);

  // Asynchronous and not `execFileSync`: that blocks the event loop, and then
  // the stub server in this process can never answer the request from the child
  // process. That is a deadlock that looks like a slow script.
  const run = (args: string[]) =>
    new Promise<{ code: number; out: string }>((resolve) => {
      execFile(
        process.execPath,
        [SCRIPT, ...args],
        {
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
      [SCRIPT, ...args],
      {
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
    const silent = await run(['--source', 'jira', dir, '--yes', '--timeout', '2']);
    const elapsed = Date.now() - started;
    check(
      'an app that does not answer yields a timeout, not a hang',
      silent.out.includes('timed out after 2s') && elapsed < 20_000,
      `${elapsed} ms · ${silent.out}`,
    );
    check('and the run ends with an error code', silent.code !== 0, String(silent.code));
    check(
      'and the closing line names the knobs: batch size and deadline',
      silent.out.includes('1 item(s) timed out; completion could not be verified') && silent.out.includes('--batch-size (now 50)') && silent.out.includes('--timeout (now 2s)'),
      silent.out,
    );

    // Measured in a production setup: four batches of fifty all four ran into
    // the deadline, while the app had stored sixty of them. The script reported
    // "200 failed" and exit code 1. A timeout is not a failure if the app keeps
    // working; the fingerprint check says what is there after all.
    behavior = 'slow';
    received.length = 0;
    const slow = await run(['--source', 'jira', dir, '--yes', '--timeout', '1']);
    check(
      'an item the app stored after the client timeout counts as skipped',
      slow.out.includes('1 skipped, 0 failed') && slow.out.includes('1 item(s) had timed out on the client but were stored by the app'),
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
    check(
      'and prints a summary with what has not been sent yet',
      after.out.includes('Interrupted in') && after.out.includes('not sent') && after.out.includes('Rerun the same command'),
      after.out,
    );
    check('and sends nothing after that', received.length === 1, JSON.stringify(received.map((i) => i.id)));
    behavior = 'ok';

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
      skipped += 1;
      console.log('  – skipped: no mkfifo, so the stream test cannot block');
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
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/* ---------------- runner ---------------- */

testUnits();
testIngestItems();
await testDocsExamples();
await testUploadScript();
testResumeAndReplace();
testRecency();
testFtsRepair();
testCitationsPerPage();
testPageHarvest();
testRendererTerminates();
await testCrawlSectionMoved();
await testOldEnvNames();
await testKeepAlive();
await testConfigValidation();
await testProtocolDiscovery();
await testStreamDeadline();
await testOpenAiStream();
await testConfigSplit();
await testHostOverrides();
testSourceFilter();
testTranslations();
await testAnswerLanguage();
testFtsQuery();
await testReview(check);
await testUploadPerformance(check);
await testUploadProgress(check);
await testContext(check);
await testEdgeCases(check);
await testDeepFixes(check);
suite('MCP');
await testMcp(check);
await testAppWiring(check);
suite('Unit — scripts/upload.js');
await testUnitScript(check);
suite('Unit — src/request.ts');
await testUnitRequest(check);
suite('Unit — core logic');
await testUnitCore(check);
suite('Unit — core logic, round two');
await testUnitCore2(check);
suite('Ollama protocol');
await testOllamaProtocol(check);
suite('Answer path — queues, first token, preload, SSE frames');
await testAnswerModel(check);
suite('Audit — ingest pipeline');
await testAuditIngest(check);
suite('Unit — ingest CPU work: detection, extraction, worker pool, batching');
await testUnitIngest(check);
suite('Audit — store');
await testAuditStore(check);
await testVectorSearch(check);
suite('Storage — write side, FTS and WAL');
await testStorage(check);
suite('Audit — frontend');
await testAuditFrontend(check);
suite('Audit — MCP contract');
await testAuditMcp(check);
suite('Unit — frontend');
await testUnitFrontend(check);
suite('Unit — sanitizer (headless Chrome)');
await testUnitSanitize(check, () => { skipped += 1; });

console.log(`\n${passed} passed, ${failed} failed${skipped ? `, ${skipped} skipped` : ''}`);
process.exit(failed === 0 ? 0 : 1);
