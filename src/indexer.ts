import type { AppConfig } from './config.js';
import { extractPage } from './extract.js';
import { chunkPage, embeddableText } from './chunk.js';
import { embedModelName, ModelError } from './provider.js';
import { embedDocuments } from './embed-batcher.js';
import type { Store } from './store.js';

/**
 * Wat er van de indexer over is: één pagina van HTML naar fragmenten met
 * vectoren, en die wegschrijven.
 *
 * De runlus, het ophalen, het lezen van een map, de verse-heidsregel op
 * `maxAgeHours`, de opruimbeveiligingen en `CrawlSummary` zijn hier weg. Die
 * gingen over *ophalen*, en dat doet de app niet meer — een script haalt op en
 * pusht naar `POST /api/upload/:source`. Wat overblijft is begrijpen en
 * opslaan, en dat is precies wat elke bron gemeen heeft.
 */

export interface IndexedPage {
  url: string;
  title: string;
  chunks: number;
  /** Tijd van ontvangen HTML tot weggeschreven fragmenten. */
  ms: number;
  /** Daarvan besteed aan het embedden; meestal het leeuwendeel. */
  embedMs: number;
  extractMs: number;
  storeMs: number;
  embeddedChunks: number;
  reusedChunks: number;
}

/**
 * De pagina bestaat, maar levert geen tekst op. Aparte uitkomst en geen fout:
 * de aanbieder heeft niets verkeerd gedaan, er staat gewoon niets in.
 */
export interface EmptyPage {
  empty: true;
  url: string;
}

export type IndexResult = IndexedPage | EmptyPage;

export function isEmpty(result: IndexResult): result is EmptyPage {
  return 'empty' in result;
}

/**
 * Extractie → chunking → embedden → opslaan, voor één pagina.
 *
 * `sourceUpdated` is wat de bron zelf zegt over de laatste wijziging, of `null`
 * als hij niets zegt. Hij wordt hier alleen doorgegeven; of een ongewijzigde
 * pagina überhaupt tot hier komt, beslist het pushpad.
 */
export async function indexPage(
  page: {
    url: string;
    html: string;
    sourceUpdated?: number | null;
    /** Vingerafdruk van de inhoud; hierop wordt een volgende upload overgeslagen. */
    contentHash?: string | null;
    inputHash?: string | null;
    force?: boolean;
    /** De id die de bron aan dit item geeft; de identiteit binnen die bron. */
    externalId?: string | null;
  },
  source: string,
  cfg: AppConfig,
  store: Store,
  onStatus?: (bericht: string) => void,
  signal?: AbortSignal,
): Promise<IndexResult> {
  signal?.throwIfAborted();
  const start = Date.now();
  const extracted = extractPage(page.url, page.html);
  const chunks = chunkPage(extracted, cfg);

  if (!chunks.length) {
    // Een mislukte extractie is geen verwijderopdracht. Behoud de bestaande
    // versie; alleen een geslaagde indexering of expliciete DELETE vervangt die.
    return { empty: true, url: page.url };
  }

  const extractMs = Date.now() - start;
  const embedStart = Date.now();
  const model = embedModelName(cfg) ?? '';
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
  for (let i = 0; i < missing.length; i += cfg.server.embedBatchSize) {
    const batch = missing.slice(i, i + cfg.server.embedBatchSize);
    onStatus?.(`Fragmenten embedden (${Math.min(i + batch.length, missing.length)}/${missing.length})`);
    const generated = await embedDocuments(cfg, batch.map((c) => c.text), signal);
    batch.forEach((chunk, j) => { vectors[chunk.index] = generated[j]!; });
  }
  // Bij een modelwijziging onder dezelfde naam kunnen dimensies veranderen.
  // Meng dan nooit hergebruikte oude vectoren met nieuwe.
  if (missing.length && vectors.some((v) => v.length !== vectors[missing[0]!.index]!.length)) {
    for (let i = 0; i < chunks.length; i += cfg.server.embedBatchSize) {
      const generated = await embedDocuments(cfg, chunks.slice(i, i + cfg.server.embedBatchSize).map(embeddableText), signal);
      generated.forEach((v, j) => { vectors[i + j] = v; });
    }
    reusable.clear();
  }
  if (vectors.some((v) => v.length !== vectors[0]!.length)) throw new ModelError('Embedding dimensions differ within one document.');
  const embedMs = Date.now() - embedStart;
  const storeStart = Date.now();

  signal?.throwIfAborted();
  store.upsertPage(
    {
      url: extracted.url,
      source,
      title: extracted.title,
      description: extracted.description,
      language: extracted.language,
      // Leeg als er geen embed-endpoint is: dan staan er geen vectoren bij deze
      // pagina, en `loadVectors` moet hem niet aan een model toeschrijven.
      embedModel: embedModelName(cfg) ?? '',
      sourceUpdated: page.sourceUpdated ?? null,
      contentHash: page.contentHash ?? null,
      inputHash: page.inputHash ?? null,
      externalId: page.externalId ?? null,
    },
    chunks,
    vectors,
  );

  return {
    url: extracted.url,
    title: extracted.title,
    chunks: chunks.length,
    ms: Date.now() - start,
    embedMs,
    extractMs,
    storeMs: Date.now() - storeStart,
    embeddedChunks: cfg.embed ? (reusable.size ? missing.length : chunks.length) : 0,
    reusedChunks: cfg.embed && reusable.size ? chunks.length - missing.length : 0,
  };
}
