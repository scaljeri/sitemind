/**
 * The content pipeline as it is really used: an item that is pushed to
 * `POST /api/upload/<source>`, wrapped by `itemAsDocument`, extracted, chunked.
 *
 * Every check here covers a bug that an audit found and that only shows on that
 * path — the older extraction tests all feed `extractPage` a hand-written page
 * with a `<body>` around it, and precisely the wrapper that uploading adds is
 * what switched three filters off.
 */
import assert from 'node:assert/strict';
import type { AppConfig } from '../src/config.js';
import { chunkPage, splitOversized } from '../src/chunk.js';
import { extractPage, fenceCode, type Block } from '../src/extract.js';
import { itemAsDocument, type UploadItem } from '../src/upload.js';
import { renderMarkdown } from '../public/markdown.js';
import { type Check, runner } from './harness.mjs';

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

export async function testAuditIngest(check: Check): Promise<void> {
  const run = runner(check);

  /* ================= extract.ts — site furniture on the upload path ================= */

  await run('upload: a banner and a related-pages aside yield no chunk of their own', () => {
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

  await run('upload: an <aside> inside a nested <article> is still kept', () => {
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

  await run('upload: the declared title beats the first <h1> of the body', () => {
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

  await run('extract: without a declared title the first <h1> still wins', () => {
    const page = extractPage('https://x.test/h1', itemAsDocument(item({
      id: 'h1',
      url: 'https://x.test/h1',
      format: 'html',
      body: '<h1>Requesting leave</h1><p>Leave is requested through the portal.</p>',
    })));
    assert.equal(page.title, 'Requesting leave');
  });

  /* ================= extract.ts — a link inside a heading ================= */

  await run('extract: a link in a heading does not end up in the heading text', () => {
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

  await run('extract: a heading takes no deeplink from a link inside it', () => {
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

  await run('extract: an empty <span id> inside a heading is still the deeplink', () => {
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

  await run('chunk: the block above the first heading survives the noise floor', () => {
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

  await run('fenceCode: the fence stays short enough to split on', () => {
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

  await run('splitOversized: a long run of backticks does not collapse the split', () => {
    const code = `const a = 1;\n${'`'.repeat(700)}\nconst b = 2;\n${'y'.repeat(2000)}`;
    const pieces = splitOversized(block(fenceCode(code), { code: true }), 1400);
    assert(pieces.length <= 6, `${pieces.length} pieces`);
    const together = pieces.map((p) => p.text.replace(/^`+\n|\n`+$/g, '')).join('\n');
    assert(together.includes('const a = 1;'), together.slice(0, 80));
    assert(together.includes('const b = 2;'), together.slice(0, 80));
  });

  /* ================= chunk.ts — the pieces have to concatenate back ================= */

  await run('splitOversized: the pieces concatenate back to the input', () => {
    // `.trim()` ate the newline that every unit ends with. Benign only because
    // `flush()` rejoins with '\n' — and that is a coincidence, not a design.
    const text = Array.from({ length: 40 }, (_, i) => `Line number ${i} with some text too.`).join('\n');
    const pieces = splitOversized(block(text), 200);
    assert(pieces.length > 1);
    assert.equal(pieces.map((p) => p.text).join(''), text);
  });

  await run('splitOversized: a table concatenates back minus the repeated header', () => {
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

  await run('renderMarkdown: an unclosed ``` does not swallow the later headings', () => {
    // One stray fence in a Jira comment cost every section below it its heading
    // and its deeplink — silently, because the text itself was still there.
    const html = renderMarkdown(
      '```\nnpm test\n\n## Requirements\n\nNode 24 or newer.\n\n## Installation\n\nRun the installer.',
      0,
    );
    assert(html.includes('<h3>Requirements</h3>'), html);
    assert(html.includes('<h3>Installation</h3>'), html);
  });

  await run('renderMarkdown: a closed ``` is still a code block', () => {
    const html = renderMarkdown('```\nnpm test\n```\n\n## Requirements\n\nNode 24 or newer.', 0);
    assert(html.includes('<pre><code>npm test</code></pre>'), html);
    assert(html.includes('<h3>Requirements</h3>'), html);
  });

  await run('upload: a stray fence in a markdown item keeps the sections apart', () => {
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

  await run('renderMarkdown: __init__ stays an identifier and does not become <strong>', () => {
    // `__init__` is indistinguishable from `__bold__`, so the underscore form
    // of strong emphasis goes: the model writes `**`, and an export writes
    // identifiers. Losing the BM25 token `__init__` is the more expensive one.
    const html = renderMarkdown('Call __init__ on the object.', 0);
    assert(!html.includes('<strong>'), html);
    assert(html.includes('__init__'), html);
  });

  await run('renderMarkdown: **bold** and _italic_ keep working', () => {
    assert(renderMarkdown('This is **bold** text.', 0).includes('<strong>bold</strong>'));
    assert(renderMarkdown('This is _italic_ text.', 0).includes('<em>italic</em>'));
  });

  /* ================= markdown.js — a setext heading ================= */

  await run('renderMarkdown: an underlined heading becomes a heading', () => {
    const html = renderMarkdown('Installation\n---\nRun the installer.', 0);
    assert(html.includes('<h3>Installation</h3>'), html);
    assert(!html.includes('---'), html);
    assert(html.includes('Run the installer.'), html);
  });

  await run('renderMarkdown: an underlined heading with = becomes a heading too', () => {
    const html = renderMarkdown('Installation\n===\nRun the installer.', 0);
    assert(html.includes('<h2>Installation</h2>'), html);
  });

  await run('renderMarkdown: a lone --- after a blank line stays a rule', () => {
    assert(renderMarkdown('Text.\n\n---\n\nMore text.', 0).includes('<hr />'));
  });

  await run('upload: an underlined heading is a section boundary in the chunks', () => {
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
}
