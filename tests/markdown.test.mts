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
