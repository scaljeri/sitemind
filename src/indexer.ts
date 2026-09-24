import type { AppConfig } from './config.js';
import { extractPage } from './extract.js';
import { chunkPage, embeddableText } from './chunk.js';
import { ModelError, resolveEmbedModel } from './provider.js';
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
  chunks: number;
  /** Het leeuwendeel van de tijd; de uploader telt deze drie op. */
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
  signal?: AbortSignal,
): Promise<IndexResult> {
  signal?.throwIfAborted();
  const start = Date.now();
  const extracted = extractPage(page.url, page.html);
  const chunks = chunkPage(extracted, cfg);

  if (!chunks.length) {
    // Een mislukte extractie is geen verwijderopdracht. Behoud de bestaande
    // versie; alleen een geslaagde indexering of expliciete DELETE vervangt die.
    return { empty: true };
  }

  const extractMs = Date.now() - start;
  const embedStart = Date.now();
  // Eén keer, en ná het oplossen. `embedModelName()` geeft bij een lege
  // `embed.model` (automatisch kiezen) nog '' terug, terwijl de naam verderop
  // wél ingevuld is: de reuse-lookup zocht dan op de verkeerde naam en vond
  // niets, waarna elke pagina bij de eerste run onnodig opnieuw embedde.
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
  for (let i = 0; i < missing.length; i += cfg.server.embedBatchSize) {
    const batch = missing.slice(i, i + cfg.server.embedBatchSize);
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
  // De indexbrede toets. Die hierboven kijkt alleen binnen één document, en
  // `pages.embed_model` is een náám — die verandert niet als het model eronder
  // wél verandert. Komt er een build met 768 dimensies onder dezelfde naam,
  // dan krijgen de gewijzigde pagina's 768 en houden alle andere 1024;
  // `vectorSearch` slaat blokken met een afwijkende dimensie over, dus
  // vectorzoeken levert vanaf dat moment alleen die handvol pagina's op.
  // Zonder fout, zonder waarschuwing, met BM25 dat gewoon blijft werken.
  const dim = vectors[0]?.length ?? 0;
  if (cfg.embed && dim) {
    const bekend = Number(store.getMeta(`embedDim:${model}`) ?? 0);
    if (!bekend) store.setMeta(`embedDim:${model}`, String(dim));
    else if (bekend !== dim) {
      throw new ModelError(
        `Model "${model}" levert nu ${dim} dimensies terwijl de index er ${bekend} bevat. ` +
          `Alle bestaande pagina's zouden onvindbaar worden op betekenis. Geef het model een ` +
          `andere naam in de config, of verwijder de index (index.db, index.db-wal, index.db-shm) ` +
          `en push opnieuw.`,
      );
    }
  }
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
      embedModel: model,
      sourceUpdated: page.sourceUpdated ?? null,
      contentHash: page.contentHash ?? null,
      inputHash: page.inputHash ?? null,
      externalId: page.externalId ?? null,
    },
    chunks,
    vectors,
  );

  return {
    chunks: chunks.length,
    embedMs,
    extractMs,
    storeMs: Date.now() - storeStart,
    embeddedChunks: cfg.embed ? (reusable.size ? missing.length : chunks.length) : 0,
    reusedChunks: cfg.embed && reusable.size ? chunks.length - missing.length : 0,
  };
}
