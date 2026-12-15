import type { AppConfig } from './config.js';
import { resolveEmbedModel, hasEmbedProvider } from './provider.js';
import { embedQuestion } from './embed-batcher.js';
import { passageDigest, type PassageRef, type Store, type StoredChunk } from './store.js';
import { QueryCache } from './query-cache.js';
import type { SourceAccess } from './authz.js';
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

/** `passageKey` for a `PassageRef`: the digest of the text stands in for the text. */
export function passageRefKey(ref: Pick<PassageRef, 'source' | 'pageId' | 'heading' | 'digest'>): string {
  return JSON.stringify([ref.source, ref.pageId, ref.heading, `#${ref.digest}`]);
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
export function rrfFuse<T = Pick<StoredChunk, 'source' | 'pageId' | 'url' | 'heading' | 'text'>>(
  lists: { hits: readonly { id: number; score: number }[]; field: 'keyword' | 'vector'; weight: number }[],
  chunks: Map<number, T>,
  k = RRF_K,
  keyOf: (chunk: T) => string = passageKey as unknown as (chunk: T) => string,
): Map<number, { score: number; keyword: number | null; vector: number | null }> {
  const representatives = new Map<string, number>();
  const fused = new Map<number, { score: number; keyword: number | null; vector: number | null }>();
  for (const { hits, field, weight } of lists) {
    const seen = new Set<string>();
    let rank = 0;
    for (const hit of hits) {
      const chunk = chunks.get(hit.id);
      if (!chunk) continue;
      const key = keyOf(chunk);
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

export interface RankedCandidate { id: number; score: number; keyword: number | null; vector: number | null }

/**
 * The widening rounds of `search()`, on lists that were fetched once.
 *
 * Only fetch more when there are too few unique passages, with a hard upper
 * bound: the candidate budget starts at `candidates` and doubles up to
 * `ceiling`. That loop used to call the store once per round, and every round
 * redid the whole vector scan and keyword query — up to four times per
 * question, for rounds that only differ in `LIMIT`. A top-K with `LIMIT n` is
 * the first `n` of the same ranking with a larger limit, so the lists are now
 * fetched once at the ceiling and each round takes a prefix. What a round sees
 * is exactly what the old round fetched.
 *
 * Per round: `minVectorScore` filters the cosine before RRF; `minScore`
 * applies to the fused score before the recency weighting (otherwise it shifts
 * with the age and means something different per chunk); then weigh, sort, and
 * only then truncate — the age is part of what decides the top-K.
 *
 * A round needs a `PassageRef` for every id in its prefixes, and only the
 * first round's come with the lists. When a round finds ids without one it
 * stops and names them (`missing`); the caller fetches those and calls again.
 * An id that is not in the index any more is not missing: the store simply
 * returns no ref for it, and the caller passes it in `gone`.
 */
export function rankCandidates(
  lists: {
    vectorHits: readonly { id: number; score: number }[];
    keywordHits: readonly { id: number; score: number }[];
  },
  passages: Map<number, PassageRef>,
  options: Pick<AppConfig['search'], 'topK' | 'minScore' | 'minVectorScore' | 'recencyBoost' | 'recencyHalfLifeDays'>
    & { candidates: number; ceiling: number },
  now = Date.now(),
  gone: ReadonlySet<number> = new Set(),
): { hits: RankedCandidate[] } | { missing: number[] } {
  const { recencyBoost, recencyHalfLifeDays, minScore, minVectorScore, topK, candidates, ceiling } = options;
  for (let limit = candidates; ; limit = Math.min(ceiling, limit * 2)) {
    const rawVectors = lists.vectorHits.slice(0, limit);
    const vectorHits = rawVectors.filter((hit) => hit.score >= minVectorScore);
    const keywordHits = lists.keywordHits.slice(0, limit);
    const missing = [...new Set([...vectorHits, ...keywordHits].map((hit) => hit.id))]
      .filter((id) => !passages.has(id) && !gone.has(id));
    if (missing.length) return { missing };
    // Both at 1.0 — the standard form of RRF. With 0.7 for keywords, a chunk
    // that was found only by BM25 could never make the top-8: its maximum was
    // 0.7/61 = 0.01148, while a vector hit in position 8 already scores
    // 1/68 = 0.01471. An exact match on an error code or API name that the
    // embedding does not recognize was invisible that way — precisely the case
    // the keyword half exists for.
    const fused = rrfFuse([
      { hits: vectorHits, field: 'vector', weight: 1.0 },
      { hits: keywordHits, field: 'keyword', weight: 1.0 },
    ], passages, RRF_K, passageRefKey);
    const weighted: RankedCandidate[] = [];
    let uniqueVector = 0, uniqueKeyword = 0;
    for (const [id, meta] of fused) {
      if (meta.vector !== null) uniqueVector = Math.max(uniqueVector, meta.vector);
      if (meta.keyword !== null) uniqueKeyword = Math.max(uniqueKeyword, meta.keyword);
      const ref = passages.get(id);
      if (!ref || meta.score < minScore) continue;
      const factor = recencyFactor(ref.sourceUpdated, recencyBoost, recencyHalfLifeDays, now);
      weighted.push({ id, score: meta.score * factor, keyword: meta.keyword, vector: meta.vector });
    }
    weighted.sort((a, b) => b.score - a.score);
    const hits = weighted.slice(0, topK);
    const exhausted = isExhausted(keywordHits.length, rawVectors.length, vectorHits.length, limit);
    if (hits.length >= topK || exhausted || limit >= ceiling) return { hits };
    const growing = {
      vector: rawVectors.length >= limit && vectorHits.length === rawVectors.length,
      keyword: keywordHits.length >= limit,
    };
    if (widenedBest({ vector: uniqueVector, keyword: uniqueKeyword }, growing) < minScore) return { hits };
  }
}

/**
 * The highest fused score a widening round can still give a passage that
 * was not already scored, given how many unique passages each list holds so
 * far and whether it can grow. With `search.minScore` above that, more rounds
 * only fetch passages that are filtered out again — up to three of them, each
 * looking up hundreds of refs.
 *
 * Not `2 / (RRF_K + limit + 1)`: a passage at rank 1 in one list that was not
 * yet in the other can still gain a place there, and `1/61 + 1/(61 + n)`
 * may pass a `minScore` that `1/61` alone did not. Ranks count unique
 * passages (`rrfFuse`), so a new one ranks at least one below the current
 * unique count, which may be below the prefix length.
 */
export function widenedBest(
  unique: { vector: number; keyword: number },
  growing: { vector: boolean; keyword: boolean },
): number {
  const best = (n: number) => 1 / (RRF_K + 1) + 1 / (RRF_K + n + 1);
  return Math.max(growing.vector ? best(unique.vector) : 0, growing.keyword ? best(unique.keyword) : 0);
}

/**
 * Full rows for the ranked candidates, checked against what was ranked.
 *
 * The rows come from a second round trip and therefore from a later snapshot.
 * A chunk that is gone, or whose id now holds other text (SQLite hands out the
 * highest rowids again after a delete), is `stale`: it is left out, and the
 * caller searches again rather than cite text nobody ranked.
 */
export function attachChunks(
  ranked: readonly RankedCandidate[],
  passages: Map<number, PassageRef>,
  chunks: Map<number, StoredChunk>,
): { hits: Hit[]; stale: boolean } {
  const hits: Hit[] = [];
  let stale = false;
  for (const candidate of ranked) {
    const chunk = chunks.get(candidate.id);
    const ref = passages.get(candidate.id);
    if (!chunk || !ref || chunk.source !== ref.source || chunk.heading !== ref.heading ||
        chunk.pageId !== ref.pageId || passageDigest(chunk.text) !== ref.digest) {
      stale = true;
      continue;
    }
    hits.push({ ...chunk, score: candidate.score, from: { keyword: candidate.keyword, vector: candidate.vector } });
  }
  return { hits, stale };
}

/** How often `search()` starts over when the index changed between its two reads. */
const SEARCH_ATTEMPTS = 3;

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
  onIndexStart?: () => void,
  access?: SourceAccess,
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
  const queryVec = hasEmbedProvider(cfg) ? await queryCache.get(key,
    (sharedSignal) => embedQuestion(cfg, trimmed, sharedSignal), signal) : null;
  signal?.throwIfAborted();
  onIndexStart?.();
  // The question vector is made once; the candidate lists are fetched once, at
  // the ceiling, in one DB snapshot (see `rankCandidates`).
  const ceiling = Math.max(candidates, Math.min(4096, candidates * 8));
  const options = { ...cfg.search, candidates, ceiling };
  const now = Date.now();
  for (let attempt = 1; ; attempt++) {
    const last = attempt >= SEARCH_ATTEMPTS;
    const lists = await store.searchPassages(trimmed, queryVec, ceiling, embedModel, sources, candidates, signal, access);
    signal?.throwIfAborted();
    const passages = new Map(lists.passages);
    const gone = new Set<number>();
    let ranked: RankedCandidate[] | null = null;
    while (!ranked) {
      const round = rankCandidates(lists, passages, options, now, gone);
      if ('hits' in round) { ranked = round.hits; break; }
      const more = await store.passageRefs(round.missing, signal);
      signal?.throwIfAborted();
      // Refs from a later snapshot next to lists from an earlier one would
      // fuse ranks computed for one text with the identity of another.
      if (more.stamp !== lists.stamp) {
        if (!last) break;
        // On the final attempt, skip the unverified ids rather than mix refs
        // from a newer snapshot into ranks from an older one.
        for (const id of round.missing) gone.add(id);
        continue;
      }
      for (const id of round.missing) {
        const ref = more.passages.get(id);
        if (ref) passages.set(id, ref);
        else gone.add(id);
      }
    }
    if (!ranked) continue;
    // Text only for what made the top-K; see `attachChunks` for why the rows
    // are checked against the digests they were ranked with.
    const chunks = ranked.length ? await store.getChunks(ranked.map((hit) => hit.id), signal, access) : new Map<number, StoredChunk>();
    signal?.throwIfAborted();
    const { hits, stale } = attachChunks(ranked, passages, chunks);
    if (!stale || last) return hits;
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
