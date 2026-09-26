import type { AppConfig } from './config.js';
import { embed, resolveEmbedModel, hasEmbedProvider } from './provider.js';
import type { Store, StoredChunk } from './store.js';
import { QueryCache } from './query-cache.js';
import type { SearchWorker } from './search-worker-client.js';

const queryCache = new QueryCache<Float32Array>();

export interface Hit extends StoredChunk {
  score: number;
  /** Where the hit comes from — handy for debugging retrieval. */
  from: { keyword: number | null; vector: number | null };
}

/** Only identical passages from the same page and heading are redundant. */
export function passageKey(hit: Pick<StoredChunk, 'source' | 'pageId' | 'url' | 'heading' | 'text'>): string {
  return JSON.stringify([hit.source, hit.pageId ?? hit.url, hit.heading, hit.text.trim()]);
}

/** Reciprocal Rank Fusion: fuse ranks, not scores on different scales. */
const RRF_K = 60;

/**
 * Reciprocal Rank Fusion of several hit lists.
 *
 * Three things sit in one loop here and every one of them is an off-by-one
 * waiting to happen. Deduplication happens on `passageKey` and therefore on
 * identical text within the same page and section. The rank only advances for
 * chunks that stay: a discarded duplicate must not consume a place, otherwise
 * everything below it drops a rung for no reason. And the first id seen is the
 * representative of that passage, so that both lists add up on the same row
 * instead of producing two half scores.
 *
 * The score is `weight / (RRF_K + rank)`, with rank starting at 1.
 */
export function rrfFuse(
  lists: { hits: readonly { id: number; score: number }[]; field: 'keyword' | 'vector'; weight: number }[],
  chunks: Map<number, Pick<StoredChunk, 'source' | 'pageId' | 'url' | 'heading' | 'text'>>,
  k = RRF_K,
): Map<number, { score: number; keyword: number | null; vector: number | null }> {
  const representatives = new Map<string, number>();
  const fused = new Map<number, { score: number; keyword: number | null; vector: number | null }>();
  for (const { hits, field, weight } of lists) {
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
      entry.score += weight / (k + ++rank);
      entry[field] = rank;
      fused.set(id, entry);
    }
  }
  return fused;
}

/**
 * Is there nothing left to fetch?
 *
 * This is the only brake on the `for (;;)` that doubles the candidate budget,
 * next to the ceiling. If the keyword side yielded fewer than `limit`, then the
 * index is exhausted there. The same holds for the vector side, but with one
 * extra case: if it did return `limit` rows and some of those dropped out on
 * `minVectorScore`, then fetching more is pointless — those next rows score
 * lower by definition and drop out too.
 */
export function isExhausted(
  keywords: number,
  rawVectors: number,
  filteredVectors: number,
  limit: number,
): boolean {
  return keywords < limit && (rawVectors < limit || filteredVectors < rawVectors);
}

/**
 * The recency weighting, as a factor on the fused score.
 *
 * `w` runs from 1 (now) to 0.5 at the half-life; the factor around it runs from
 * `1 + boost` through `1` to `1 - boost`. The midpoint lies at 1, so that a
 * page without a date is neutral: with a factor that can only go up, every
 * dated item would beat every crawled page purely because it carries a date.
 *
 * It is deliberately a reweighting of what has already been found and not a
 * third candidate list. The date adds no candidate, but it does change the
 * order before the top-K is chosen. Relevance therefore also depends on the
 * quality of the original keyword and vector candidates.
 */
export function recencyFactor(
  sourceUpdated: number | null,
  boost: number,
  halfLifeDays: number,
  now = Date.now(),
): number {
  if (!boost || sourceUpdated === null) return 1;
  const days = Math.max(0, (now - sourceUpdated) / 86_400_000);
  const w = Math.exp((-Math.LN2 * days) / halfLifeDays);
  return 1 + boost * (2 * w - 1);
}

