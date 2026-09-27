/**
 * Regression tests for the findings of the front-end audit.
 *
 * Three of the eight only exist in a browser — a specificity fight in CSS, the
 * URL parser's own idea of what a scheme is, and `inert` on a background that a
 * dialog covers. Node cannot answer any of those, and there is no jsdom in the
 * dependencies and there is not going to be: a headless Chrome runs the same
 * engine as the visitor. Without Chrome those tests skip themselves, exactly
 * like `tests/unit-sanitize.mts` — the pure half above still runs.
 *
 * The three browser fixtures start Chrome three times and not thirty: one for
 * the spacing, one for the citation `href`, and one that loads the real
 * `index.html` with the real `app.js` behind it. That last one is the only way
 * to find out whether a dialog is really modal, and it works because `app.js`
 * survives a `file://` origin — `/api/config` fails, the `catch` around it is
 * there for exactly that, and the home screen builds itself anyway.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { finishState, safeSourceHref } from '../public/view-state.js';
import { groupByPage } from '../public/citations.js';
import { checkedTest } from './helpers.mjs';

const CHROME = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
];

function findChrome(): string | null {
  const candidates = process.env.CHROME_PATH ? [process.env.CHROME_PATH] : CHROME;
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

const asset = (name: string) => fileURLToPath(new URL(`../public/${name}`, import.meta.url));

/**
 * Runs one fixture and hands back whatever it put in `<pre id="out">`.
 *
 * The fixture reports its own errors as a field instead of throwing: a page
 * that dies halfway leaves an empty `<pre>` and then the failure says "no
 * output from Chrome", which tells you nothing about which of ten cases broke.
 */
