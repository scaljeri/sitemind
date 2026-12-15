/**
 * `src/html-depth.ts`: the model of parse5's stack of open elements that
 * decides whether an uploaded body nests deep enough to flatten.
 *
 * The first half pins the half that must never fire: documents that look deep
 * to a naive count (thousands of unclosed `<p>`, `<li>`, `<td>`, `<option>`)
 * but that the parser closes as it goes. Those are returned as the very same
 * string. The second half pins what happens past the trigger: the words stay,
 * in order, and the result nests at most `KEEP_DEPTH` deep.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as cheerio from 'cheerio';
import { flattenDeepNesting, modelDepth, reconstructionBudget, KEEP_DEPTH, TRIGGER_DEPTH } from '../src/html-depth.js';
import { assertCpuWithin } from './helpers.mjs';

/** The deepest element in the document parse5 builds. */
function domDepth(html: string): number {
  const $ = cheerio.load(html);
  let max = 0;
  const stack: [unknown, number][] = [[$.root()[0], 0]];
  while (stack.length) {
    const [node, depth] = stack.pop()! as [{ type: string; children?: unknown[] }, number];
    const own = node.type === 'tag' || node.type === 'script' || node.type === 'style' ? depth + 1 : depth;
    max = Math.max(max, own);
    for (const child of node.children ?? []) stack.push([child, own]);
  }
  return max;
}

const words = (html: string): string[] => cheerio.load(html)('body').text().match(/w\d+/g) ?? [];
const numbered = (n: number, unit: (i: number) => string) => Array.from({ length: n }, (_, i) => unit(i)).join('');

const within = (ms: number, fn: () => unknown): void => assertCpuWithin(ms, fn);

