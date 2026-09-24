import type { AppConfig } from './config.js';
import { embed, resolveEmbedModel, hasEmbedProvider } from './provider.js';
import type { Store, StoredChunk } from './store.js';
import { QueryCache } from './query-cache.js';
import type { SearchWorker } from './search-worker-client.js';

const queryCache = new QueryCache<Float32Array>();

export interface Hit extends StoredChunk {
  score: number;
  /** Waar de treffer vandaan komt — handig om retrieval te debuggen. */
  from: { keyword: number | null; vector: number | null };
}

/** Alleen identieke passages van dezelfde pagina én kop zijn redundant. */
export function passageKey(hit: StoredChunk): string {
  return JSON.stringify([hit.source, hit.pageId ?? hit.url, hit.heading, hit.text.trim()]);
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
 * kandidatenlijst. De datum voegt geen kandidaat toe, maar verandert wel de
 * volgorde vóór de top-K wordt gekozen. Relevantie hangt dus ook af van de
 * kwaliteit van de oorspronkelijke trefwoord- en vectorkandidaten.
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
  store: Store | SearchWorker,
  sources: Set<string> | null = null,
  signal?: AbortSignal,
): Promise<Hit[]> {
  const trimmed = question.trim();
  if (!trimmed) return [];

  const candidates = Math.max(cfg.search.topK, cfg.search.candidates);
  // De vraag moet in dezelfde vectorruimte belanden als de fragmenten, dus ook
  // bij een kant-en-klare index is hier een embed-endpoint nodig. Ontbreekt het,
  // dan blijft alleen de trefwoordhelft over — dat werkt, maar het is niet meer
  // hetzelfde product, en `connect()` zegt dat bij het opstarten hardop.
  signal?.throwIfAborted();
  const embedModel = await resolveEmbedModel(cfg);
  signal?.throwIfAborted();
  const key = JSON.stringify([cfg.embed?.host, cfg.embed?.protocol, embedModel, trimmed]);
  const queryVec = hasEmbedProvider(cfg) ? await queryCache.get(key, async (sharedSignal) => {
    const [vec] = await embed(cfg, [trimmed], sharedSignal);
    return vec!;
  }, signal) : null;
  signal?.throwIfAborted();
  // Alleen bij te weinig unieke passages bijhalen, met een harde bovengrens.
  // Vraagvector wordt één keer gemaakt; iedere ronde gebruikt één DB-snapshot.
  const ceiling = Math.max(candidates, Math.min(4096, candidates * 8));
  for (let limit = candidates; ; limit = Math.min(ceiling, limit * 2)) {
    const result = await store.searchCandidates(trimmed, queryVec, limit, embedModel, sources,
      signal);
    signal?.throwIfAborted();
    const vectorHits = result.vectorHits.filter((hit) => hit.score >= cfg.search.minVectorScore);
    const keywordHits = result.keywordHits;

    const chunks = result.chunks;
    const representatives = new Map<string, number>();
    const fused = new Map<number, { score: number; keyword: number | null; vector: number | null }>();
    const add = (
      hits: { id: number; score: number }[],
      field: 'keyword' | 'vector',
      weight: number,
    ) => {
      const seen = new Set<string>();
      let rank = 0;
      for (const hit of hits) {
        const chunk = chunks.get(hit.id);
        if (!chunk) continue;
        const key = passageKey(chunk);
        if (seen.has(key)) continue;
        seen.add(key);
        const id = representatives.get(key) ?? hit.id;
        representatives.set(key, id);
        const entry = fused.get(id) ?? { score: 0, keyword: null, vector: null };
        entry.score += weight / (RRF_K + ++rank);
        entry[field] = rank;
        fused.set(id, entry);
      }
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

    // Eerst ophalen, dán wegen, dán afkappen: de leeftijd zit in de fragmentrij,
    // dus vóór `getChunks` valt er niets te wegen.
    //
    // De tweede reden die hier stond — een id dat inmiddels weg is zou een plek
    // in de top-K bezetten — geldt niet meer. `searchCandidates` doet alles in
    // één snapshot, dus `chunks` bevat per definitie de unie van beide
    // treffer-lijsten. De `if (!chunk) continue` hieronder en die in `add` zijn
    // daarmee onbereikbaar; ze blijven staan als goedkope vangregel, maar
    // verdedig de volgorde er niet mee.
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
    const hits = gewogen.slice(0, topK);
    const exhausted = keywordHits.length < limit &&
      (result.vectorHits.length < limit || vectorHits.length < result.vectorHits.length);
    if (hits.length >= topK || exhausted || limit >= ceiling) return hits;
  }
}

/**
 * Een verwijzing onder een antwoord. Heet `Citation` en niet `Source`, omdat
 * `Source` sinds de bronnen-omzetting de *herkomst* is die in `sources[]` van
 * de config staat. Twee betekenissen voor één woord in dezelfde codebase is
 * hoe je later het verkeerde ding aanpast.
 */
export interface Citation {
  n: number;
  pageId?: number;
  sourceId?: string;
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

/**
 * De fragmenten die de LLM krijgt, plus de verwijzingen die de UI toont.
 *
 * `compact` laat `heading` en `snippet` weg. Die twee stammen uit de tijd dat
 * de lijst per frágment een kaartje toonde; sinds hij per pagina groepeert
 * leest de frontend ze niet meer. Over de SSE waren ze bij `topK: 8` ruim 2 KB
 * per vraag die alleen verstuurd werd om weggegooid te worden. `/api/search`
 * geeft ze wél, want dat is de losse zoek-API en daar kan een afnemer ze
 * gebruiken.
 */
export function buildCitations(hits: Hit[], opties: { compact?: boolean } = {}): Citation[] {
  return hits.map((hit, i) => ({
    n: i + 1,
    pageId: hit.pageId,
    sourceId: hit.source,
    url: hit.anchorUrl,
    pageUrl: hit.url,
    title: hit.pageTitle,
    heading: opties.compact ? '' : hit.heading,
    snippet: opties.compact ? '' : hit.text.slice(0, 240).trim(),
    source: hit.sourceTitle,
  }));
}