async function inChrome(chrome: string, html: string, search = ''): Promise<Record<string, unknown>> {
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-audit-'));
  try {
    const fixture = join(dir, 'fixture.html');
    writeFileSync(fixture, html);
    const { stdout } = await promisify(execFile)(chrome, [
      '--headless', '--disable-gpu', '--no-sandbox', '--virtual-time-budget=8000',
      '--allow-file-access-from-files', '--dump-dom', `file://${fixture}${search}`,
    ], { timeout: 60_000, maxBuffer: 32 * 1024 * 1024 });
    const match = /<pre id="out">([\s\S]*?)<\/pre>/.exec(stdout);
    if (!match) throw new Error(`no output from Chrome:\n${stdout.slice(0, 500)}`);
    const json = match[1]!
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
    return JSON.parse(json) as Record<string, unknown>;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * The vocabulary from `skills/page-render.md`, one of each, as direct children
 * of `.doc` — because that is the only place the spacing block reaches.
 */
const DOC_MARKUP = `<div class="doc">
<p class="eyebrow">Handbook</p>
<h1 class="title">Plugins</h1>
<p class="lede">Everything about plugins.</p>
<p>A first paragraph.</p>
<p>A second paragraph.</p>
<ul><li>One</li><li>Two</li></ul>
<ol><li>One</li></ol>
<pre><code>npm run build</code></pre>
<blockquote class="quote">Quoted verbatim.</blockquote>
<table class="kv"><tbody><tr><th>Key</th><td>Value</td></tr></tbody></table>
<h2>Second section</h2>
<p>Text under the heading.</p>
<div class="card"><h3>Card</h3><p>In a card.</p></div>
<hr class="divider">
</div>`;

function spacingFixture(): string {
  return `<!doctype html><meta charset="utf-8">
<link rel="stylesheet" href="file://${asset('style.css')}">
<link rel="stylesheet" href="file://${asset('page.css')}">
<pre id="out"></pre>
${DOC_MARKUP}
<script>
// A list and not a map: three of the children are a bare P with three
// different spacings, and keyed by tag name the last one would wipe the other
// two - the two that prove the exceptions still hold.
const out = [...document.querySelector('.doc').children].map((el) =>
  [el.tagName + (el.className ? '.' + el.className.split(' ')[0] : ''), getComputedStyle(el).marginTop]);
document.getElementById('out').textContent = JSON.stringify({ rows: out });
</script>`;
}

/**
 * The four strings the audit measured. Every one of them passed the old regex
 * and every one of them comes out of `new URL()` as `javascript:`, because the
 * URL parser strips leading control characters and spaces and removes tabs and
 * newlines from anywhere in the string. The fixture asks the browser both
 * things at once: what the parser makes of it, and what the app does with it.
 */
const BYPASSES = [
  ' javascript:alert(1)',
  'java\tscript:alert(1)',
  'java\nscript:alert(1)',
  '\u0001javascript:alert(1)',
];

function hrefFixture(): string {
  return `<!doctype html><meta charset="utf-8"><pre id="out"></pre>
<script type="module">
import { safeSourceHref } from ${JSON.stringify(`file://${asset('view-state.js')}`)};
const out = {};
for (const url of ${JSON.stringify(BYPASSES)}) {
  let protocol = 'THREW';
  try { protocol = new URL(url).protocol; } catch {}
  // And what it actually becomes as an href, straight out of the DOM.
  const a = document.createElement('a');
  a.href = safeSourceHref(url);
  out[JSON.stringify(url)] = { protocol, safe: safeSourceHref(url), asHref: a.protocol };
}
document.getElementById('out').textContent = JSON.stringify(out);
</script>`;
}

/**
 * The real `index.html` with the real `app.js`, with the three asset paths
 * pointed at the files on disk. Nothing else is changed: the point is to test
 * the page the visitor gets, not a rebuilt copy of it.
 */
function appFixture(): string {
  let html = readFileSync(asset('index.html'), 'utf8');
  for (const name of ['style.css', 'page.css', 'app.js']) {
    html = html.replace(`"/${name}"`, `"file://${asset(name)}"`);
  }
  return `${html}
<pre id="out"></pre>
<script>
// Every API call answers HTTP 500 with an error body, before app.js loads: a
// server that answers badly, not one that is absent. The body was read as
// data — a blank statistics sheet with an unhandled rejection, and an error
// object as the config.
window.rejections = [];
window.addEventListener('unhandledrejection', (event) => window.rejections.push(String(event.reason)));
window.fetch = async () => new Response(JSON.stringify({ error: 'boom' }),
  { status: 500, headers: { 'content-type': 'application/json' } });
</script>
<script type="module">
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const $ = (sel) => document.querySelector(sel);
const escape = () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
const out = {};
try {
  // app.js is a module too and runs first; give it its turn.
  await sleep(300);

  // ---- the statistics sheet ----
  const opener = $('[data-action="stats"]');
  opener.focus();
  opener.click();
  await sleep(150);
  out.statsText = $('[data-field="stats-body"]').textContent;
  out.sheet = {
    focusInDialog: $('[role="dialog"]').contains(document.activeElement),
    headerInert: $('.topbar').inert,
    mainInert: $('main').inert,
    // Nothing behind the sheet may still be reachable with Tab.
    backgroundTabbable: [...document.querySelectorAll('.topbar button, main button, main input')]
      .filter((el) => !el.closest('[inert]')).length,
  };
  escape();
  await sleep(100);
  out.sheetClosed = {
    hidden: $('[data-field="stats"]').hidden,
    focusBackOnOpener: document.activeElement === opener,
    headerInert: $('.topbar').inert,
  };

  // ---- both dropdowns ----
  // The source picker only exists from two sources up; app.js gets those from
  // /api/config, which cannot answer here, so it is unhidden by hand.
  const menus = [
    ['langpick', '[data-field="langpick-menu"]'],
    ['sourcepick', '[data-field="sourcepick-menu"]'],
  ];
  $('[data-field="sourcepick"]').hidden = false;
  $('[data-field="sourcepick-menu"]').innerHTML =
    '<label class="sourcepick-item"><input type="checkbox" data-source="*"><span>All</span></label>';
  for (const [action, menuSelector] of menus) {
    const button = $('[data-action="' + action + '"]');
    const menu = $(menuSelector);
    button.click();
    await sleep(100);
    const open = {
      expanded: button.getAttribute('aria-expanded'),
      focusInMenu: menu.contains(document.activeElement),
      controls: button.getAttribute('aria-controls'),
      menuId: menu.id,
      haspopup: button.getAttribute('aria-haspopup'),
      role: menu.getAttribute('role'),
    };
    escape();
    await sleep(100);
    out[action] = { ...open, closed: menu.hidden, focusBackOnButton: document.activeElement === button };
  }

  // ---- the error boxes ----
  out.errors = [...document.querySelectorAll('.error')].map((el) => el.getAttribute('role'));
  out.homeMeta = $('[data-field="home-meta"]')?.textContent ?? null;
  out.rejections = window.rejections;
} catch (err) {
  out.error = err.message;
}
document.getElementById('out').textContent = JSON.stringify(out);
</script>`;
}

/** Page mode HTML with a citation chip early on, so a link exists to focus. */
const STREAMED = '<div class="doc"><h1 class="title">Plugins</h1>'
  + '<p class="lede">Everything about plugins, in one place.</p>'
  + '<p>A first paragraph with a citation.<a class="ref" href="#source-1">1</a></p>'
  + '<p>And a good deal more text after it, so that the render keeps running for '
  + 'a while and the subtree is replaced over and over.</p>'
  + '<ul><li>One</li><li>Two</li><li>Three</li></ul></div>';

/**
 * The real page again, but with `EventSource` replaced before `app.js` loads,
 * so the whole streaming path runs without a server. A classic inline script
 * runs at parse time and a module is deferred, so the stub is in place by the
 * time `app.js` gets its turn — and the probe below, also a module, runs after
 * it.
 */
function streamFixture(): string {
  let html = readFileSync(asset('index.html'), 'utf8');
  for (const name of ['style.css', 'page.css', 'app.js']) {
    html = html.replace(`"/${name}"`, `"file://${asset(name)}"`);
  }
  return `${html}
<pre id="out"></pre>
<script>
const WHOLE = ${JSON.stringify(STREAMED)};
const PIECES = [];
for (let i = 0; i < WHOLE.length; i += 12) PIECES.push(WHOLE.slice(i, i + 12));
window.EventSource = class {
  constructor() {
    this.handlers = {};
    this.closed = false;
    setTimeout(() => {
      this.emit('mode', { mode: 'page' });
      this.emit('sources', [{ n: 1, pageId: 1, url: 'https://wiki.test/a', title: 'Page A' }]);
      let index = 0;
      const timer = setInterval(() => {
        if (this.closed) return clearInterval(timer);
        if (index >= PIECES.length) { clearInterval(timer); return this.emit('done', {}); }
        this.emit('token', { text: PIECES[index++] });
      }, 60);
    }, 0);
  }
  addEventListener(type, fn) { (this.handlers[type] ||= []).push(fn); }
  emit(type, data) { for (const fn of this.handlers[type] ?? []) fn({ data: JSON.stringify(data) }); }
  close() { this.closed = true; }
};
</script>
<script type="module">
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = {};
try {
  const root = document.querySelector('[data-field="page"]');
  let ref = null;
  for (let i = 0; i < 100 && !ref; i++) { await sleep(30); ref = root.querySelector('a.ref'); }
  if (!ref) throw new Error('no citation chip appeared while streaming; search='
    + location.search + ' view=' + document.body.dataset.view
    + ' busy=' + document.body.dataset.busy + ' html=' + root.innerHTML.slice(0, 120));
  ref.focus();
  const lede = root.querySelector('.lede');
  const range = document.createRange();
  range.setStart(lede.firstChild, 0);
  range.setEnd(lede.firstChild, 10);
  const selection = getSelection();
  selection.removeAllRanges();
  selection.addRange(range);
  const read = () => ({
    busy: document.body.dataset.busy,
    active: document.activeElement.tagName,
    href: document.activeElement.getAttribute ? document.activeElement.getAttribute('href') : null,
    selection: getSelection().toString(),
    chars: root.textContent.length,
  });
  out.start = read();
  // Long enough for the 100 ms render timer to have replaced the subtree
  // several times over, and short enough to still be mid-stream.
  await sleep(700);
  out.during = read();
  for (let i = 0; i < 100 && document.body.dataset.busy === 'true'; i++) await sleep(50);
  out.after = read();
} catch (err) {
  out.error = err.message;
}
document.getElementById('out').textContent = JSON.stringify(out);
</script>`;
}

test('Frontend — view state, app.js and the page in Chrome', async (t) => {

  /* ================= pure: view-state.js ================= */

  await t.test('finishState: a server that says why is not a dropped connection', () => {
    // Asking a 3000-character question made the status region say "The
    // connection dropped" while the error box next to it correctly said the
    // question was too long. Two causes for one event, and the one a screen
    // reader hears was the invented one.
    for (const mode of ['refs', 'page']) {
      const dropped = finishState({ complete: false, hasText: true, citationCount: 3, mode });
      const reported = finishState({ complete: false, failed: true, hasText: false, citationCount: 0, mode });
      assert.equal(dropped.statusKey, 'stream.interrupted', mode);
      assert.notEqual(reported.statusKey, dropped.statusKey, mode);
    }
  });

  await t.test('finishState: without `failed` the old reading stands', () => {
    // A caller that knows nothing about the cause has to keep meaning "the
    // connection went away"; that is what a stream that stops without a word is.
    assert.equal(
      finishState({ complete: false, hasText: true, citationCount: 1, mode: 'refs' }).statusKey,
      finishState({ complete: false, failed: false, hasText: true, citationCount: 1, mode: 'refs' }).statusKey,
    );
  });

  await t.test('finishState: a clean finish is untouched by `failed`', () => {
    for (const failed of [true, false]) {
      assert.equal(finishState({ complete: true, failed, hasText: true, citationCount: 2, mode: 'page' }).statusKey, 'page.done');
      assert.equal(finishState({ complete: true, failed, hasText: false, citationCount: 0, mode: 'refs' }).statusKey, 'answer.none');
    }
  });

  await t.test('the announced number counts pages, not chunks', () => {
    // Eight passages out of three pages is three rows in the list underneath,
    // and the status said "assembled from 8 sources" above them. `finish()`
    // feeds `groupByPage(...).length`; this locks the two together.
    const citations = [1, 1, 1, 2, 2, 3, 3, 3].map((pageId, index) => ({
      number: index + 1, pageId, url: `https://wiki.test/${pageId}`, title: `Page ${pageId}`,
    }));
    const grouped = groupByPage(citations).length;
    assert.equal(citations.length, 8);
    assert.equal(grouped, 3);
    assert.equal(finishState({ complete: true, hasText: true, citationCount: grouped, mode: 'page' }).n, 3);
    // And an answer with sources still shows its footer.
    assert.equal(finishState({ complete: true, hasText: true, citationCount: grouped, mode: 'page' }).showFoot, true);
  });

  await t.test('safeSourceHref: the denylist is on the parsed scheme, not on the text', () => {
    for (const url of BYPASSES) assert.equal(safeSourceHref(url), '#', JSON.stringify(url));
    for (const url of ['javascript:alert(1)', 'JavaScript:alert(1)', 'data:text/html,<p>', 'vbscript:x', 'blob:https://x/y']) {
      assert.equal(safeSourceHref(url), '#', url);
    }
  });

  await t.test('safeSourceHref: a scheme of its own still passes, and nonsense does not', () => {
    // A second brain addresses its notes with obsidian://; shutting that out
    // would shut out the source before it is even connected.
    for (const url of ['https://wiki.test/a', 'http://x/y', 'obsidian://open?vault=work', 'file:///a.md']) {
      assert.equal(safeSourceHref(url), url, url);
    }
    // Something the parser refuses cannot be judged, so it does not become an
    // href. A missing url comes from nowhere and is handed back untouched.
    assert.equal(safeSourceHref('/relative/path'), '#');
    assert.equal(safeSourceHref('not a url'), '#');
    assert.equal(safeSourceHref(undefined), undefined);
    assert.equal(safeSourceHref(''), '');
  });

  /* ================= app.js, read as text ================= */

  // Two of the findings live in wiring that a test cannot reach: `finish()` and
  // the config handler are not exported and `app.js` touches the DOM the moment
  // it is imported. Reading the source is what the suite already does for the
  // citation anchors in the "Citation list per page" test below; the same trick, for the same reason.
  const source = readFileSync(asset('app.js'), 'utf8');

  await t.test('finish() counts pages, not chunks', () => {
    // The list underneath runs through `groupByPage`, so eight passages out of
    // three pages is three rows — and the status said "assembled from 8
    // sources" above them.
    const block = source.slice(source.indexOf('const common = {'), source.indexOf('const refs = finishState'));
    assert.match(block, /citationCount:\s*groupByPage\(state\.citations\)\.length/, block);
  });

  await t.test('the tab title is built in one place, and after the config too', () => {
    // `ask()` runs before /api/config answers, so a shared ?q= link got the
    // fallback name; the config handler only corrected it `if (!currentQuery())`
    // — that is, never, when there was a question.
    assert.equal((source.match(/document\.title =/g) ?? []).length, 1,
      'only setDocumentTitle assigns document.title');
    const after = source.slice(source.indexOf("setText('subtitle'"));
    assert.match(after.slice(0, 400), /setDocumentTitle\(currentQuery\(\)\)/,
      'and the config handler sets it again, with or without a question');
  });

  /* ================= in a browser ================= */

  const chrome = findChrome();
  if (!chrome) {
    await t.test('browser tests', { skip: 'no Chrome found (set CHROME_PATH)' });
    return;
  }

  const { rows } = await inChrome(chrome, spacingFixture()) as unknown as { rows: [string, string][] };
  /** The spacing of the n-th child of `.doc`, named so a failure says which one. */
  const spacing = (index: number, expected: string) => {
    const row = rows[index];
    assert(row, `no child ${index}; got ${JSON.stringify(rows)}`);
    return { name: `${index}: ${row[0]}`, got: row[1], expected };
  };
  const equal = (index: number, expected: string, tag: string) => {
    const { name, got } = spacing(index, expected);
    assert.equal(got, expected, `${name} is ${got}, expected ${expected} (${tag})`);
  };

  await t.test('page.css: every block below a sibling gets its own spacing', () => {
    // Measured in a running app before the fix: UL 0px, PRE 0px,
    // BLOCKQUOTE.quote 0px, while H2 and .card did get their 30px. The resets
    // `.doc ul, .doc ol`, `.doc pre` (both (0,1,1)) and `.quote` ((0,1,0), but
    // later in the file) all beat `.doc > * + *` at (0,1,0).
    assert.deepEqual(rows.map((row) => row[0]), [
      'P.eyebrow', 'H1.title', 'P.lede', 'P', 'P', 'UL', 'OL', 'PRE',
      'BLOCKQUOTE.quote', 'TABLE.kv', 'H2', 'P', 'DIV.card', 'HR.divider',
    ], 'the fixture is the markup this test thinks it is');
    equal(5, '30px', 'a list under a paragraph');
    equal(6, '30px', 'a list under a list');
    equal(7, '30px', 'a code block');
    equal(8, '30px', 'a quote');
    equal(9, '30px', 'a table');
    equal(12, '30px', 'a card');
    equal(13, '30px', 'a divider');
  });

  await t.test('page.css: and the exceptions that sit closer together still win', () => {
    // These share their specificity with the rules above and only win on source
    // order, so they are the first thing to break when the block moves.
    equal(0, '0px', 'the first child has nothing above it');
    equal(1, '12px', 'the title under the eyebrow');
    equal(2, '14px', 'the lede under the title');
    equal(3, '14px', 'a paragraph after the lede, which is a paragraph too');
    equal(4, '14px', 'a paragraph after a paragraph');
    equal(10, '30px', 'a heading after a block');
    equal(11, '18px', 'the text under its own heading');
  });

  const hrefs = await inChrome(chrome, hrefFixture()) as Record<string, { protocol: string; safe: string; asHref: string }>;

  await t.test('safeSourceHref: Chrome resolves every bypass to javascript:', () => {
    // This is the measurement behind the fix. Without it the test above only
    // proves that Node's URL parser agrees with itself.
    for (const url of BYPASSES) {
      const got = hrefs[JSON.stringify(url)];
      assert(got, `no result for ${JSON.stringify(url)}`);
      assert.equal(got.protocol, 'javascript:', `${JSON.stringify(url)} parsed as ${got.protocol}`);
      assert.equal(got.safe, '#', JSON.stringify(url));
      // And the href that really lands in the DOM is not executable.
      assert.notEqual(got.asHref, 'javascript:', JSON.stringify(url));
    }
  });

  const app = await inChrome(chrome, appFixture()) as {
    error?: string;
    sheet: { focusInDialog: boolean; headerInert: boolean; mainInert: boolean; backgroundTabbable: number };
    sheetClosed: { hidden: boolean; focusBackOnOpener: boolean; headerInert: boolean };
    langpick: Record<string, unknown>;
    sourcepick: Record<string, unknown>;
    errors: (string | null)[];
    statsText: string;
    homeMeta: string | null;
    rejections: string[];
  };

  await t.test('the app runs in the fixture at all', () => {
    // Without this the three tests below all fail with "cannot read property of
    // undefined" and none of them says that app.js threw on line one.
    assert.equal(app.error, undefined, String(app.error));
  });

  await t.test('an HTTP 500 from /api/stats says so on the sheet, without an unhandled rejection', () => {
    // The body of the 500 was read as the statistics: the sheet stayed blank.
    assert.equal(app.statsText, 'The statistics could not be loaded.');
    assert.deepEqual(app.rejections, []);
  });

  await t.test('an HTTP 500 from /api/config is a failure, not a config', () => {
    // `state.config` became the error object. The home screen ended up right
    // anyway, only because iterating its missing `sources` threw into the same
    // catch; this pins the outcome now that the status is checked first.
    assert.equal(app.homeMeta, 'The server is not responding yet; reload the page in a moment.');
  });

  await t.test('the statistics sheet is modal for the keyboard too, not only for a label', () => {
    // `aria-modal="true"` is a promise to a screen reader and nothing more: the
    // browser kept every background control tabbable, so Tab walked out of the
    // dialog into the search field behind it. And Escape left focus on <body>.
    assert.equal(app.sheet.focusInDialog, true, 'focus moves into the dialog');
    assert.equal(app.sheet.headerInert, true, 'the header is inert while it is open');
    assert.equal(app.sheet.mainInert, true, 'and so is main');
    assert.equal(app.sheet.backgroundTabbable, 0, 'nothing behind it is still tabbable');
    assert.equal(app.sheetClosed.hidden, true, 'Escape closes it');
    assert.equal(app.sheetClosed.focusBackOnOpener, true, 'and hands focus back to the button');
    assert.equal(app.sheetClosed.headerInert, false, 'the background is usable again');
  });

  await t.test('both dropdowns can be opened and left with a keyboard', () => {
    // Escape knew only the statistics sheet, so both menus stayed open on
    // Escape — and since focus never entered them there was no way out at all.
    for (const [name, menu] of [['langpick', app.langpick], ['sourcepick', app.sourcepick]] as const) {
      assert.equal(menu['expanded'], 'true', `${name} reports itself open`);
      assert.equal(menu['focusInMenu'], true, `${name} moves focus into the menu`);
      assert.equal(menu['closed'], true, `${name} closes on Escape`);
      assert.equal(menu['focusBackOnButton'], true, `${name} hands focus back to its button`);
      assert.equal(menu['controls'], menu['menuId'], `${name} points at its own popup`);
      assert(menu['menuId'], `${name} popup has an id to point at`);
    }
  });

  await t.test('neither dropdown claims to be a menu it cannot operate', () => {
    // `aria-haspopup="true"` means `menu`, and both popups are a group: one of
    // checkboxes, one of buttons. A screen reader announced "has menu" and then
    // landed in something that does not answer to a single menu key.
    for (const [name, menu] of [['langpick', app.langpick], ['sourcepick', app.sourcepick]] as const) {
      assert.equal(menu['haspopup'], null, `${name} promises no menu`);
      assert.equal(menu['role'], 'group', `${name} popup is a group`);
    }
  });

  const stream = await inChrome(chrome, streamFixture(), '?q=plugins') as {
    error?: string;
    start: { busy: string; active: string; href: string | null; selection: string; chars: number };
    during: { busy: string; active: string; href: string | null; selection: string; chars: number };
    after: { busy: string; active: string; href: string | null; selection: string; chars: number };
  };

  await t.test('streaming keeps the focus and the selection the visitor had', () => {
    // Measured before the fix, with the same fixture: within 900 ms
    // `document.activeElement` went from A.ref to BODY and the selection was
    // empty, with `data-busy` still on "true". The whole subtree is replaced
    // every 100 ms, and at ~8 tok/s a page answer streams for minutes — so for
    // minutes a reader cannot select a sentence to copy and a keyboard user
    // cannot reach a citation chip at all.
    assert.equal(stream.error, undefined, String(stream.error));
    assert.equal(stream.start.active, 'A', 'the chip could be focused to begin with');
    assert.equal(stream.during.busy, 'true', 'and the answer was still streaming');
    assert(stream.during.chars > stream.start.chars,
      `the answer grew in between (${stream.start.chars} -> ${stream.during.chars})`);
    assert.equal(stream.during.active, 'A', 'focus survived the re-renders');
    assert.equal(stream.during.href, '#source-1', 'and it is the same citation, found by number');
    assert.equal(stream.during.selection, stream.start.selection, 'so did the selection');
    assert(stream.during.selection.length > 0, 'and it is not empty');
  });

  await t.test('and the last render, the one at the end, keeps them too', () => {
    // `finish()` renders once more after the stream closes; that one used to
    // throw the focus away even when the throttled renders had not.
    assert.equal(stream.after.busy, 'false');
    assert.equal(stream.after.active, 'A');
    assert.equal(stream.after.selection, stream.start.selection);
  });

  await t.test('the visible error is announced, not just shown', () => {
    // It is the only place that says what actually went wrong, and it had no
    // role at all: the one live region on the page announced the wrong cause.
    assert.equal(app.errors.length, 2, JSON.stringify(app.errors));
    for (const role of app.errors) assert.equal(role, 'alert');
  });
});

/* ---------------- 12. citation list per page ---------------- */

/**
 * The list under the answer has to say where it comes from, and that is a page
 * — not a chunk. Searching yields chunks, so four passages from the same manual
 * stood in it as four rows, each with a heading, a quote and a URL. That way it
 * held everything except the answer to that one question.
 */
checkedTest('Citation list per page', async (check) => {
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
});
