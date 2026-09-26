/**
 * The content pipeline as it is really used: an item that is pushed to
 * `POST /api/upload/<source>`, wrapped by `itemAsDocument`, extracted, chunked.
 *
 * Every check here covers a bug that an audit found and that only shows on that
 * path — the older extraction tests all feed `extractPage` a hand-written page
 * with a `<body>` around it, and precisely the wrapper that uploading adds is
 * what switched three filters off.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AppConfig } from '../src/config.js';
import { chunkPage, splitOversized } from '../src/chunk.js';
import { extractPage, fenceCode, type Block } from '../src/extract.js';
import { itemAsDocument, type UploadItem } from '../src/upload.js';
import { renderMarkdown } from '../public/markdown.js';
import { checkedTest } from './helpers.mjs';

const CHUNK = { chunk: { targetChars: 1400, overlapChars: 200, minChars: 120 } } as unknown as AppConfig;

/** An item exactly as `readItems` hands it to the ingest path. */
const item = (extra: Partial<UploadItem> & Pick<UploadItem, 'id' | 'url' | 'body'>): UploadItem => ({
  format: 'text',
  lastUpdated: null,
  detectedFormat: false,
  ...extra,
});

const block = (text: string, extra: Partial<Block> = {}): Block =>
  ({ text, headingPath: ['Title'], anchor: null, ...extra });

