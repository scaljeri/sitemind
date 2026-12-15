/**
 * The citation list under an answer groups by page.
 *
 * Search returns chunks, not pages: four passages from the same manual are four
 * hits. Ungrouped, that page then appears four times in the list, and it fails
 * to answer the only question the list is meant to answer — where does this come
 * from?
 *
 * Called `citations` and not `sources`: since the sources conversion, `source`
 * is the origin listed in `sources[]` in the config. Two meanings for one word
 * in the same codebase is how you end up changing the wrong thing later.
 *
 * A separate module because `app.js` touches the DOM the moment it is imported
 * and so cannot be loaded in a test; this bit is pure logic. See also
 * `markdown.js`, which stands apart for the same reason.
 */
function pageKey(citation) {
  return citation.pageId !== undefined ? `id:${citation.pageId}`
    : JSON.stringify([citation.sourceId ?? citation.source ?? '', citation.pageUrl || citation.url]);
}

/** Display numbers follow first use, not the retrieval rank of each passage. */
export function numberCitations(citations, references) {
  const byNumber = new Map(citations.map((citation) => [citation.n, citation]));
  const pages = new Map();
  const numbers = new Map();
  const used = [];
  for (const reference of references) {
    const citation = byNumber.get(reference);
    if (!citation) continue;
    const key = pageKey(citation);
    if (!pages.has(key)) {
      pages.set(key, pages.size + 1);
      used.push({ ...citation, n: pages.get(key) });
    }
    numbers.set(reference, pages.get(key));
  }
  return { citations: used, numbers };
}

export function groupByPage(citations) {
  const pages = new Map();
  for (const citation of citations) {
    // `pageUrl` is missing on an answer from before this change; then the anchor
    // url is the best there is.
    const url = citation.pageUrl || citation.url;
    const key = pageKey(citation);
    const found = pages.get(key);
    if (found) {
      found.numbers.push(citation.n);
      // One chunk without a page title must not take away the title that another
      // chunk of the same page does have.
      if (!found.title && citation.title) found.title = citation.title;
      if (!found.source && citation.source) found.source = citation.source;
      if (!found.sourceId && citation.sourceId) found.sourceId = citation.sourceId;
    } else {
      pages.set(key, {
        url,
        title: citation.title ?? '',
        // All chunks of one page come from the same source by definition.
        source: citation.source ?? '',
        // Keep the source id so the UI can label built-in help citations.
        sourceId: citation.sourceId ?? '',
        numbers: [citation.n],
      });
    }
  }
  // Order = first citation, so that [1] is at the top.
  return [...pages.values()];
}

/**
 * The citations the list under a finished answer shows.
 *
 * Normally only the pages the answer refers to. But an answer with text and
 * not a single `[n]` would then lose its sources, the heading and the footer
 * altogether — while the passages it was written from are still known. Then
 * every retrieved page is listed, numbered by retrieval order.
 */
export function listedCitations(citations, cited, hasText) {
  if (cited.length > 0 || !hasText) return cited;
  return numberCitations(citations, citations.map((citation) => citation.n)).citations;
}

/**
 * The model's Markdown with its passage numbers replaced by the page numbers
 * on screen, for the copy button. `innerText` of the rendered answer dropped
 * the brackets (`[3]` became a `1` glued to the word before it) and every bit
 * of Markdown. Code spans and fences are copied as they are: the renderer does
 * not turn a `[n]` inside them into a citation either.
 */
export function renumberCitations(raw, numbers) {
  const swap = (text) => text.replace(/\[(\d{1,2})\]/g, (match, n) =>
    numbers.has(Number(n)) ? `[${numbers.get(Number(n))}]` : match);
  let out = '';
  let i = 0;
  while (i < raw.length) {
    const tick = raw.indexOf('`', i);
    if (tick === -1) break;
    out += swap(raw.slice(i, tick));
    let run = tick;
    while (raw[run] === '`') run++;
    const fence = raw.slice(tick, run);
    if (fence.length >= 3) {
      // A fence runs to its closing fence, or to the end if it never closes.
      const close = raw.indexOf(fence, run);
      const end = close === -1 ? raw.length : close + fence.length;
      out += raw.slice(tick, end);
      i = end;
      continue;
    }
    // Inline code closes on the same line, or the backticks are plain text.
    const lineEnd = raw.indexOf('\n', run);
    const close = raw.indexOf(fence, run);
    if (close !== -1 && (lineEnd === -1 || close < lineEnd)) {
      out += raw.slice(tick, close + fence.length);
      i = close + fence.length;
    } else {
      out += fence;
      i = run;
    }
  }
  return out + swap(raw.slice(i));
}
