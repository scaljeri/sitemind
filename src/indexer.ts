import type { AppConfig } from './config.js';
import { embeddableText } from './chunk.js';
import { runJob } from './extract-pool.js';
import type { ExtractedChunks } from './extract-job.js';
import { resolveEmbedModel } from './provider.js';
import { ModelOutputError } from './model.js';
import { dimensionError } from './embed-parse.js';
import { embedDocuments } from './embed-batcher.js';
import { EmbedDimensionConflict, type Store } from './store.js';

export { dimensionError } from './embed-parse.js';

/**
 * What is left of the indexer: one page from HTML to chunks with vectors, and
 * writing those away.
 *
 * The run loop, the fetching, the reading of a directory, the freshness rule on
 * `maxAgeHours`, the cleanup safeguards and `CrawlSummary` are gone from here.
 * Those were about *fetching*, and the app does not do that any more — a script
 * fetches and pushes to `POST /api/upload/:source`. What remains is
 * understanding and storing, and that is exactly what every source has in common.
 */

export interface IndexedPage {
  chunks: number;
  /** The lion's share of the time; the uploader adds these three up. */
  embedMs: number;
  extractMs: number;
  storeMs: number;
  embeddedChunks: number;
  reusedChunks: number;
}

/**
 * The page exists, but yields no text. A separate outcome and not an error: the
 * provider did nothing wrong, there simply is nothing in it.
 */
export interface EmptyPage {
  empty: true;
}

export type IndexResult = IndexedPage | EmptyPage;

export function isEmpty(result: IndexResult): result is EmptyPage {
  return 'empty' in result;
}

/**
 * Extraction → chunking → embedding → storing, for one page.
 *
 * `sourceUpdated` is what the source itself says about the last change, or
 * `null` if it says nothing. It is only passed on here; whether an unchanged
 * page even gets this far is decided by the push path.
 */
/**
 * Do reused and new vectors clash in their length?
 *
 * The comparison is against the first newly generated vector, not against
 * `vectors[0]` — that one may be reused and therefore come from the old model.
 * `vectors` is moreover sparsely filled (assigned by index), so `.some()` skips
 * the gaps; that is exactly the intention, and it breaks the moment someone
 * turns it into an ordinary `for` loop.
 *
 * The consequence of a missed clash is the worst kind: `vectorSearch` silently
 * skips blocks with a deviating dimension, so searching on meaning yields only
 * a handful of pages while BM25 just keeps working.
 */
export function dimensionConflict(vectors: Float32Array[], firstNewIndex: number): boolean {
  const size = vectors[firstNewIndex]?.length;
  if (size === undefined) return false;
  return vectors.some((v) => v.length !== size);
}

