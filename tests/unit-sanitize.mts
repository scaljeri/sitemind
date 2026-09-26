/**
 * Unit tests for `public/sanitize.js`, in a real browser.
 *
 * This is the XSS boundary of the app: in page mode the HTML from the model
 * goes straight into this function and from there into the DOM. Until now not a
 * single test touched it — `renderMarkdown` is well tested on escaping, and
 * that reads like coverage, but it is a completely different path.
 *
 * The sanitizer uses `DOMParser`, `document` and `Node`, so it needs a DOM.
 * There is no jsdom in the dependencies and that stays that way: a headless
 * Chrome does the work and runs the same engine as the visitor. If Chrome is
 * not there, these tests skip themselves instead of failing — just like the
 * tests that need a model server.
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { type Check, runner } from './harness.mjs';

const CHROME = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
];

function findChrome(): string | null {
  // `CHROME_PATH` is checked too: a path that does not exist should make the
  // suite skip and not fall over an ENOENT out of execFile.
  const candidates = process.env.CHROME_PATH ? [process.env.CHROME_PATH] : CHROME;
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

/**
 * Runs `body` as a module script in headless Chrome and returns what it put in
 * `out` (a JSON-serialisable value). `imports` maps a name to a file under
 * `public/`; the body can use each one as a namespace.
 */
