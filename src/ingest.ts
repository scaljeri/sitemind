import type { AppConfig } from './config.js';
import type { Store } from './store.js';
import { indexPage, isEmpty } from './indexer.js';
import { resolveEmbedModel } from './provider.js';
import { itemAlsDocument, itemHash, inputHash, type UploadItem } from './upload.js';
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

/** Dezelfde beslissing voor API en tests; metadata hoeft niet opnieuw door het model. */
export async function ingestItem(item: UploadItem, source: string, cfg: AppConfig, store: Store,
  force = false, signal?: AbortSignal) {
  return withItemLock(store, source, item.id, () => ingestUnlocked(item, source, cfg, store, force, signal), signal);
}

async function ingestUnlocked(item: UploadItem, source: string, cfg: AppConfig, store: Store,
  force: boolean, signal?: AbortSignal) {
  const model = await resolveEmbedModel(cfg);
  signal?.throwIfAborted();
  const key = { source, externalId: item.id, url: item.url };
  const known = store.pageState(key);
  const fingerprint = inputHash(item);
  // Renderen en hashen gebeurt pas als het moet. Dezelfde gevolgtrekking die
  // `/api/upload/:source/check` al maakt: gelijke transportvingerafdruk
  // (versie 1) betekent gelijke titel, body en expliciete format, en dus
  // hetzelfde document. Zonder dit ging een nachtelijke run van 4000 items
  // 4000 keer door `renderMarkdown` heen om daarna 3980 keer `skipped` te
  // zeggen.
  const zelfdeInvoer = !force && known?.hash != null && known.inputHash === fingerprint &&
    known.embedModel === model && known.url === item.url;
  let gerenderd: string | null = null;
  const document = () => (gerenderd ??= itemAlsDocument(item));
  const hash = zelfdeInvoer ? known!.hash! : itemHash(item, document());
  // Een verhuizing kan de afgeleide titel én relatieve links in de tekst
  // veranderen. Extraheer dan opnieuw; indexPage hergebruikt ongewijzigde vectoren.
  const unchanged = known && known.url === item.url && known.embedModel === model &&
    known.hash === hash;
  if (!force && unchanged) {
    const changed = store.updatePageMetadata(key, item.url, item.lastUpdated, fingerprint);
    // `false` betekent óf "niets te wijzigen" óf "de rij is er niet meer". Dat
    // tweede is bereikbaar binnen één verzoek: twee items met dezelfde URL
    // kunnen allebei dezelfde legacy-rij zonder id vinden, waarna de eerste hem
    // opeist. Zonder dit onderscheid meldde het tweede item `skipped` terwijl
    // het nergens stond — succes in de uitkomst, gat in de index.
    if (changed || store.pageState(key)) {
      return changed
        ? { status: 'updated' as const, reason: 'metadata updated; embeddings reused' }
        : { status: 'skipped' as const, reason: 'unchanged: identical content' };
    }
  }
  const result = await indexPage({ url: item.url, html: document(), sourceUpdated: item.lastUpdated,
    contentHash: hash, inputHash: fingerprint, force, externalId: item.id }, source, cfg, store, signal);
  if (isEmpty(result)) return { status: 'failed' as const, reason: 'no text left in "body" after extraction' };
  return { status: known ? 'updated' as const : 'new' as const, chunks: result.chunks,
    timings: { extractMs: result.extractMs, embedMs: result.embedMs, storeMs: result.storeMs },
    embeddedChunks: result.embeddedChunks, reusedChunks: result.reusedChunks };
}
