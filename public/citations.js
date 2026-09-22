/**
 * De verwijzingenlijst onder een antwoord groepeert per pagina.
 *
 * Het zoeken levert fragmenten op, niet pagina's: vier passages uit dezelfde
 * handleiding zijn vier treffers. Ongegroepeerd staat die pagina dan vier keer
 * in de lijst en beantwoordt hij de enige vraag die de lijst moet beantwoorden
 * — waar komt dit vandaan? — juist niet.
 *
 * Heet `citations` en niet `sources`: `source` is sinds de bronnen-omzetting de
 * herkomst die in `sources[]` van de config staat. Twee betekenissen voor één
 * woord in dezelfde codebase is hoe je later het verkeerde ding aanpast.
 *
 * Aparte module omdat `app.js` bij het importeren meteen de DOM aanspreekt en
 * dus niet in een test te laden is; dit stukje is pure logica. Zie ook
 * `markdown.js`, dat om dezelfde reden losstaat.
 */
export function groupByPage(citations) {
  const pages = new Map();
  for (const citation of citations) {
    // `pageUrl` ontbreekt bij een antwoord van vóór deze wijziging; dan is de
    // ankerurl het beste dat er is.
    const url = citation.pageUrl || citation.url;
    const key = citation.pageId !== undefined ? `id:${citation.pageId}`
      : JSON.stringify([citation.sourceId ?? citation.source ?? '', url]);
    const found = pages.get(key);
    if (found) {
      found.numbers.push(citation.n);
      // Eén fragment zonder paginatitel mag de titel niet wegnemen die een
      // ander fragment van dezelfde pagina wél heeft.
      if (!found.title && citation.title) found.title = citation.title;
      if (!found.source && citation.source) found.source = citation.source;
    } else {
      pages.set(key, {
        url,
        title: citation.title ?? '',
        // Alle fragmenten van één pagina komen per definitie uit dezelfde bron.
        source: citation.source ?? '',
        numbers: [citation.n],
      });
    }
  }
  // Volgorde = eerste verwijzing, zodat [1] bovenaan staat.
  return [...pages.values()];
}