async function inChrome(chrome: string, imports: Record<string, string>, body: string): Promise<unknown> {
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-chrome-'));
  try {
    const lines = Object.entries(imports).map(([name, file]) => {
      const path = fileURLToPath(new URL(`../public/${file}`, import.meta.url));
      return `import * as ${name} from ${JSON.stringify(`file://${path}`)};`;
    });
    const fixture = join(dir, 'fixture.html');
    writeFileSync(fixture, `<!doctype html><meta charset="utf-8"><div id="root"></div><pre id="out"></pre>
<script type="module">
${lines.join('\n')}
let out;
try {
${body}
} catch (err) {
  out = { threw: String(err && err.stack || err) };
}
document.getElementById('out').textContent = JSON.stringify(out);
</script>`);
    const { stdout } = await promisify(execFile)(chrome, [
      '--headless', '--disable-gpu', '--no-sandbox', '--virtual-time-budget=5000',
      '--allow-file-access-from-files', '--dump-dom', `file://${fixture}`,
    ], { timeout: 90_000, maxBuffer: 32 * 1024 * 1024 });
    const match = /<pre id="out">([\s\S]*?)<\/pre>/.exec(stdout);
    if (!match) throw new Error(`no output from Chrome:\n${stdout.slice(0, 500)}`);
    const json = match[1]!.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
    return JSON.parse(json);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** One case: HTML in, and whatever the sanitizer leaves of it out. */
interface Case { name: string; html: string }

/**
 * Runs all cases in a single browser start. Per case the cleaned `innerHTML`
 * comes back, plus any error — a sanitizer that throws is just as broken as one
 * that lets too much through.
 */
async function sanitizeInChrome(chrome: string, cases: Case[]): Promise<Record<string, string>> {
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-sanitize-'));
  try {
    const sanitizePath = fileURLToPath(new URL('../public/sanitize.js', import.meta.url));
    // `</script>` in the test data would otherwise close the inline `<script>`
    // prematurely — and that exact string is what has to be tested here.
    const fixture = join(dir, 'fixture.html');
    writeFileSync(fixture, `<!doctype html><meta charset="utf-8"><pre id="out"></pre>
<script type="module">
import { sanitizeHtml } from ${JSON.stringify(`file://${sanitizePath}`)};
const cases = ${JSON.stringify(cases).replace(/<\//g, '<\\/')};
const out = {};
for (const { name, html } of cases) {
  try {
    const holder = document.createElement('div');
    holder.append(sanitizeHtml(html));
    out[name] = holder.innerHTML;
  } catch (err) {
    out[name] = 'THREW: ' + err.message;
  }
}
document.getElementById('out').textContent = JSON.stringify(out);
</script>`);
    const { stdout } = await promisify(execFile)(chrome, [
      '--headless', '--disable-gpu', '--no-sandbox', '--virtual-time-budget=3000',
      '--allow-file-access-from-files', '--dump-dom', `file://${fixture}`,
    ], { timeout: 60_000, maxBuffer: 32 * 1024 * 1024 });
    const match = /<pre id="out">([\s\S]*?)<\/pre>/.exec(stdout);
    if (!match) throw new Error(`no output from Chrome:\n${stdout.slice(0, 500)}`);
    const json = match[1]!.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
    return JSON.parse(json) as Record<string, string>;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function testUnitSanitize(check: Check, skip: () => void): Promise<void> {
  const chrome = findChrome();
  if (!chrome) {
    console.log('  – sanitizer: no Chrome found (set CHROME_PATH); skipped');
    skip();
    return;
  }

  const cases: Case[] = [
    { name: 'script', html: '<p>before</p><script>alert(1)</script><p>after</p>' },
    { name: 'style', html: '<style>body{display:none}</style><p>text</p>' },
    { name: 'iframe', html: '<iframe src="https://evil.test"></iframe><p>text</p>' },
    { name: 'svg', html: '<svg><script>alert(1)</script></svg><p>text</p>' },
    { name: 'onerror', html: '<p onclick="alert(1)" onerror="alert(2)">text</p>' },
    { name: 'img', html: '<p>before <img src=x onerror=alert(1)> after</p>' },
    { name: 'unknownTag', html: '<marquee><p>content survives</p></marquee>' },
    { name: 'classes', html: '<div class="doc invented card">x</div>' },
    { name: 'noClassLeft', html: '<div class="invented">x</div>' },
    { name: 'hrefJavascript', html: '<a href="javascript:alert(1)">click</a>' },
    { name: 'hrefData', html: '<a href="data:text/html,<p>">click</a>' },
    { name: 'hrefHttps', html: '<a href="https://wiki.test/a">click</a>' },
    { name: 'hrefCitation', html: '<a href="#source-3" class="ref">3</a>' },
    { name: 'hrefOtherAnchor', html: '<a href="#somewhere">click</a>' },
    { name: 'targetBeforeHref', html: '<a target="_self" href="https://wiki.test/a">click</a>' },
    { name: 'targetAfterHref', html: '<a href="https://wiki.test/a" target="_self" rel="opener">click</a>' },
    { name: 'targetOnSpan', html: '<span target="_blank">x</span>' },
    { name: 'idGone', html: '<p id="heading">x</p>' },
    // Inside a table, because the HTML parser throws away a loose `<td>`.
    { name: 'spans', html: '<table><tr><td colspan="2" rowspan="3">x</td></tr></table>' },
    { name: 'spansNonsense', html: '<table><tr><td colspan="999" rowspan="abc">x</td></tr></table>' },
    { name: 'spansOnP', html: '<p colspan="2">x</p>' },
    { name: 'unfinished', html: '<p>half sentence <strong>bold' },
    { name: 'brokenAttribute', html: '<span>3<span 4</span>' },
    { name: 'empty', html: '' },
    { name: 'textEscaped', html: '<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>' },
    { name: 'h4', html: '<h2>yes</h2><h4>no styling of its own</h4>' },
  ];

  const out = await sanitizeInChrome(chrome, cases);
  const run = runner(check);
  const got = (name: string) => {
    const value = out[name];
    assert(value !== undefined, `no result for "${name}"`);
    assert(!value.startsWith('THREW:'), `sanitizeHtml threw: ${value}`);
    return value;
  };

  await run('sanitize: script, style, iframe and svg disappear along with their content', () => {
    assert.equal(got('script'), '<p>before</p><p>after</p>');
    assert.equal(got('style'), '<p>text</p>');
    assert.equal(got('iframe'), '<p>text</p>');
    assert.equal(got('svg'), '<p>text</p>');
  });

  await run('sanitize: not a single event handler survives', () => {
    assert.equal(got('onerror'), '<p>text</p>');
    // `<img>` is not in the allowlist; its content (nothing) is what remains.
    const img = got('img');
    assert.doesNotMatch(img, /onerror|<img/i);
    assert.match(img, /before/);
  });

  await run('sanitize: an unknown tag disappears, its content stays', () => {
    // The content may well be fine, the wrapper is not.
    assert.equal(got('unknownTag'), '<p>content survives</p>');
  });

  await run('sanitize: only classes from the markup vocabulary stay', () => {
    // The class check keeps page.css, page-render.md and this allowlist in
    // sync: an invented class visibly does nothing instead of seeping through
    // unnoticed.
    assert.equal(got('classes'), '<div class="doc card">x</div>');
    assert.equal(got('noClassLeft'), '<div>x</div>');
  });

  await run('sanitize: only https and #source-N survive as an href', () => {
    assert.equal(got('hrefJavascript'), '<a>click</a>');
    assert.equal(got('hrefData'), '<a>click</a>');
    assert.match(got('hrefHttps'), /href="https:\/\/wiki\.test\/a"/);
    assert.match(got('hrefCitation'), /href="#source-3"/);
    assert.match(got('hrefCitation'), /class="ref"/);
  });

  await run('sanitize: every other anchor goes out, because it fires popstate', () => {
    // `#somewhere` goes nowhere (ids are stripped) but does produce a fragment
    // navigation, and then the whole question is put again.
    assert.equal(got('hrefOtherAnchor'), '<a>click</a>');
    assert.equal(got('idGone'), '<p>x</p>');
  });

  await run('sanitize: target and rel are set after the attribute loop', () => {
    // The loop runs over a snapshot, so a `target` that stood in the tag after
    // the href wiped the value it had just set itself.
    for (const name of ['targetBeforeHref', 'targetAfterHref']) {
      const html = got(name);
      assert.match(html, /target="_blank"/, name);
      assert.match(html, /rel="noopener noreferrer"/, name);
    }
    // An internal citation link exactly does not open in a new tab.
    assert.doesNotMatch(got('hrefCitation'), /target=/);
    // And `target` on anything other than a link belongs out entirely.
    assert.equal(got('targetOnSpan'), '<span>x</span>');
  });

  await run('sanitize: colspan and rowspan only on cells and only as a number', () => {
    assert.match(got('spans'), /colspan="2"/);
    assert.match(got('spans'), /rowspan="3"/);
    const nonsense = got('spansNonsense');
    assert.doesNotMatch(nonsense, /rowspan/);
    assert.doesNotMatch(nonsense, /colspan="999"/);
    assert.equal(got('spansOnP'), '<p>x</p>');
  });

  await run('sanitize: unfinished HTML works, because that is every moment during streaming', () => {
    assert.equal(got('unfinished'), '<p>half sentence <strong>bold</strong></p>');
  });

  await run('sanitize: an attribute name that setAttribute refuses does not bring the render down', () => {
    // `<span>3<span 4</span>` yields an attribute literally called `4<`, and
    // that gives an InvalidCharacterError.
    const html = got('brokenAttribute');
    assert.match(html, /3/);
    assert.doesNotMatch(html, /4&lt;|4</);
  });

  await run('sanitize: empty stays empty, and text stays text', () => {
    assert.equal(got('empty'), '');
    // Already escaped text must not be read as HTML after all.
    assert.equal(got('textEscaped'), '<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>');
  });

  await run('sanitize: h4 is not in the allowlist, h2 is', () => {
    // H4 was listed here but not in page.css: it survived with bare browser
    // styling in the middle of a page with a style of its own.
    const html = got('h4');
    assert.match(html, /<h2>yes<\/h2>/);
    assert.doesNotMatch(html, /<h4>/);
    assert.match(html, /no styling of its own/);
  });

  /* ================= dom-patch.js ================= */

  // All cases in one browser start: the page records per case what it saw.
  const patchBody = String.raw`
const { patchChildren } = patch;
const root = document.getElementById('root');
const frag = (html) => { const t = document.createElement('template'); t.innerHTML = html; return t.content; };
const set = (html) => { root.replaceChildren(frag(html)); };
const res = {};

// 1. The result is the fresh render, for every kind of difference.
const pairs = [
  ['<p>a</p>', '<p>a</p><p>b</p>'],
  ['<p>a</p><p>b</p><p>c</p>', '<p>a</p>'],
  ['<p>ab</p>', '<p>abc <strong>d</strong></p>'],
  ['<p>x</p>', '<ul><li>x</li></ul>'],
  ['<div class="card">x</div>', '<div class="callout">x</div>'],
  ['<a href="#source-1" aria-label="S 1">1</a>', '<a href="#source-2">2</a>'],
  ['<p>one<br>two</p>', '<p>one</p>'],
  ['text<!--c--><p>x</p>', '<p>x</p>text'],
  ['', '<table><tbody><tr><td colspan="2">x</td></tr></tbody></table>'],
  ['<p>a</p>', ''],
];
res.pairs = pairs.map(([from, to]) => {
  set(from);
  patchChildren(root, frag(to));
  const want = document.createElement('div');
  want.append(frag(to));
  return root.innerHTML === want.innerHTML ? 'ok' : root.innerHTML + ' != ' + want.innerHTML;
});

// 2. Random trees: whatever the two sides are, the outcome equals the target.
let seed = 42;
const rnd = (n) => { seed = (seed * 16807) % 2147483647; return seed % n; };
const tags = ['p', 'div', 'span', 'strong', 'a', 'li', 'ul'];
const classes = ['', 'card', 'ref', 'tag'];
const tree = (depth) => {
  let html = '';
  const n = rnd(4);
  for (let i = 0; i < n; i++) {
    if (depth > 3 || rnd(3) === 0) { html += ['a', 'b', 'ab', 'abc', ' '][rnd(5)]; continue; }
    const tag = tags[rnd(tags.length)];
    const cls = classes[rnd(classes.length)];
    const attr = rnd(3) === 0 ? ' data-x="' + rnd(3) + '"' : '';
    html += '<' + tag + (cls ? ' class="' + cls + '"' : '') + attr + '>' + tree(depth + 1) + '</' + tag + '>';
  }
  return html;
};
let bad = 0;
for (let i = 0; i < 2000; i++) {
  const a = tree(0), b = tree(0);
  set(a);
  patchChildren(root, frag(b));
  const want = document.createElement('div');
  want.append(frag(b));
  if (root.innerHTML !== want.innerHTML && bad++ < 3) res['random' + bad] = [a, b, root.innerHTML, want.innerHTML];
}
res.randomBad = bad;

// 3. Growth at the tail keeps the nodes in front of it.
set('<h2>Head</h2><p>First <a href="#source-1">1</a> sentence.</p><p>Sec');
const head = root.firstChild;
const link = root.querySelector('a');
const growing = root.lastChild.firstChild;
patchChildren(root, frag('<h2>Head</h2><p>First <a href="#source-1">1</a> sentence.</p><p>Second one.</p><ul><li>x</li></ul>'));
res.kept = [root.firstChild === head, root.querySelector('a') === link, root.children[2].firstChild === growing];

// 4. Focus and selection survive a render.
set('<p>Alpha beta gamma <a href="#source-1">1</a></p><p>Delta');
const chip = root.querySelector('a');
chip.focus();
const text = root.firstChild.firstChild;
const range = document.createRange();
range.setStart(text, 6);
range.setEnd(text, 10);
getSelection().removeAllRanges();
getSelection().addRange(range);
patchChildren(root, frag('<p>Alpha beta gamma <a href="#source-1">1</a></p><p>Delta epsilon</p><p>Zeta</p>'));
res.focus = document.activeElement === chip;
res.selection = getSelection().toString();

// 5. A text node that changes after the selection keeps the selection's offsets.
set('<p>Alpha beta gamma **del</p>');
const t2 = root.firstChild.firstChild;
const r2 = document.createRange();
r2.setStart(t2, 6);
r2.setEnd(t2, 10);
getSelection().removeAllRanges();
getSelection().addRange(r2);
patchChildren(root, frag('<p>Alpha beta gamma <strong>delta</strong></p>'));
res.selectionInChangedText = getSelection().toString();

// 6. Attributes are synced on a kept element.
set('<a class="ref" href="#source-1" aria-label="old" data-x="1">1</a>');
const kept = root.firstChild;
patchChildren(root, frag('<a class="ref" href="#source-2" aria-label="new">2</a>'));
res.attrs = [root.firstChild === kept, kept.getAttribute('href'), kept.getAttribute('aria-label'), kept.hasAttribute('data-x')];

out = res;
`;

  const patchResult = await inChrome(chrome, { patch: 'dom-patch.js' }, patchBody) as Record<string, unknown>;
  assert(!patchResult.threw, String(patchResult.threw));

  await run('patchChildren: the outcome is the fresh render, for every kind of difference', () => {
    for (const outcome of patchResult.pairs as string[]) assert.equal(outcome, 'ok');
  });

  await run('patchChildren: random trees always end up equal to the target', () => {
    assert.equal(patchResult.randomBad, 0, JSON.stringify([patchResult.random1, patchResult.random2]));
  });

  await run('patchChildren: growth at the tail keeps the nodes in front of it', () => {
    // Replacing everything cost 133 ms per render on an 18 KB page answer, and
    // threw away the node under the visitor's focus ten times a second.
    assert.deepEqual(patchResult.kept, [true, true, true]);
  });

  await run('patchChildren: a focused citation chip and a selection survive a streaming render', () => {
    assert.equal(patchResult.focus, true);
    assert.equal(patchResult.selection, 'beta');
  });

  await run('patchChildren: a selection before a change inside the same text node keeps its place', () => {
    // Assigning `nodeValue` moves every range boundary in the node back to 0;
    // `replaceData` from the first differing character leaves the front alone.
    assert.equal(patchResult.selectionInChangedText, 'beta');
  });

  await run('patchChildren: attributes follow on an element that is kept', () => {
    assert.deepEqual(patchResult.attrs, [true, '#source-2', 'new', false]);
  });
}