test('Extraction and chunking on the upload path', async (t) => {

  /* ================= extract.ts — site furniture on the upload path ================= */

  await t.test('upload: a banner and a related-pages aside yield no chunk of their own', () => {
    // The most expensive bug of this project, back through the front door.
    // `itemAsDocument` wraps every body in `<main>`, so `<main>` is also the
    // root, so `parents('article,main').length === 0` was never true and
    // `header`, `aside` and `[role="banner"]` were never removed. Uploading is
    // the only way content enters the app, so this landed on every page.
    // Measured with this item: three chunks, two of them pure furniture.
    const page = extractPage('https://x.test/g', itemAsDocument(item({
      id: 'g',
      url: 'https://x.test/g',
      format: 'html',
      title: 'Getting started',
      body:
        '<div role="banner">Acme Wiki Spaces People Calendars Create</div>' +
        '<aside class="related"><h4>Related pages</h4><ul><li>Plugins</li><li>Themes</li></ul></aside>' +
        '<h2 id="s">Getting started</h2>' +
        '<p>Install the server and then configure the plugins you need.</p>',
    })));
    const chunks = chunkPage(page, CHUNK);
    const show = () => JSON.stringify(chunks.map((c) => c.text));
    assert(!chunks.some((c) => c.text.includes('Acme Wiki')), show());
    assert(!chunks.some((c) => c.text.includes('Related pages')), show());
    assert(!chunks.some((c) => c.text.includes('Themes')), show());
    assert(chunks.some((c) => c.text.includes('Install the server')), show());
  });

  await t.test('upload: an <aside> inside a nested <article> is still kept', () => {
    // The split between CHROME_ALWAYS and CHROME_OUTSIDE_CONTENT has to stay:
    // on a documentation site an `<aside>` is a tip or a warning and belongs in
    // the index. A content container *inside* the root marks that depth.
    const page = extractPage('https://x.test/tip', itemAsDocument(item({
      id: 'tip',
      url: 'https://x.test/tip',
      format: 'html',
      body: '<article><h1>Heading</h1><aside class="tip"><p>Note: plugins require version 2 or higher.</p></aside></article>',
    })));
    assert(page.blocks.some((b) => b.text.includes('require version 2')), JSON.stringify(page.blocks));
  });

  /* ================= extract.ts — the declared title ================= */

  await t.test('upload: the declared title beats the first <h1> of the body', () => {
    // `itemAsDocument` puts the declared title in `<title>`, but the chain read
    // `h1` first. Every ticket of a Jira source therefore got the page title
    // "Description" — in the citation list, in the FTS title column and in the
    // embedding prefix.
    const page = extractPage('https://x.test/PROJ-124', itemAsDocument(item({
      id: 'PROJ-124',
      url: 'https://x.test/PROJ-124',
      format: 'html',
      title: 'PROJ-124 Export breaks',
      body: '<h1>Description</h1><p>The CSV export stops at the first semicolon in a field.</p>',
    })));
    assert.equal(page.title, 'PROJ-124 Export breaks');
  });

  await t.test('extract: without a declared title the first <h1> still wins', () => {
    const page = extractPage('https://x.test/h1', itemAsDocument(item({
      id: 'h1',
      url: 'https://x.test/h1',
      format: 'html',
      body: '<h1>Requesting leave</h1><p>Leave is requested through the portal.</p>',
    })));
    assert.equal(page.title, 'Requesting leave');
  });

  /* ================= extract.ts — a link inside a heading ================= */

  await t.test('extract: a link in a heading does not end up in the heading text', () => {
    // Link rewriting ran before the walk, so `squash($el.text())` on
    // `<h2><a href="/elsewhere">Requirements</a></h2>` gave
    // "[Requirements](https://x.test/elsewhere)": full URL tokens in the FTS
    // heading column at weight 2.0 and in the embedding prefix.
    const page = extractPage('https://x.test/req', itemAsDocument(item({
      id: 'req',
      url: 'https://x.test/req',
      format: 'html',
      body: '<h2><a href="/elsewhere" id="nav-link-42">Requirements</a></h2>' +
        '<p>Node 24 or newer is a hard requirement, and that is not a recommendation.</p>',
    })));
    const chunk = chunkPage(page, CHUNK).find((c) => c.text.includes('Node 24'))!;
    assert(chunk, 'the section under the heading disappeared');
    assert.equal(chunk.heading, 'Requirements');
    assert(!chunk.heading.includes('http'), chunk.heading);
  });

  await t.test('extract: a heading takes no deeplink from a link inside it', () => {
    const page = extractPage('https://x.test/req', itemAsDocument(item({
      id: 'req',
      url: 'https://x.test/req',
      format: 'html',
      body: '<h2><a href="/elsewhere" id="nav-link-42">Requirements</a></h2>' +
        '<p>Node 24 or newer is a hard requirement, and that is not a recommendation.</p>',
    })));
    const chunk = chunkPage(page, CHUNK).find((c) => c.text.includes('Node 24'))!;
    assert(!chunk.anchorUrl.includes('nav-link-42'), chunk.anchorUrl);
  });

  await t.test('extract: an empty <span id> inside a heading is still the deeplink', () => {
    // Confluence renders its heading anchors that way; that one has to keep
    // working, otherwise the citation lands on the top of the page.
    const page = extractPage('https://x.test/conf', itemAsDocument(item({
      id: 'conf',
      url: 'https://x.test/conf',
      format: 'html',
      body: '<h2><span id="Manual-Requirements">Requirements</span></h2>' +
        '<p>Node 24 or newer is a hard requirement, and that is not a recommendation.</p>',
    })));
    const chunk = chunkPage(page, CHUNK).find((c) => c.text.includes('Node 24'))!;
    assert.equal(chunk.anchorUrl, 'https://x.test/conf#Manual-Requirements');
  });

  /* ================= chunk.ts — the leading metadata block ================= */

  await t.test('chunk: the block above the first heading survives the noise floor', () => {
    // A block above the first heading has `heading === ''` by construction and
    // `mergeTinyChunks` only merges backwards, so it could never be rescued.
    // For a Jira export that is precisely the key and the status: in neither
    // FTS nor any vector.
    const page = extractPage('https://x.test/PROJ-123', itemAsDocument(item({
      id: 'PROJ-123',
      url: 'https://x.test/PROJ-123',
      format: 'markdown',
      title: 'PROJ-123 Export breaks',
      body: 'Key: PROJ-123\nStatus: Closed\n\n## Description\n\n' +
        'The CSV export stops at the first semicolon in a field, and that happens on nearly every export.',
    })));
    const chunks = chunkPage(page, CHUNK);
    const show = () => JSON.stringify(chunks.map((c) => c.text));
    assert(chunks.some((c) => c.text.includes('Status: Closed')), show());
    assert(chunks.some((c) => c.text.includes('Key: PROJ-123')), show());
  });

  /* ================= chunk.ts — a long run of backticks ================= */

  await t.test('fenceCode: the fence stays short enough to split on', () => {
    // A run of 700 backticks made the fence 701 long, and then
    // `splitOversized` computed size = max(2, 1400 - 1402 - 2) = 2: measured
    // 25,351 pieces and 200 chunks for one page.
    const fenced = fenceCode(`a${'`'.repeat(700)}b`);
    const fence = /^(`+)\n/.exec(fenced)![1]!;
    assert(fence.length <= 16, `fence is ${fence.length} long`);
    const inner = fenced.slice(fence.length + 1, -(fence.length + 1));
    for (const match of inner.matchAll(/`+/g)) {
      assert(match[0].length < fence.length, `run of ${match[0].length} inside a fence of ${fence.length}`);
    }
  });

  await t.test('splitOversized: a long run of backticks does not collapse the split', () => {
    const code = `const a = 1;\n${'`'.repeat(700)}\nconst b = 2;\n${'y'.repeat(2000)}`;
    const pieces = splitOversized(block(fenceCode(code), { code: true }), 1400);
    assert(pieces.length <= 6, `${pieces.length} pieces`);
    const together = pieces.map((p) => p.text.replace(/^`+\n|\n`+$/g, '')).join('\n');
    assert(together.includes('const a = 1;'), together.slice(0, 80));
    assert(together.includes('const b = 2;'), together.slice(0, 80));
  });

  /* ================= chunk.ts — the pieces have to concatenate back ================= */

  await t.test('splitOversized: the pieces concatenate back to the input', () => {
    // `.trim()` ate the newline that every unit ends with. Benign only because
    // `flush()` rejoins with '\n' — and that is a coincidence, not a design.
    const text = Array.from({ length: 40 }, (_, i) => `Line number ${i} with some text too.`).join('\n');
    const pieces = splitOversized(block(text), 200);
    assert(pieces.length > 1);
    assert.equal(pieces.map((p) => p.text).join(''), text);
  });

  await t.test('splitOversized: a table concatenates back minus the repeated header', () => {
    const rows = Array.from({ length: 40 }, (_, i) => `| row${i} | value${i} | third${i} |`).join('\n');
    const header = '| Name | Value | Third |\n| --- | --- | --- |\n';
    const pieces = splitOversized(block(`${header}${rows}`), 300);
    assert(pieces.length > 1);
    for (const piece of pieces) {
      assert(piece.text.startsWith(header), piece.text.slice(0, 60));
      assert(piece.text.length <= 300, String(piece.text.length));
    }
    assert.equal(pieces.map((p) => p.text.slice(header.length)).join(''), rows);
  });

  /* ================= markdown.js — an unclosed fence ================= */

  await t.test('renderMarkdown: an unclosed ``` does not swallow the later headings', () => {
    // One stray fence in a Jira comment cost every section below it its heading
    // and its deeplink — silently, because the text itself was still there.
    const html = renderMarkdown(
      '```\nnpm test\n\n## Requirements\n\nNode 24 or newer.\n\n## Installation\n\nRun the installer.',
      0,
    );
    assert(html.includes('<h3>Requirements</h3>'), html);
    assert(html.includes('<h3>Installation</h3>'), html);
  });

  await t.test('renderMarkdown: a closed ``` is still a code block', () => {
    const html = renderMarkdown('```\nnpm test\n```\n\n## Requirements\n\nNode 24 or newer.', 0);
    assert(html.includes('<pre><code>npm test</code></pre>'), html);
    assert(html.includes('<h3>Requirements</h3>'), html);
  });

  await t.test('upload: a stray fence in a markdown item keeps the sections apart', () => {
    const page = extractPage('https://x.test/stray', itemAsDocument(item({
      id: 'stray',
      url: 'https://x.test/stray',
      format: 'markdown',
      title: 'PROJ-200',
      body: '## Comment\n\n```\nHe pasted a fence and forgot to close it.\n\n## Resolution\n\n' +
        'The field separator is configurable since release 4.2, and that closes this ticket.',
    })));
    const chunk = chunkPage(page, CHUNK).find((c) => c.text.includes('field separator'))!;
    assert(chunk, 'the resolution section disappeared');
    assert(chunk.heading.endsWith('Resolution'), chunk.heading);
  });

  /* ================= markdown.js — emphasis eats identifiers ================= */

  await t.test('renderMarkdown: __init__ stays an identifier and does not become <strong>', () => {
    // `__init__` is indistinguishable from `__bold__`, so the underscore form
    // of strong emphasis goes: the model writes `**`, and an export writes
    // identifiers. Losing the BM25 token `__init__` is the more expensive one.
    const html = renderMarkdown('Call __init__ on the object.', 0);
    assert(!html.includes('<strong>'), html);
    assert(html.includes('__init__'), html);
  });

  await t.test('renderMarkdown: **bold** and _italic_ keep working', () => {
    assert(renderMarkdown('This is **bold** text.', 0).includes('<strong>bold</strong>'));
    assert(renderMarkdown('This is _italic_ text.', 0).includes('<em>italic</em>'));
  });

  /* ================= markdown.js — a setext heading ================= */

  await t.test('renderMarkdown: an underlined heading becomes a heading', () => {
    const html = renderMarkdown('Installation\n---\nRun the installer.', 0);
    assert(html.includes('<h3>Installation</h3>'), html);
    assert(!html.includes('---'), html);
    assert(html.includes('Run the installer.'), html);
  });

  await t.test('renderMarkdown: an underlined heading with = becomes a heading too', () => {
    const html = renderMarkdown('Installation\n===\nRun the installer.', 0);
    assert(html.includes('<h2>Installation</h2>'), html);
  });

  await t.test('renderMarkdown: a lone --- after a blank line stays a rule', () => {
    assert(renderMarkdown('Text.\n\n---\n\nMore text.', 0).includes('<hr />'));
  });

  await t.test('upload: an underlined heading is a section boundary in the chunks', () => {
    const page = extractPage('https://x.test/setext', itemAsDocument(item({
      id: 'setext',
      url: 'https://x.test/setext',
      format: 'markdown',
      title: 'Manual',
      body: 'Installation\n---\nRun the installer and accept the licence agreement before you continue.\n\n' +
        'Configuration\n---\nEdit the configuration file and restart the service afterwards, that is all.',
    })));
    const chunk = chunkPage(page, CHUNK).find((c) => c.text.includes('Run the installer'))!;
    assert(chunk, 'the installation section disappeared');
    assert(chunk.heading.endsWith('Installation'), chunk.heading);
  });
});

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
checkedTest('What is left of a page', async (check) => {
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
});