export async function indexPage(
  page: {
    url: string;
    html: string;
    sourceUpdated?: number | null;
    /** Fingerprint of the content; a next upload is skipped on this. */
    contentHash?: string | null;
    inputHash?: string | null;
    force?: boolean;
    /** The id the source gives this item; the identity within that source. */
    externalId?: string | null;
    /** `html` already extracted and chunked (the `item` job in `ingest.ts`). */
    extracted?: ExtractedChunks;
  },
  source: string,
  cfg: AppConfig,
  store: Store,
  signal?: AbortSignal,
): Promise<IndexResult> {
  signal?.throwIfAborted();
  const start = Date.now();
  // Off the main thread when the page is large; see `extract-pool.ts`.
  const { page: extracted, chunks } = page.extracted ?? await runJob(
    { kind: 'chunks', url: page.url, html: page.html, chunk: cfg.chunk }, signal);

  if (!chunks.length) {
    // A failed extraction is not an order to delete. Keep the existing version;
    // only a successful indexing or an explicit DELETE replaces it.
    return { empty: true };
  }

  const extractMs = Date.now() - start;
  const embedStart = Date.now();
  // Once, and after resolving. With an empty `embed.model` (choose
  // automatically) `embedModelName()` still returns '', while the name further
  // on is filled in: the reuse lookup then searched on the wrong name and found
  // nothing, after which every page needlessly re-embedded on the first run.
  const model = await resolveEmbedModel(cfg);
  const reusable = cfg.embed && !page.force
    ? store.reusableEmbeddings({ source, externalId: page.externalId, url: page.url }, model)
    : new Map<string, Float32Array>();
  const vectors: Float32Array[] = [];
  const missing: { index: number; text: string }[] = [];
  if (cfg.embed) chunks.forEach((chunk, index) => {
    const text = embeddableText(chunk);
    const existing = reusable.get(text);
    if (existing) vectors[index] = existing;
    else missing.push({ index, text });
  });
  // Read after embedding, not before: another page may pin it meanwhile.
  const pinnedDim = () => cfg.embed ? Number(store.getMeta(`embedDim:${model}`) ?? 0) : 0;
  // All missing texts in one call. Slicing them here and awaiting slice after
  // slice kept a large page at one batch in flight, while the batcher already
  // cuts to `embedBatchSize`/`embedBatchBytes` and fills every document slot
  // (`documentSlots`) on its own.
  if (missing.length) {
    const generated = await embedDocuments(cfg, missing.map((c) => c.text), signal);
    missing.forEach((chunk, j) => { vectors[chunk.index] = generated[j]!; });
    // A new dimension against a pinned index fails here, before the
    // re-embed below: that re-embedded every chunk of the page only for the
    // pin check to throw anyway (22 texts for a 21-chunk page, item failed).
    const fresh = generated[0]?.length ?? 0;
    const pinned = fresh ? pinnedDim() : 0;
    if (pinned && fresh !== pinned) throw dimensionError(model, fresh, pinned);
  }
  // On a model change under the same name the dimensions can change. Never mix
  // reused old vectors with new ones in that case; the new ones are fine, so
  // only the reused ones are embedded again.
  if (missing.length && dimensionConflict(vectors, missing[0]!.index)) {
    const isNew = new Set(missing.map((c) => c.index));
    const stale = chunks.map((_, index) => index).filter((index) => !isNew.has(index));
    const generated = await embedDocuments(cfg, stale.map((index) => embeddableText(chunks[index]!)), signal);
    stale.forEach((index, j) => { vectors[index] = generated[j]!; });
    reusable.clear();
  }
  if (vectors.some((v) => v.length !== vectors[0]!.length)) throw new ModelOutputError('Embedding dimensions differ within one document.');
  // The index-wide check. The one above only looks within one document, and
  // `pages.embed_model` is a name — that does not change when the model
  // underneath it does change. If a build with 768 dimensions arrives under the
  // same name, the changed pages get 768 and all the others keep 1024;
  // `vectorSearch` skips blocks with a deviating dimension, so from that moment
  // on vector search only yields that handful of pages.
  // Without an error, without a warning, with BM25 that just keeps working.
  //
  // Checked here before the write, so a deviating page never waits for a
  // group; pinned by `upsertPage` inside the page's own transaction (a bare
  // `setMeta` here was a commit of its own without a revision bump, which the
  // search worker answered with a full cache reset).
  const dim = cfg.embed ? vectors[0]?.length ?? 0 : 0;
  // A page made only of reused vectors gets here without the early check.
  const pinned = dim ? pinnedDim() : 0;
  if (pinned && pinned !== dim) throw dimensionError(model, dim, pinned);
  const embedMs = Date.now() - embedStart;
  const storeStart = Date.now();

  signal?.throwIfAborted();
  // Shares its commit with the pages that finish around the same time; the
  // caller's item lock stays held until that commit. See `group-commit.ts`.
  await store.upsertPageGrouped(
    {
      url: extracted.url,
      source,
      title: extracted.title,
      description: extracted.description,
      language: extracted.language,
      // Empty if there is no embed endpoint: then there are no vectors with
      // this page, and `loadVectors` must not attribute it to a model.
      embedModel: model,
      sourceUpdated: page.sourceUpdated ?? null,
      contentHash: page.contentHash ?? null,
      inputHash: page.inputHash ?? null,
      externalId: page.externalId ?? null,
      embedDim: dim || undefined,
    },
    chunks,
    vectors,
  ).catch((err: unknown) => {
    // Another page pinned a different dimension between the check above and
    // this commit (in the same group, for instance).
    if (err instanceof EmbedDimensionConflict) throw dimensionError(err.model, err.dim, err.known);
    throw err;
  });

  return {
    chunks: chunks.length,
    embedMs,
    extractMs,
    storeMs: Date.now() - storeStart,
    embeddedChunks: cfg.embed ? (reusable.size ? missing.length : chunks.length) : 0,
    reusedChunks: cfg.embed && reusable.size ? chunks.length - missing.length : 0,
  };
}
