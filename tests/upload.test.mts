/**
 * The item format in `src/upload.ts`, and the examples in `docs/` that use it.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { extractPage } from '../src/extract.js';
import { chunkPage } from '../src/chunk.js';
import { readItems, itemAsDocument, textAsHtml, detectFormat } from '../src/upload.js';
import { checkedTest, baseConfig } from './helpers.mjs';

/**
 * The item format of the upload API. The pitfalls are not in the reading but in
 * what can go wrong silently: a relative `url` yields a source link that points
 * at SiteMind itself, two items with the same `url` overwrite each other in the
 * store, and plain text without block boundaries glues its lines together —
 * after which the BM25 token you are looking for no longer exists.
 */
checkedTest('Item format of the push path', async (check) => {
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
});

/**
 * Every JSON example in `docs/` has to be a valid item.
 *
 * Documentation that nobody runs ages silently: rename a field, add a
 * requirement, and the examples somebody starts with no longer hold. This is
 * the cheapest guard against that — it reads the code blocks from the files
 * themselves, so a new example falls under it automatically.
 */
checkedTest('Examples in docs/', async (check) => {
  const cfgForDocs = await baseConfig();

  // The shipped help explains the item format too, to anyone who asks the app.
  const files = ['README.md', 'JIRA.md', 'CONFLUENCE.md', 'HTML.md', 'PLAINTEXT.md', '../help/sitemind.md'];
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

  check('there are examples in docs/ and help/', seen >= 6, `${seen} found`);
});

test('lastUpdated: the uploader and the app read every date the same way', async () => {
  // The script carries a copy of `parseIsoDate`, because it imports nothing
  // from src/. The two differed at the edges (a lowercase `t`, a decimal comma,
  // `+0200`): the script read local time or NaN where the app read UTC, and
  // the fingerprint check then called the item changed on every run.
  const { parseLastUpdated } = await import('../scripts/upload.js');
  const { parseIsoDate } = await import('../src/upload.js');
  const cases = [
    '2026-09-01', '2026-09-01T10:00', '2026-09-01T10:00:00', '2026-09-01t10:00:00', '2026-09-01 10:00:00',
    '2026-09-01T10:00:00.250', '2026-09-01T10:00:00,5', '2026-09-01T10:00:00.123456789',
    '2026-09-01T10:00:00Z', '2026-09-01T10:00:00z', '2026-09-01T10:00:00+02:00', '2026-09-01T10:00:00+0200',
    '2026-09-01T10:00:00+02', '2026-09-01T10:00:00-05:30', ' 2026-09-01T10:00:00Z ',
    '2026-02-31', '2026-13-01', '2026-09-01T24:00', '2026-09-01T10:00:00+24:00', '1', '12345', 'Sep 7',
    '+275000-01-01', '', 'not a date', '2026-01-30T23:59:59.9996Z', '0026-09-07', '0999-12-31',
  ];
  for (const text of cases) {
    assert.equal(parseLastUpdated(text), parseIsoDate(text.trim()), JSON.stringify(text));
  }
  assert.equal(parseLastUpdated(1_780_000_000_000), 1_780_000_000_000);
});

test('readItems: dates and urls at the edges', () => {
  const now = Date.UTC(2026, 10, 27);
  const read = (extra: Record<string, unknown>) =>
    readItems({ id: 'x', url: 'https://x.test/p', body: 'text', ...extra }, now);

  // A fraction rounded up to 1000 ms rolled the day over and failed the
  // calendar check: a valid date was refused.
  const late = read({ lastUpdated: '2026-01-30T23:59:59.9996Z' });
  assert.equal(late.errors.length, 0, JSON.stringify(late.errors));
  assert.equal(late.items[0]!.lastUpdated, Date.UTC(2026, 0, 30, 23, 59, 59, 999));

  // Date.UTC maps years 0–99 onto 1900–1999: "0026" became 1926.
  const early = read({ lastUpdated: '0026-09-07' });
  assert.equal(early.items.length, 0);
  assert.match(early.errors[0]!.reason, /not a readable date/);

  // `new URL()` trims; the stored url has to be the same string, or every
  // deep link carries the whitespace. A scheme of its own stays as written.
  assert.equal(read({ url: '  https://x.test/p \n' }).items[0]!.url, 'https://x.test/p');
  assert.equal(read({ url: ' obsidian://open?vault=V&file=a b ' }).items[0]!.url, 'obsidian://open?vault=V&file=a b');
});
