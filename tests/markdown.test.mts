/**
 * The markdown renderer in `public/markdown.js`.
 */
import { renderMarkdown } from '../public/markdown.js';
import { spawnSync } from 'node:child_process';
import { checkedTest, cpuMs } from './helpers.mjs';

checkedTest('Markdown', async (check) => {
  // The renderer gets text from a language model about content from a foreign
  // site. The payload may stay as text; it just may not become markup.
  const xss = renderMarkdown('<img src=x onerror=alert(1)> and [a](javascript:alert(1))', 3);
  check('markdown escapes HTML into text', !/<img/i.test(xss) && xss.includes('&lt;img'), xss);
  check('markdown does not make a javascript: link', !/href\s*=\s*["']?javascript:/i.test(xss), xss);

  const cited = renderMarkdown('Fact [2].', 3);
  check('a citation becomes a clickable chip', cited.includes('href="#source-2"'), cited);

  const outOfRange = renderMarkdown('See [9].', 3);
  check('a citation above the source count stays text', !outOfRange.includes('#source-9'), outOfRange);
});

/* ---------------- renderer termination and linear time ---------------- */

/**
 * The renderer once hung on an indented heading. The heading regex started
 * with `^(#{1,6})`, while the paragraph loop excludes headings with `\s*` — so
 * "  ## Heading" was neither a heading nor a paragraph, `i` did not move on,
 * and the loop ran forever. That happens on the main thread during streaming,
 * so the tab freezes in the middle of a heading the model is still typing.
 *
 * A synchronous loop cannot be broken off from inside the process, so the
 * cases run in a child that is killed after a deadline: a regression is a red
 * test, not a hanging run. The child reports the CPU time per case; CPU time
 * does not stretch when other test files load the machine, wall time does.
 */
checkedTest('Renderer does not hang', async (check) => {
  const cases: { name: string; input: string; upload: boolean }[] = [
    ...['  ## Heading', '\t# Heading', '  ## ', '# foo\u2028bar'].map((input) => ({ name: JSON.stringify(input), input, upload: false })),
    // The upload path's extra patterns run on content from outside, like the rest.
    { name: 'unclosed inline tags', input: '<b '.repeat(20_000), upload: true },
    { name: 'a tag opener before a long attribute run', input: '<a ' + 'x'.repeat(200_000), upload: true },
    { name: 'ampersands without an entity', input: '&'.repeat(20_000) + '&amp'.repeat(20_000), upload: true },
    { name: 'a table row of escaped pipes', input: `| ${'\\|'.repeat(50_000)} |\n| - |\n| ${'a|'.repeat(50_000)}`, upload: true },
  ];
  const script = `
    import { renderMarkdown } from ${JSON.stringify(new URL('../public/markdown.js', import.meta.url).href)};
    let raw = ''; for await (const part of process.stdin) raw += part;
    const out = JSON.parse(raw).map(({ input, upload }) => {
      const before = process.cpuUsage();
      renderMarkdown(input, 0, upload ? { upload: true } : undefined);
      const used = process.cpuUsage(before);
      return (used.user + used.system) / 1000;
    });
    process.stdout.write(JSON.stringify(out));`;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    input: JSON.stringify(cases), encoding: 'utf8', timeout: 60_000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024,
  });
  check('the renderer finishes every case', run.status === 0, `status ${run.status} ${run.signal ?? ''} ${run.stderr}`);
  if (run.status !== 0) return;
  const cpu: number[] = JSON.parse(run.stdout);
  cases.forEach(({ name, upload }, i) => check(
    `renderMarkdown${upload ? ' with { upload: true }' : ''} stays linear on ${name}`,
    cpu[i]! < 1000,
    `took ${Math.round(cpu[i]!)} ms of CPU`,
  ));

  check(
    'an indented heading really does become a heading',
    renderMarkdown('  ## Heading', 0).includes('<h3>Heading</h3>'),
    renderMarkdown('  ## Heading', 0),
  );
});

checkedTest('Markdown: tables, links, fences and inline tags at the edges', async (check) => {
  const intro = 'Intro:\n| a | b |\n|---|---|\n| 1 | 2 |';
  for (const upload of [false, true]) {
    const html = renderMarkdown(intro, 0, { upload });
    check(
      `a table right under a paragraph line is a table (upload: ${upload})`,
      html.includes('<p>Intro:</p>') && html.includes('<th>a</th>') && html.includes('<td>2</td>'),
      html,
    );
  }

  const entity = renderMarkdown('use &lt;br&gt; for breaks<br>here', 0, { upload: true });
  check(
    'an escaped tag in an upload stays text; a real one passes',
    entity.includes('use &lt;br&gt; for breaks<br>here'),
    entity,
  );

  const wiki = renderMarkdown('[Foo](https://en.wikipedia.org/wiki/Foo_(bar)) after', 0);
  check(
    'a url with one level of parentheses keeps them',
    wiki.includes('href="https://en.wikipedia.org/wiki/Foo_(bar)"') && wiki.endsWith('</a> after</p>'),
    wiki,
  );
  const unbalanced = renderMarkdown('[x](http://x(y)', 0);
  check('an unbalanced ( in a url still links as before', unbalanced.includes('href="http://x(y"'), unbalanced);

  const tilde = renderMarkdown('~~~\n# comment\n~~~\n\n## After', 0, { upload: true });
  check(
    'a ~~~ fence is a code block',
    tilde.includes('<pre><code># comment</code></pre>') && tilde.includes('<h2>After</h2>'),
    tilde,
  );
  const nested = renderMarkdown('````\n```js\ninner\n```\n````\n\n## After', 0, { upload: true });
  check(
    'a ```` fence is not closed by an inner ```',
    nested.includes('<pre><code>```js\ninner\n```</code></pre>') && nested.includes('<h2>After</h2>'),
    nested,
  );
  const mixed = renderMarkdown('~~~\ncode\n```\n# still code\n~~~', 0, { upload: true });
  check('a fence closes only with its own character', !mixed.includes('<h1>'), mixed);
  const stray = renderMarkdown('````\nnot code\n```', 0);
  check('a fence without a long enough closer stays literal', !stray.includes('<pre>'), stray);
  const typing = renderMarkdown('````\n# typing', 0, { streaming: true });
  check('while streaming an open ```` fence runs to the end', typing.includes('<pre><code># typing</code></pre>'), typing);

  for (const [name, input] of [
    ['unclosed link targets', '[](http://a'.repeat(20_000)],
    ['unbalanced parentheses in link targets', '[a](http://a(b'.repeat(20_000)],
    ['unclosed long fences before short closers', '````a\n'.repeat(20_000) + '```\n'.repeat(20_000)],
    ['fences of growing length', Array.from({ length: 20_000 }, (_, i) => '`'.repeat(3 + (i % 200))).join('\n')],
    ['pipe lines under a paragraph', 'x|\n'.repeat(20_000) + '|-|'],
    ['unclosed inline tags', '<br x'.repeat(20_000)],
  ] as const) {
    const took = cpuMs(() => renderMarkdown(input, 0, { upload: true }));
    check(`renderMarkdown stays linear on ${name}`, took < 1000, `took ${Math.round(took)} ms of CPU`);
  }
});