test('HTML nesting depth — model and flattening', async (t) => {
  await t.test('Tags the parser closes by itself do not count as nesting', () => {
    // A thousand unclosed paragraphs are a thousand siblings, not a thousand
    // levels: the pre-parse estimate that ignored this was why a hard limit
    // was rejected. Past TRIGGER_DEPTH, so a model that counted them as
    // levels would flatten the page and fail the last check.
    const n = TRIGGER_DEPTH + 500;
    const cases: Record<string, string> = {
      p: numbered(n, (i) => `<p>w${i} `),
      li: `<ul>${numbered(n, (i) => `<li>w${i} `)}</ul>`,
      'li with inline': `<ol>${numbered(n, (i) => `<li><b>w${i}</b> <span>x`)}</ol>`,
      'dd and dt': `<dl>${numbered(n, (i) => `<dt>w${i}<dd>x`)}</dl>`,
      'table cells': `<table>${numbered(n, (i) => `<tr><td>w${i}<td>x`)}</table>`,
      option: `<select>${numbered(n, (i) => `<option>w${i}`)}</select>`,
      'optgroup and option': `<select>${numbered(n, (i) => `<optgroup><option>w${i}`)}</select>`,
      a: numbered(n, (i) => `<a href="/w${i}">w${i} `),
      headings: numbered(n, (i) => `<h2>w${i}`),
      'p in div': numbered(n, (i) => `<div>w${i}<p>x</div>`),
      forms: numbered(n, (i) => `<form><input name="w${i}">`),
      nobr: numbered(n, (i) => `<nobr>w${i} `),
      button: numbered(n, (i) => `<button>w${i} `),
      'block in formatting': numbered(n, (i) => `<b><div>w${i}</b></div>`),
      'raw text': numbered(n, (i) => `<script>var w${i} = '<div><div>';</script><style>div{}</style><textarea><div></textarea>`),
      comments: numbered(n, (i) => `<!-- <div> w${i} -->`),
      frameset: `<frameset>${numbered(n, () => '<frame><div>')}</frameset>`,
      'template table': `<template>${numbered(n, (i) => `<tr><td>w${i}`)}</template>`,
    };
    for (const [name, body] of Object.entries(cases)) {
      const html = `<!doctype html><html><head><title>T</title></head><body><main>${body}</main></body></html>`;
      const model = modelDepth(html);
      const dom = domDepth(html);
      assert(model <= dom + 2, `${name}: model ${model} deeper than parse5's ${dom}`);
      assert(model < 20, `${name}: model depth ${model}`);
      assert.equal(flattenDeepNesting(html), html, name);
    }
  });

  await t.test('An option closed past an inline child, and a formatting element closed past 65 inline ones, do not pile up', () => {
    // Outside a select `</option>` is any other end tag and walks past the
    // `<span>` (model 1200, parse5 4); and `</b>` with no block above pops
    // everything to the <b>, however far (model 1301, parse5 68). Both were
    // flattened, and the page lost its heading, link and table after them.
    const tail = '<h2 id="z">Heading</h2><p>Para <a href="/link">Link</a> text</p><table><tr><th>H</th><td>Cell</td></tr></table>';
    for (const [name, body] of Object.entries({
      'option with a span': '<option>o<span>x</option>'.repeat(600),
      'optgroup with a span': '<optgroup>o<span>x</optgroup>'.repeat(600),
      'b around 65 spans': `<b>${'<span>'.repeat(65)}x</b>`.repeat(20),
      'a around 65 ems': `<a href="/x">${'<em>'.repeat(65)}x</a>`.repeat(16),
      'b around 65 spans and a div': `<b>${'<span>'.repeat(65)}<div>x</b>`.repeat(20),
    })) {
      const html = `<main>${body}${tail}</main>`;
      const model = modelDepth(html);
      const dom = domDepth(html);
      assert(model <= dom + 2, `${name}: model ${model} deeper than parse5's ${dom}`);
      assert.equal(flattenDeepNesting(html), html, name);
      const $ = cheerio.load(flattenDeepNesting(html));
      assert.equal($('h2#z').text(), 'Heading', name);
      assert.equal($('a[href="/link"]').text(), 'Link', name);
      assert.equal($('td').text(), 'Cell', name);
    }
  });

  await t.test('Just below the trigger, a document is left alone', () => {
    const html = `<main>${numbered(TRIGGER_DEPTH - 3, (i) => `<div>w${i} `)}</main>`;
    assert.equal(modelDepth(html), TRIGGER_DEPTH - 2);
    assert.equal(flattenDeepNesting(html), html);
  });

  await t.test('Nesting the parser does build is counted as such', () => {
    // `<b><div></b>`: the adoption agency moves the div out of the <b> and
    // the next <b> opens inside it, so this nests one level per repeat. A
    // model that read `</b>` as a plain pop would never trigger on it.
    const n = 1500;
    for (const [name, body] of Object.entries({
      div: '<div>'.repeat(n),
      span: '<span>'.repeat(n),
      b: '<b>'.repeat(n),
      table: '<table><tr><td>'.repeat(n),
      'adoption agency': '<b><div>x</b>'.repeat(n),
      svg: '<svg><g>'.repeat(n),
    })) {
      const html = `<main>${body}</main>`;
      assert(modelDepth(html) >= n, `${name}: model ${modelDepth(html)}`);
      assert(modelDepth(html) <= domDepth(html) + 2, `${name}: model ${modelDepth(html)} > parse5 ${domDepth(html)}`);
    }
  });

  await t.test('Past the trigger, the words stay in order and the nesting stops at KEEP_DEPTH', () => {
    const n = 5000;
    for (const [name, body] of Object.entries({
      div: numbered(n, (i) => `<div>w${i} `),
      'div closed': numbered(n, (i) => `<div>w${i} `) + '</div>'.repeat(n) + '<p>w999999 after</p>',
      b: numbered(n, (i) => `<b>w${i} `),
      table: numbered(n, (i) => `<table><tr><td>w${i} `),
      li: numbered(n, (i) => `<ul><li>w${i} `),
      mixed: numbered(n, (i) => `<${['section', 'em', 'blockquote', 'span', 'dl><dd', 'article'][i % 6]}>w${i} `),
      svg: numbered(n, (i) => `<svg><text>w${i} `),
      template: numbered(n, (i) => `<div><template>w${i} `),
    })) {
      const html = `<main>${body}</main>`;
      const flat = flattenDeepNesting(html);
      assert.notEqual(flat, html, name);
      // Every word of the original, in the original order.
      const before = html.match(/w\d+/g)!;
      assert.deepEqual(words(flat), before, name);
      assert(domDepth(flat) <= KEEP_DEPTH * 2, `${name}: parse5 still nests ${domDepth(flat)} deep`);
    }
  });

  await t.test('An end tag of a removed element goes with it', () => {
    // 2000 closed divs: the text after the last `</div>` must not end up
    // inside the kept ones, and no kept div may be closed early.
    const html = `<main>${'<div>'.repeat(2000)}deep${'</div>'.repeat(2000)}<p>after</p></main>`;
    const $ = cheerio.load(flattenDeepNesting(html));
    assert.equal($('main > p').text(), 'after');
    assert.equal($('p').parents('div').length, 0);
  });

  await t.test('Raw text is never cut open', () => {
    // Removing a `<script>` start tag would turn its content into markup; it
    // is kept whatever the depth, and so is the text of a `<textarea>`.
    const html = `<main>${'<div>'.repeat(3000)}<script>var s = "<b>w1</b>";</script><textarea><i>w2</i></textarea>w3</main>`;
    const $ = cheerio.load(flattenDeepNesting(html));
    assert.equal($('script').text(), 'var s = "<b>w1</b>";');
    assert.equal($('textarea').text(), '<i>w2</i>');
    assert.equal($('b').length + $('i').length, 0);
  });

  await t.test('A removed table takes its rows and cells along', () => {
    // Left in, the rows of 5000 removed tables found the deepest kept table
    // and became 5000 rows of it.
    const html = `<main>${numbered(5000, (i) => `<table><tr><td>w${i} `)}</main>`;
    const $ = cheerio.load(flattenDeepNesting(html));
    assert($('tr').length <= KEEP_DEPTH, `${$('tr').length} rows`);
  });

  await t.test('The model and the flattening are linear', () => {
    // Every scope question is a constant-time lookup; a scan that walked the
    // stack would be exactly the cost this module exists to avoid. At 50,000
    // a linear pass takes tens of milliseconds and a quadratic one seconds.
    const n = 50_000;
    within(1000, () => flattenDeepNesting(`<main>${'<div>x '.repeat(n)}</main>`));
    within(1000, () => flattenDeepNesting(`<main>${'<div>'.repeat(n)}${'</span>'.repeat(n)}</main>`));
    within(1000, () => flattenDeepNesting(`<main>${'<ul><li>'.repeat(n / 2)}${'</li></ul>'.repeat(n / 2)}</main>`));
    within(1000, () => flattenDeepNesting(`<main>${'<b><div>x</b>'.repeat(n / 2)}</main>`));
    within(1000, () => modelDepth(`<main>${'<p>x'.repeat(n)}</main>`));
    // Openers whose closer never comes: each search must not restart at the end.
    within(1000, () => modelDepth(`${'<div>'.repeat(2000)}${'<!--'.repeat(n)}`));
    within(1000, () => modelDepth(`${'<div>'.repeat(2000)}${'<a title="x>'.repeat(n)}`));
    within(1000, () => modelDepth(`${'<script>'.repeat(n)}`));
    // A dead element on top of the stack: `current()` walked down over every
    // one of them, per tag — 89 s for 80,000 of these (a 1 MB body).
    within(1000, () => modelDepth('<form></form>'.repeat(n / 2)));
    // The adoption agency walks to its block; each stretch it passes is
    // removed, so closing many formatting elements over it stays linear.
    within(1000, () => modelDepth(`${'<b>'.repeat(n / 2)}${'<span>'.repeat(n / 4)}<div>${'</b>'.repeat(n / 2)}`));
    within(1000, () => modelDepth(`<b>${'<span>'.repeat(3)}<div>x</b>`.repeat(n / 4)));
  });
  await t.test('Formatting parse5 would reconstruct past the budget is taken out', () => {
    // Unique attributes defeat parse5's limit of three equal entries, so every
    // later `<p>` reopened all 900 `<b>`s: a 14 KB body built half a million
    // elements, 2.7 s and 1.3 GB. The nesting never neared the trigger.
    const html = `<p>${numbered(900, (i) => `<b id=${i}>`)}a</p>${numbered(600, (i) => `<p>w${i}</p>`)}`;
    const starts = (html.match(/<[a-z]/g) ?? []).length;
    let out = '';
    within(3000, () => { out = flattenDeepNesting(html); cheerio.load(out); });
    const $ = cheerio.load(out);
    assert($('*').length <= starts + reconstructionBudget(starts), `${$('*').length} elements`);
    assert.deepEqual(words(out), words(`<body>${numbered(600, (i) => `w${i} `)}`));
    // Three equal entries are all parse5 keeps, so this stays as it was.
    const noah = `${'<b><i><u>'.repeat(5)}${numbered(3000, (i) => `<p>w${i}`)}`;
    assert.equal(flattenDeepNesting(noah), noah);
    const normal = `<main><b>${numbered(2000, (i) => `<p>w${i} <a href="/x${i}">l</a>`)}</main>`;
    assert.equal(flattenDeepNesting(normal), normal);
  });
});
