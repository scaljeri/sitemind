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
import { anchorUrl, chunkPage, splitOversized } from '../src/chunk.js';
import { cellSpans, extractPage, fenceCode, type Block } from '../src/extract.js';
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
  await t.test('a one-character answer survives under its heading without indexing empty list markers', () => {
    const url = 'https://x.test/settings';
    const html = itemAsDocument(item({ id: 's', url, format: 'html', body:
      '<h2>Retry count</h2><p>3</p><ul><li></li></ul><h2>Transport</h2><p>HTTP</p>' }));
    assert.deepEqual(chunkPage(extractPage(url, html), CHUNK).map(c => [c.heading, c.text]),
      [['Retry count', '3'], ['Transport', 'HTTP']]);
  });

  await t.test('a crawled HTML document resolves stored links against its first declared base', () => {
    const url = 'https://x.test/docs/index.html';
    for (const [base, expected] of [['../manual/v2/', '/manual/v2/install'], ['http://[', '/docs/install']] as const) {
      const body = `<html><head><base href="${base}"><base href="/ignored/"></head>` +
        '<body><main><p>Read <a href="install">Installation</a>.</p></main></body></html>';
      const page = extractPage(url, itemAsDocument(item({ id: 'd', url, format: 'html', body })));
      assert.equal(page.blocks[0]?.text, `Read [Installation](https://x.test${expected}).`);
      assert.equal(page.url, url);
    }
  });

  await t.test('a fragment on another base document is a link, not a local anchor', () => {
    const url = 'https://x.test/manual';
    const links = '<p>See <a href="#install">installation</a>.</p>';
    assert.equal(extractPage(url, `<base href="/reference">${links}`).blocks[0]?.text,
      'See [installation](https://x.test/reference#install).');
    assert.equal(extractPage(url, links).blocks[0]?.text, 'See installation.');
  });

  /* ================= extract.ts — site furniture on the upload path ================= */

  await t.test('upload: with stripTopLevelChrome off, a top-level header and aside are kept as content', () => {
    // Some exports put an intro in <header> and a tip in <aside> at the top
    // level; stripped by default, they vanished with no way to keep them. The
    // setting is that way — and it stays on by default, see the next test.
    const html = itemAsDocument(item({
      id: 'h', url: 'https://x.test/h', format: 'html', title: 'Intro',
      body: '<header><p>This intro explains the whole page in one paragraph.</p></header>' +
        '<aside><p>Tip: restart the server after changing the plugin list.</p></aside>' +
        '<h2 id="s">Body</h2><p>The body of the page with enough words to count.</p>',
    }));
    const text = (strip: boolean) => extractPage('https://x.test/h', html, { stripTopLevelChrome: strip })
      .blocks.map((b) => b.text).join('\n');
    assert.match(text(false), /This intro explains/);
    assert.match(text(false), /Tip: restart the server/);
    assert.doesNotMatch(text(true), /This intro explains/);
    assert.doesNotMatch(text(true), /Tip: restart the server/);
    // `nav` and `footer` go regardless: CHROME_ALWAYS is not this setting.
    const nav = itemAsDocument(item({ id: 'n', url: 'https://x.test/n', format: 'html', title: 'N',
      body: '<nav>Home Docs Blog</nav><p>Real content that stays in the page.</p>' }));
    assert.doesNotMatch(extractPage('https://x.test/n', nav, { stripTopLevelChrome: false })
      .blocks.map((b) => b.text).join(' '), /Home Docs Blog/);
  });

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

  await t.test('upload: a <title> or og:title in an html body neither beats the declared title nor lands in a chunk', () => {
    // Document-wide, `$('title').text()` glued the body's own `<title>` onto the
    // declared one, and a body `og:title` beat the declaration outright; the
    // `<title>` element itself stayed in the body and became chunk text.
    for (const body of [
      '<title>Inner Title</title><p>Body with an inner title element and enough text to keep.</p>',
      '<html><head><meta property="og:title" content="Inner Title"><title>Inner Title</title></head>' +
        '<body><p>Body with an og title and an inner title and enough text.</p></body></html>',
    ]) {
      const page = extractPage('https://x.test/t', itemAsDocument(item({
        id: 't', url: 'https://x.test/t', format: 'html', title: 'Declared Title', body,
      })));
      assert.equal(page.title, 'Declared Title');
      const chunks = chunkPage(page, CHUNK);
      assert(chunks.length > 0);
      assert(chunks.every((c) => !c.text.includes('Inner Title')), JSON.stringify(chunks.map((c) => c.text)));
    }
  });

  await t.test('upload: an html body with its own <main> keeps every section', () => {
    // The wrapper `<main>` plus the body's own made two, so `main` was no
    // candidate, the lone `<article>` became the root, and the Comments
    // section beside it was dropped without a word.
    const filler = 'articletext '.repeat(60);
    const page = extractPage('https://x.test/nm', itemAsDocument(item({
      id: 'nm', url: 'https://x.test/nm', format: 'html', title: 'Declared',
      body: `<main><article><h2>Article</h2><p>${filler}</p></article>` +
        '<section><h2>Comments</h2><p>COMMENTSECTIONUNIQUE is a real comment on this page.</p></section></main>',
    })));
    const chunks = chunkPage(page, CHUNK);
    assert(chunks.some((c) => c.text.includes('COMMENTSECTIONUNIQUE') && c.heading === 'Comments'),
      JSON.stringify(chunks.map((c) => [c.heading, c.text.slice(0, 40)])));
  });

  await t.test('upload: a lone <article> with most of the text does not drop the content beside it', () => {
    // On a scraped page the root heuristic may pick a lone `<article>` that
    // holds more than half the text. On the upload path the wrapper `<main>`
    // is the first candidate and holds all of it, so it wins and the sibling
    // content stays: the whole body is the item.
    const filler = 'inarticle '.repeat(80);
    const page = extractPage('https://x.test/oa', itemAsDocument(item({
      id: 'oa', url: 'https://x.test/oa', format: 'html', title: 'Declared',
      body: `<article><h2>A</h2><p>${filler}</p></article>` +
        '<h2>Outside</h2><p>OUTSIDEUNIQUE text that sits outside the article element but is real content.</p>',
    })));
    const chunks = chunkPage(page, CHUNK);
    assert(chunks.some((c) => c.text.includes('OUTSIDEUNIQUE') && c.heading === 'Outside'),
      JSON.stringify(chunks.map((c) => [c.heading, c.text.slice(0, 40)])));
  });

  /* ================= markdown on the upload path ================= */

  const markdownPage = (body: string, title?: string) => extractPage('https://x.test/md', itemAsDocument(item({
    id: 'md', url: 'https://x.test/md', format: 'markdown', body, ...(title ? { title } : {}),
  })));

  await t.test('upload: `# Title` becomes the page title of a markdown item without a title', () => {
    // The UI renders `#` as `<h2>`, and the upload path used the same
    // renderer: an untitled item never had an `<h1>` for `extractPage` to find.
    const page = markdownPage('# Leave policy\n\n## Requesting\n\nRequest leave through the portal at least a week ahead.');
    assert.equal(page.title, 'Leave policy');
  });

  await t.test('upload: ##### and ###### stay two heading levels', () => {
    // Clamped to `h6`, the level-6 heading replaced its level-5 parent in the
    // heading path instead of nesting under it.
    const page = markdownPage('##### Parent\n\nParent text that is long enough to be kept.\n\n###### Child\n\nChild text that is long enough to be kept as well.');
    const child = page.blocks.find((b) => b.text.startsWith('Child text'))!;
    assert.deepEqual(child.headingPath.filter(Boolean), ['Parent', 'Child']);
  });

  await t.test('upload: an escaped pipe stays inside its table cell', () => {
    // Splitting on every `|` made `a \| b` two cells and shifted each column
    // after it under the wrong header.
    const page = markdownPage('| Command | Effect |\n| --- | --- |\n| `ls \\| wc -l` | counts the entries |');
    const table = page.blocks.find((b) => b.text.startsWith('| Command'))!.text;
    assert.equal(table.split('\n')[2], '| ls \\| wc -l | counts the entries |');
  });

  await t.test('upload: inline HTML and entities in a markdown item become text, not literal markup', () => {
    // `<br>` in a table cell is the common way to break a line there; escaped,
    // it stood as "<br>" in the chunk, in FTS and in the embedding, and
    // `&amp;` stayed "&amp;".
    const page = markdownPage('## Status\n\n| Step | State |\n| --- | --- |\n| Build | Done<br>Tested |\n\n' +
      'Tom &amp; Jerry wrote <b>this</b> &copy; 2026.');
    const text = page.blocks.map((b) => b.text).join('\n');
    assert(text.includes('| Build | Done Tested |'), text);
    assert(text.includes('Tom & Jerry wrote this © 2026.'), text);
    assert(!/<br>|<b>|&amp;/.test(text), text);
    // A block tag stays text: it cannot restructure the item.
    assert(markdownPage('A <div> in prose stays visible as text here.').blocks[0]!.text.includes('<div>'));
  });

  await t.test('renderMarkdown: the UI rendering of model output is unchanged by the upload option', () => {
    // The upload differences are behind `{ upload: true }`; model output still
    // gets escaped HTML, `#` as h2 and the plain pipe split.
    assert.equal(renderMarkdown('# A'), '<h2>A</h2>');
    assert.equal(renderMarkdown('###### A'), '<h6>A</h6>');
    assert.equal(renderMarkdown('a<br>b &amp; c'), '<p>a&lt;br&gt;b &amp;amp; c</p>');
    assert.equal(renderMarkdown('| a \\| b |\n| - |'), '<table><thead><tr><th>a \\</th><th>b</th></tr></thead><tbody></tbody></table>');
    assert.equal(renderMarkdown('# A', 0, { upload: true }), '<h1>A</h1>');
  });

  /* ================= chunk.ts — deeplinks and the overlap ================= */

  await t.test('chunk: a url that has a fragment gets the anchor instead of a second #', () => {
    assert.equal(anchorUrl('https://x.test/p#top', 'req'), 'https://x.test/p#req');
    assert.equal(anchorUrl('https://x.test/p', 'req'), 'https://x.test/p#req');
    assert.equal(anchorUrl('https://x.test/p#top', null), 'https://x.test/p#top');
    const page = extractPage('https://x.test/p#top', itemAsDocument(item({
      id: 'f', url: 'https://x.test/p#top', format: 'html',
      body: '<h2 id="req">Requirements</h2><p>Node 24 or newer is required to run the app.</p>',
    })));
    assert.equal(chunkPage(page, CHUNK)[0]!.anchorUrl, 'https://x.test/p#req');
  });

  await t.test('chunk: a heading id from HTML is percent-encoded in the deeplink', () => {
    // Stored raw it was `#a b"<x>`: a space and markup inside a link.
    assert.equal(anchorUrl('https://x.test/p', 'a b"<x>'), 'https://x.test/p#a%20b%22%3Cx%3E');
    assert.equal(anchorUrl('https://x.test/p', 'comment-88530'), 'https://x.test/p#comment-88530');
    assert.equal(anchorUrl('https://x.test/p', 'a:b/c?d=e'), 'https://x.test/p#a:b/c?d=e');
    const page = extractPage('https://x.test/p', itemAsDocument(item({
      id: 'e', url: 'https://x.test/p', format: 'html',
      body: '<h2 id=\'a b"<x>\'>Odd</h2><p>A heading id with a space and markup characters in it.</p>',
    })));
    assert.equal(chunkPage(page, CHUNK)[0]!.anchorUrl, 'https://x.test/p#a%20b%22%3Cx%3E');
  });

  await t.test('chunk: the carried overlap counts toward targetChars', () => {
    // Small blocks, then one block close to the limit: the overlap tail was put
    // in front of it whole, and such a chunk came out at 1604 for 1400. Now the
    // oldest part of the overlap goes, and what fits stays.
    const cfg = { chunk: { targetChars: 1400, overlapChars: 200, minChars: 120 } } as unknown as AppConfig;
    const blocks = [
      ...Array.from({ length: 12 }, (_, i) => block(`Sentence ${i} `.padEnd(110, 'x'))),
      block('y'.repeat(1250)),
      block('z'.repeat(900)),
    ];
    const chunks = chunkPage({ url: 'https://x.test/o', title: 'T', description: '', language: null, blocks }, cfg);
    assert(chunks.every((c) => c.text.length <= 1400), chunks.map((c) => c.text.length).join(','));
    // The overlap still exists where it fits.
    assert(chunks.some((c, i) => i > 0 && c.text.startsWith('Sentence')), chunks.map((c) => c.text.slice(0, 12)).join(' | '));
  });

  await t.test('chunk: a merged tail overshoots targetChars by less than minChars, never more', () => {
    // `mergeTinyChunks` appends a remainder below `minChars` to the chunk before
    // it without checking `targetChars`: a stray tail of a few words is worse
    // for retrieval than a chunk slightly over the target. That overshoot is
    // the accepted ceiling — a second tail onto the same chunk, or a tail of
    // `minChars` or more, would break it.
    const cfg = { chunk: { targetChars: 400, overlapChars: 80, minChars: 60 } } as unknown as AppConfig;
    let seed = 0x9e3779b9;
    const rand = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let r = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
      return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
    };
    const words = (n: number) => Array.from({ length: n }, () => 'w'.repeat(1 + Math.floor(rand() * 9))).join(' ');
    let overshot = 0;
    for (let doc = 0; doc < 400; doc++) {
      const blocks = Array.from({ length: 1 + Math.floor(rand() * 12) }, () =>
        block(words(1 + Math.floor(rand() * (rand() < 0.2 ? 150 : 30)))));
      const chunks = chunkPage({ url: 'https://x.test/m', title: 'T', description: '', language: null, blocks }, cfg);
      for (const c of chunks) {
        assert(c.text.length < 400 + 60, `doc ${doc}: ${chunks.map((x) => x.text.length).join(',')}`);
        if (c.text.length > 400) overshot++;
      }
    }
    // The tail merge does happen on such input; otherwise this test pins nothing.
    assert(overshot > 0, 'no chunk exceeded targetChars');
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

test('Chunking: splitting stays bounded and does not duplicate', async (t) => {
  const page = (blocks: Block[]) => ({ url: 'https://x.test/p', title: 'T', description: '', language: null, blocks });

  await t.test('splitOversized: a wide table does not blow up', () => {
    // The header was repeated before every piece, with room for rows of
    // max(40, limit - header): a 50-column header left 40 characters of data
    // per piece, and 144 KB became 3,790 chunks and 6.4 MB.
    const columns = Array.from({ length: 50 }, (_, i) => `Column number ${i} with a long name`);
    const header = `| ${columns.join(' | ')} |\n|${' --- |'.repeat(50)}\n`;
    const rows = Array.from({ length: 40 }, (_, r) => `| ${columns.map((_, c) => `v${r}.${c}`).join(' | ')} |`).join('\n');
    const input = header + rows;
    const pieces = splitOversized(block(input), 1400);
    const total = pieces.reduce((n, p) => n + p.text.length, 0);
    assert(total <= input.length * 2, `${total} characters out of ${input.length}`);
    for (const piece of pieces) assert(piece.text.length <= 1400, String(piece.text.length));
  });

  await t.test('splitOversized: a table row is not cut at a sentence end', () => {
    const rows = Array.from({ length: 30 }, (_, i) => `| row${i} | Done. Shipped in ${i}. | ok |`).join('\n');
    const header = '| Name | Note | State |\n| --- | --- | --- |\n';
    const pieces = splitOversized(block(`${header}${rows}`), 300);
    assert(pieces.length > 1);
    for (const piece of pieces) {
      assert(piece.text.startsWith(header), piece.text.slice(0, 60));
      for (const line of piece.text.slice(header.length).split('\n').filter(Boolean)) {
        assert.match(line, /^\| row\d+ \| .* \| ok \|$/, line);
      }
    }
  });

  await t.test('splitOversized: a run of blank lines in code makes no empty fence', () => {
    const code = `first()\n${'\n'.repeat(3000)}second()`;
    const pieces = splitOversized(block(fenceCode(code), { code: true }), 1400);
    for (const piece of pieces) {
      assert(piece.text.replace(/^`+\n|\n`+$/g, '').trim(), JSON.stringify(piece.text.slice(0, 20)));
    }
    const together = pieces.map((p) => p.text).join('\n');
    assert(together.includes('first()') && together.includes('second()'));
  });

  await t.test('chunk: merging a tiny last chunk does not repeat its overlap', () => {
    // The last chunk opens with the overlap carried from the one before; merged
    // back whole, the 90-character sentence stood in that chunk twice.
    const sentence = 'This ninety character sentence is carried over as overlap into the chunk that follows it.';
    const chunks = chunkPage(page([
      block('a'.repeat(700)), block('b'.repeat(600)), block(sentence), block('A short closing line here.'),
    ]), CHUNK);
    assert.equal(chunks.length, 1, JSON.stringify(chunks.map((c) => c.text.length)));
    assert.equal(chunks[0]!.text.split(sentence).length - 1, 1, chunks[0]!.text.slice(-200));
    assert(chunks[0]!.text.endsWith(`${sentence}\nA short closing line here.`));
  });
});

test('Extraction: odd but valid markup', async (t) => {
  const page = (html: string) => extractPage('https://e.test/p', html);
  const texts = (html: string) => page(html).blocks.map((b) => b.text);

  await t.test('cellSpans: spans are read the way a browser reads them', () => {
    // "", "0" and "2px" failed the whole item; rowspan "" counted as the
    // literal 0 and copied its cell into every later row of the group.
    assert.deepEqual(cellSpans('', ''), { colSpan: 1, rowSpan: 1 });
    assert.deepEqual(cellSpans('0', '0'), { colSpan: 1, rowSpan: 0 });
    assert.deepEqual(cellSpans('2px', ' 3'), { colSpan: 2, rowSpan: 3 });
    assert.deepEqual(cellSpans('x', undefined), { colSpan: 1, rowSpan: 1 });
  });

  await t.test('tables: an empty rowspan stays in its row, a long one ends with its group', () => {
    const [table] = texts(
      '<table><tr><th colspan="">A</th><th colspan="2px">B</th></tr>' +
        '<tr><td rowspan="">1</td><td>2</td><td>3</td></tr><tr><td>4</td><td>5</td><td>6</td></tr>' +
        '<tr><td rowspan="65534">7</td><td>8</td><td>9</td></tr></table>',
    );
    assert.equal(table, '| A | B | |\n| --- | --- | --- |\n| 1 | 2 | 3 |\n| 4 | 5 | 6 |\n| 7 | 8 | 9 |');
  });

  await t.test('a second <body> from parse5 is filtered like the first', () => {
    // The main walk covered both bodies, the filters only the first: furniture,
    // forms and glued <br> text in the second one reached the chunks.
    const out = texts(
      '<p>Real text</p><svg><thead><title><select><select><th><tbody><select><select>' +
        '<nav>NAVMENU</nav><form>FORMSECRET</form><footer>FOOTERTXT</footer><p>a<br>b</p>',
    ).join('\n');
    assert.doesNotMatch(out, /NAVMENU|FORMSECRET|FOOTERTXT/);
    assert.match(out, /a\nb/);
  });

  await t.test('a content root that is itself hidden still has its furniture removed', () => {
    const out = texts('<body><div id="content" aria-hidden="true"><nav>NAVMENU</nav><p>Body text that is real content here.</p></div></body>');
    assert.deepEqual(out, ['Body text that is real content here.']);
  });

  await t.test('links: whitespace and angle brackets in an href are encoded', () => {
    const [text] = texts('<main><p>See <a href="https://e.test/a b\nc>d">here</a> now.</p></main>');
    assert.equal(text, 'See [here](https://e.test/a%20bc%3Ed) now.');
  });

  await t.test('anchors: an empty id falls back to the id inside the heading', () => {
    const [first] = page('<main><h2 id=""><span id="inner">Head</span></h2><p>Paragraph text.</p></main>').blocks;
    assert.equal(first?.anchor, 'inner');
  });

  await t.test('language: an empty lang is unknown, a region is dropped and the case folded', () => {
    assert.equal(page('<html lang=""><body><p>x</p></body></html>').language, null);
    assert.equal(page('<html lang="EN-us"><body><p>x</p></body></html>').language, 'en');
  });
});
