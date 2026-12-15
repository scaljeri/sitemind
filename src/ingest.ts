import type { AppConfig } from './config.js';
import type { Store } from './store.js';
import { indexPage, isEmpty } from './indexer.js';
import { resolveEmbedModel } from './provider.js';
import { itemHash, inputHash, type UploadItem } from './upload.js';
import { runJob, trackIngest } from './extract-pool.js';
import { WorkQueue } from './work-queue.js';

const locks = new WeakMap<Store, Map<string, { queue: WorkQueue; users: number }>>();

export async function withItemLock<T>(store: Store, source: string, id: string, work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  let map = locks.get(store);
  if (!map) { map = new Map(); locks.set(store, map); }
  const key = JSON.stringify([source, id]);
  let entry = map.get(key);
  if (!entry) { entry = { queue: new WorkQueue(1, 64), users: 0 }; map.set(key, entry); }
  entry.users++;
  try { return await entry.queue.run(work, signal); }
  finally { if (--entry.users === 0) map.delete(key); }
}

/**
 * Raise this whenever extraction or chunking changes what the same document
 * turns into — a new block rule in `extract.ts`, a different split in
 * `chunk.ts`. The content hashes cover the document, not the app's reading of
 * it, so without this bump every unchanged item is skipped forever and keeps
 * its chunks from the old code. See `indexFingerprint`.
 */
export const EXTRACTOR_VERSION = 5;

/**
 * What, besides the document itself, decides the chunks of a page. Stored in
 * `meta` by `Store.applyIndexFingerprint`; when it differs at startup, the next
 * push re-chunks every page.
 */
export function indexFingerprint(chunk: AppConfig['chunk'], extractorVersion = EXTRACTOR_VERSION): string {
  return JSON.stringify([extractorVersion, chunk.targetChars, chunk.overlapChars, chunk.minChars, chunk.stripTopLevelChrome]);
}

/**
 * May we trust the stored content hash instead of rendering the document again?
 *
 * The same inference that `/api/upload/:source/check` already makes: an equal
 * transport fingerprint (version 1) means an equal title, body and explicit
 * format, and therefore the same document. Without this, a nightly run of 4000
 * items went through `renderMarkdown` 4000 times only to say `skipped` 3980
 * times afterwards.
 *
 * All five conditions are needed. If the stored hash is missing there is
 * nothing to reuse; a different embed model means the vectors have to be redone
 * anyway; and a different URL can change both the derived title and the
 * relative links in the text.
 */
export function decideReuse(
  known: { hash: string | null; inputHash: string | null; embedModel: string | null; url: string } | null,
  url: string,
  fingerprint: string,
  model: string,
  force: boolean,
): { reuseHash: boolean } {
  return {
    reuseHash: !force && known?.hash != null && known.inputHash === fingerprint &&
      known.embedModel === model && known.url === url,
  };
}

/**
 * Is this item already in the index exactly like this? Then only the metadata
 * needs updating, and the vectors stay where they are.
 */
export function isUnchanged(
  known: { hash: string | null; embedModel: string | null; url: string } | null,
  url: string,
  model: string,
  hash: string,
): boolean {
  return Boolean(known && known.url === url && known.embedModel === model && known.hash === hash);
}

/**
 * Will this item be extracted whatever its hash turns out to be? Then the
 * combined `item` job pays: without a stored row or hash, or with `force`,
 * `isUnchanged` can never hold.
 */
export function mustExtract(known: { hash: string | null } | null, force: boolean): boolean {
  return force || !known || known.hash === null;
}

/** The same decision for the API and for tests; metadata does not have to go through the model again. */
export async function ingestItem(item: UploadItem, source: string, cfg: AppConfig, store: Store,
  force = false, signal?: AbortSignal) {
  return trackIngest(() =>
    withItemLock(store, source, item.id, () => ingestUnlocked(item, source, cfg, store, force, signal), signal));
}

async function ingestUnlocked(item: UploadItem, source: string, cfg: AppConfig, store: Store,
  force: boolean, signal?: AbortSignal) {
  const model = await resolveEmbedModel(cfg);
  signal?.throwIfAborted();
  const key = { source, externalId: item.id, url: item.url };
  const known = store.pageState(key);
  const fingerprint = inputHash(item);
  // Rendering and hashing only happen when they have to; see `decideReuse`.
  const { reuseHash } = decideReuse(known, item.url, fingerprint, model, force);
  // Rendering a large markdown body is CPU work of its own; `runJob` moves it
  // off the main thread along with the extraction.
  let rendered: Promise<string> | null = null;
  // An item that is extracted whatever its hash says gets rendering and
  // extracting in one round trip to the pool: two of them per markdown item
  // cost a first upload of 1000 Jira items ~0.5 s of queueing. That is a new
  // item, a forced one, and one whose hash was cleared by a changed
  // `indexFingerprint` — none of those can end in `isUnchanged`. Vector reuse
  // does not care where the chunks came from: `indexPage` matches on text.
  const freshStart = Date.now();
  const fresh = mustExtract(known, force) ? await runJob({ kind: 'item', item, chunk: cfg.chunk }, signal) : null;
  const freshMs = Date.now() - freshStart;
  if (fresh) rendered = Promise.resolve(fresh.document);
  const document = () => (rendered ??= runJob({ kind: 'document', item }, signal));
  const hash = reuseHash ? known!.hash! : itemHash(item, await document());
  // A move can change both the derived title and relative links in the text.
  // Extract again in that case; indexPage reuses unchanged vectors.
  if (!force && isUnchanged(known, item.url, model, hash)) {
    const changed = await store.updatePageMetadataAsync(key, item.url, item.lastUpdated, fingerprint);
    // `false` means either "nothing to change" or "the row is gone". That
    // second case is reachable within one request: two items with the same URL
    // can both find the same legacy row without an id, after which the first
    // one claims it. Without this distinction the second item reported
    // `skipped` while it was nowhere to be found — success in the result, a gap
    // in the index.
    if (changed || store.pageState(key)) {
      return changed
        ? { status: 'updated' as const, reason: 'metadata updated; embeddings reused' }
        : { status: 'skipped' as const, reason: 'unchanged: identical content' };
    }
  }
  const result = await indexPage({ url: item.url, html: await document(), sourceUpdated: item.lastUpdated,
    contentHash: hash, inputHash: fingerprint, force, externalId: item.id, extracted: fresh?.extracted }, source, cfg, store, signal);
  if (isEmpty(result)) return { status: 'failed' as const, reason: 'no text left in "body" after extraction' };
  return { status: known ? 'updated' as const : 'new' as const, chunks: result.chunks,
    timings: { extractMs: result.extractMs + (fresh ? freshMs : 0), embedMs: result.embedMs, storeMs: result.storeMs },
    embeddedChunks: result.embeddedChunks, reusedChunks: result.reusedChunks };
}
