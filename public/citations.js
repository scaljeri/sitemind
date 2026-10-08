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
export function groupByPage(citations) {
  const pages = new Map();
  for (const citation of citations) {
    // `pageUrl` is missing on an answer from before this change; then the anchor
    // url is the best there is.
    const url = citation.pageUrl || citation.url;
    const key = citation.pageId !== undefined ? `id:${citation.pageId}`
      : JSON.stringify([citation.sourceId ?? citation.source ?? '', url]);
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
        // The id, for `showSourceOrigin`: the label alone cannot say whether
        // this is one of the configured sources.
        sourceId: citation.sourceId ?? '',
        numbers: [citation.n],
      });
    }
  }
  // Order = first citation, so that [1] is at the top.
  return [...pages.values()];
}