/**
 * `sources` limits the search to a selection of source ids; `null` means
 * everything. Deliberately `null` and not "the empty set": whoever selects
 * nothing does not mean "search in nothing", and an empty set would silently
 * yield zero sources with an answer saying that the source says nothing about it.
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
  // The question has to end up in the same vector space as the chunks, so even
  // with a ready-made index an embed endpoint is needed here. If it is missing,
  // only the keyword half is left — that works, but it is no longer the same
  // product, and `connect()` says so out loud at startup.
  signal?.throwIfAborted();
  const embedModel = await resolveEmbedModel(cfg);
  signal?.throwIfAborted();
  const key = JSON.stringify([cfg.embed?.host, cfg.embed?.protocol, embedModel, trimmed]);
  const queryVec = hasEmbedProvider(cfg) ? await queryCache.get(key, async (sharedSignal) => {
    const [vec] = await embed(cfg, [trimmed], sharedSignal);
    return vec!;
  }, signal) : null;
  signal?.throwIfAborted();
  // Only fetch more when there are too few unique passages, with a hard upper
  // bound. The question vector is made once; every round uses one DB snapshot.
  const ceiling = Math.max(candidates, Math.min(4096, candidates * 8));
  for (let limit = candidates; ; limit = Math.min(ceiling, limit * 2)) {
    const result = await store.searchCandidates(trimmed, queryVec, limit, embedModel, sources,
      signal);
    signal?.throwIfAborted();
    const vectorHits = result.vectorHits.filter((hit) => hit.score >= cfg.search.minVectorScore);
    const keywordHits = result.keywordHits;

    const chunks = result.chunks;
    // Both at 1.0 — the standard form of RRF. With 0.7 for keywords, a chunk
    // that was found only by BM25 could never make the top-8: its maximum was
    // 0.7/61 = 0.01148, while a vector hit in position 8 already scores
    // 1/68 = 0.01471. An exact match on an error code or API name that the
    // embedding does not recognize was invisible that way — precisely the case
    // the keyword half exists for.
    const ranked = [...rrfFuse([
      { hits: vectorHits, field: 'vector', weight: 1.0 },
      { hits: keywordHits, field: 'keyword', weight: 1.0 },
    ], chunks).entries()];

    // First fetch, then weigh, then truncate: the age sits in the chunk row, so
    // before `getChunks` there is nothing to weigh.
    //
    // The second reason that used to stand here — an id that is gone by now
    // would occupy a place in the top-K — no longer applies. `searchCandidates`
    // does everything in one snapshot, so `chunks` contains by definition the
    // union of both hit lists. The `if (!chunk) continue` below and the one in
    // `add` are therefore unreachable; they stay as a cheap safety net, but do
    // not defend the order with them.
    const { recencyBoost, recencyHalfLifeDays, minScore, topK } = cfg.search;
    const now = Date.now();

    const weighted: Hit[] = [];
    for (const [id, meta] of ranked) {
      const chunk = chunks.get(id);
      if (!chunk) continue;
      // The lower bound applies to the fused score, before the weighting:
      // otherwise it shifts along with the age and the same `minScore` means
      // something different per chunk.
      if (meta.score < minScore) continue;
      const factor = recencyFactor(chunk.sourceUpdated, recencyBoost, recencyHalfLifeDays, now);
      weighted.push({
        ...chunk,
        score: meta.score * factor,
        from: { keyword: meta.keyword, vector: meta.vector },
      });
    }

    weighted.sort((a, b) => b.score - a.score);
    const hits = weighted.slice(0, topK);
    const exhausted = isExhausted(keywordHits.length, result.vectorHits.length, vectorHits.length, limit);
    if (hits.length >= topK || exhausted || limit >= ceiling) return hits;
  }
}

/**
 * A citation under an answer. It is called `Citation` and not `Source`, because
 * since the sources conversion `Source` is the *origin* that lives in
 * `sources[]` of the config. Two meanings for one word in the same codebase is
 * how you end up changing the wrong thing later.
 */
export interface Citation {
  n: number;
  pageId?: number;
  sourceId?: string;
  /** With `#heading` appended: jumps to the passage where the chunk stood. */
  url: string;
  /**
   * The page without an anchor. Several chunks from the same page yield several
   * citations; the UI groups on this, so that the list under the answer names
   * the pages and not the same page four times.
   */
  pageUrl: string;
  title: string;
  heading: string;
  snippet: string;
  /**
   * The label of the source. With several sources in one index, "where does this
   * come from?" cannot be answered with a page title alone: two sources can
   * perfectly well both have a page "Getting started".
   */
  source: string;
}

/**
 * The chunks the LLM gets, plus the citations the UI shows.
 *
 * `compact` leaves out `heading` and `snippet`. Those two date from the time
 * when the list showed a card per chunk; since it groups per page the frontend
 * no longer reads them. Over the SSE they were well over 2 KB per question at
 * `topK: 8`, sent only to be thrown away. `/api/search` does give them, because
 * that is the standalone search API and there a consumer can use them.
 */
export function buildCitations(hits: Hit[], options: { compact?: boolean } = {}): Citation[] {
  return hits.map((hit, i) => ({
    n: i + 1,
    pageId: hit.pageId,
    sourceId: hit.source,
    url: hit.anchorUrl,
    pageUrl: hit.url,
    title: hit.pageTitle,
    heading: options.compact ? '' : hit.heading,
    snippet: options.compact ? '' : hit.text.slice(0, 240).trim(),
    source: hit.sourceTitle,
  }));
}
