import type { AppConfig } from './config.js';
import { embed, embedModelName, hasEmbedProvider } from './provider.js';
import type { Store, StoredChunk } from './store.js';

export interface Hit extends StoredChunk {
  score: number;
  /** Waar de treffer vandaan komt — handig om retrieval te debuggen. */
  from: { keyword: number | null; vector: number | null };
}

/** Reciprocal Rank Fusion: rangnummers fuseren, niet scores op verschillende schalen. */
const RRF_K = 60;

/**
 * De leeftijdsweging, als factor op de gefuseerde score.
 *
 * `w` loopt van 1 (nu) naar 0,5 op de halfwaardetijd; de factor daaromheen
 * loopt van `1 + boost` via `1` naar `1 - boost`. Het middelpunt ligt op 1,
 * zodat een pagina zonder datum neutraal is: met een factor die alleen omhoog
 * kan, zou elk gedateerd item elke gecrawlde pagina verslaan puur omdat het een
 * datum draagt.
 *
 * Het is bewust een herweging van wat al gevonden is en geen derde
 * kandidatenlijst. Een gloednieuw maar irrelevant item kan de top-K daarmee
 * niet binnenkomen, alleen erbinnen stijgen.
 */
export function recencyFactor(
  sourceUpdated: number | null,
  boost: number,
  halfLifeDays: number,
  nu = Date.now(),
): number {
  if (!boost || sourceUpdated === null) return 1;
  const dagen = Math.max(0, (nu - sourceUpdated) / 86_400_000);
  const w = Math.exp((-Math.LN2 * dagen) / halfLifeDays);
  return 1 + boost * (2 * w - 1);
}

/**
 * `sources` beperkt het zoeken tot een selectie bron-id's; `null` betekent
 * alles. Bewust `null` en niet "de lege verzameling": wie niets selecteert
 * bedoelt niet "zoek in niets", en een lege set zou stilzwijgend nul bronnen
 * opleveren met een antwoord dat zegt dat de bron er niets over zegt.
 */
export async function search(
  question: string,
  cfg: AppConfig,
  store: Store,
  sources: Set<string> | null = null,
): Promise<Hit[]> {
  const trimmed = question.trim();
  if (!trimmed) return [];

  const candidates = Math.max(cfg.search.topK, cfg.search.candidates);
  // De vraag moet in dezelfde vectorruimte belanden als de fragmenten, dus ook
  // bij een kant-en-klare index is hier een embed-endpoint nodig. Ontbreekt het,
  // dan blijft alleen de trefwoordhelft over — dat werkt, maar het is niet meer
  // hetzelfde product, en `connect()` zegt dat bij het opstarten hardop.
  const embedModel = embedModelName(cfg);
  const [queryVec] = hasEmbedProvider(cfg) ? await embed(cfg, [trimmed]) : [];
  // Alleen vectoren van hét model waarmee we nu embedden: anders worden na een
  // halve modelwissel twee verschillende vectorruimtes met elkaar vergeleken.
  const vectorHits =
    queryVec && embedModel ? store.vectorSearch(queryVec, candidates, embedModel, sources) : [];
  const keywordHits = store.keywordSearch(trimmed, candidates, sources);

  const fused = new Map<number, { score: number; keyword: number | null; vector: number | null }>();
  const add = (
    hits: { id: number; score: number }[],
    field: 'keyword' | 'vector',
    weight: number,
  ) => {
    hits.forEach((hit, rank) => {
      const entry = fused.get(hit.id) ?? { score: 0, keyword: null, vector: null };
      entry.score += weight / (RRF_K + rank + 1);
      entry[field] = rank + 1;
      fused.set(hit.id, entry);
    });
  };
  // Beide op 1,0 — de standaardvorm van RRF. Met 0,7 voor trefwoorden kon een
  // fragment dat alléén door BM25 gevonden werd de top-8 nooit halen: zijn
  // maximum was 0,7/61 = 0,01148, terwijl een vectortreffer op plek 8 al
  // 1/68 = 0,01471 scoort. Een exacte match op een foutcode of API-naam die de
  // embedding niet herkent, was daarmee onzichtbaar — precies het geval waar
  // de trefwoordhelft voor bestaat.
  add(vectorHits, 'vector', 1.0);
  add(keywordHits, 'keyword', 1.0);

  const ranked = [...fused.entries()];

  // Eerst ophalen, dán wegen, dán afkappen. Twee redenen om in deze volgorde te
  // werken. Een id dat inmiddels weg is (een push tussendoor) zou anders een
  // plek in de top-K bezetten en daarna verdwijnen, waardoor er minder
  // resultaten overblijven dan er goede kandidaten waren. En de leeftijd zit in
  // de fragmentrij, dus vóór `getChunks` valt er niets te wegen.
  const chunks = store.getChunks(ranked.map(([id]) => id));
  const { recencyBoost, recencyHalfLifeDays, minScore, topK } = cfg.search;
  const nu = Date.now();

  const gewogen: Hit[] = [];
  for (const [id, meta] of ranked) {
    const chunk = chunks.get(id);
    if (!chunk) continue;
    // De ondergrens geldt op de gefuseerde score, vóór de weging: anders
    // verschuift hij mee met de leeftijd en betekent dezelfde `minScore` per
    // fragment iets anders.
    if (meta.score < minScore) continue;
    const factor = recencyFactor(chunk.sourceUpdated, recencyBoost, recencyHalfLifeDays, nu);
    gewogen.push({
      ...chunk,
      score: meta.score * factor,
      from: { keyword: meta.keyword, vector: meta.vector },
    });
  }

  gewogen.sort((a, b) => b.score - a.score);
  return gewogen.slice(0, topK);
}

/**
 * Een verwijzing onder een antwoord. Heet `Citation` en niet `Source`, omdat
 * `Source` sinds de bronnen-omzetting de *herkomst* is die in `sources[]` van
 * de config staat. Twee betekenissen voor één woord in dezelfde codebase is
 * hoe je later het verkeerde ding aanpast.
 */
export interface Citation {
  n: number;
  /** Met `#kopje` erachter: springt naar de passage waar het fragment stond. */
  url: string;
  /**
   * De pagina zonder anker. Meerdere fragmenten van dezelfde pagina leveren
   * meerdere bronnen op; de UI groepeert daarop, zodat de lijst onder het
   * antwoord de pagina's noemt en niet dezelfde pagina vier keer.
   */
  pageUrl: string;
  title: string;
  heading: string;
  snippet: string;
  /**
   * Het label van de bron. Met meerdere bronnen in één index is "waar komt dit
   * vandaan?" niet te beantwoorden met alleen een paginatitel: twee bronnen
   * kunnen prima allebei een pagina "Aan de slag" hebben.
   */
  source: string;
}

/** De fragmenten die de LLM krijgt, plus de verwijzingen die de UI toont. */
export function buildCitations(hits: Hit[]): Citation[] {
  return hits.map((hit, i) => ({
    n: i + 1,
    url: hit.anchorUrl,
    pageUrl: hit.url,
    title: hit.pageTitle,
    heading: hit.heading,
    snippet: hit.text.slice(0, 240).trim(),
    source: hit.sourceTitle,
  }));
}
