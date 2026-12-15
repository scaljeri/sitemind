/**
 * The markdown renderer in `public/markdown.js`.
 */
import { renderMarkdown } from '../public/markdown.js';
import { checkedTest } from './helpers.mjs';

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
checkedTest('Renderer does not hang', async (check) => {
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

  // The upload path's extra patterns run on content from outside, like the rest.
  for (const [name, input] of [
    ['unclosed inline tags', '<b '.repeat(20_000)],
    ['a tag opener before a long attribute run', '<a ' + 'x'.repeat(200_000)],
    ['ampersands without an entity', '&'.repeat(20_000) + '&amp'.repeat(20_000)],
    ['a table row of escaped pipes', `| ${'\\|'.repeat(50_000)} |\n| - |\n| ${'a|'.repeat(50_000)}`],
  ] as const) {
    check(
      `renderMarkdown with { upload: true } stays linear on ${name}`,
      within(1000, () => renderMarkdown(input, 0, { upload: true })),
      'ran longer than a second',
    );
  }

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

  const within = (ms: number, fn: () => void): boolean => {
    const start = Date.now();
    fn();
    return Date.now() - start < ms;
  };
  for (const [name, input] of [
    ['unclosed link targets', '[](http://a'.repeat(20_000)],
    ['unbalanced parentheses in link targets', '[a](http://a(b'.repeat(20_000)],
    ['unclosed long fences before short closers', '````a\n'.repeat(20_000) + '```\n'.repeat(20_000)],
    ['fences of growing length', Array.from({ length: 20_000 }, (_, i) => '`'.repeat(3 + (i % 200))).join('\n')],
    ['pipe lines under a paragraph', 'x|\n'.repeat(20_000) + '|-|'],
    ['unclosed inline tags', '<br x'.repeat(20_000)],
  ] as const) {
    check(
      `renderMarkdown stays linear on ${name}`,
      within(1000, () => renderMarkdown(input, 0, { upload: true })),
      'ran longer than a second',
    );
  }
});
