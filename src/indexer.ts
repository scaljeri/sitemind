import type { AppConfig } from './config.js';
import { extractPage } from './extract.js';
import { chunkPage, embeddableText } from './chunk.js';
import { embed, embedModelName, ModelError } from './provider.js';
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

const EMBED_BATCH = 16;
/** Pauzes tussen herkansingen van een embed-verzoek. */
const EMBED_PAUZES = [1000, 3000];

export interface IndexedPage {
  url: string;
  title: string;
  chunks: number;
  /** Tijd van ontvangen HTML tot weggeschreven fragmenten. */
  ms: number;
  /** Daarvan besteed aan het embedden; meestal het leeuwendeel. */
  embedMs: number;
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
 * Herkansen alleen bij een verbindingsfout of een 5xx. Een 4xx herhalen geeft
 * dezelfde 4xx — zie `ModelError.status`.
 */
async function embedMetHerkansing(
  cfg: AppConfig,
  texts: string[],
  onStatus?: (bericht: string) => void,
): Promise<Float32Array[]> {
  for (let poging = 0; ; poging++) {
    try {
      return await embed(cfg, texts);
    } catch (err) {
      const herkansbaar = err instanceof ModelError && (err.status === null || err.status >= 500);
      if (!herkansbaar || poging >= EMBED_PAUZES.length) throw err;
      onStatus?.(
        `Embedden mislukte (${(err as Error).message}); nieuwe poging over ${
          EMBED_PAUZES[poging]! / 1000
        }s.`,
      );
      await new Promise((r) => setTimeout(r, EMBED_PAUZES[poging]!));
    }
  }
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
    /** De id die de bron aan dit item geeft; de identiteit binnen die bron. */
    externalId?: string | null;
  },
  source: string,
  cfg: AppConfig,
  store: Store,
  onStatus?: (bericht: string) => void,
): Promise<IndexResult> {
  const start = Date.now();
  const extracted = extractPage(page.url, page.html);
  const chunks = chunkPage(extracted, cfg);

  if (!chunks.length) {
    // Stond er nog een oude versie in de index, dan moet die weg: hij wordt niet
    // ge-upsert (geen fragmenten), en zonder deze regel bleef hij eeuwig staan.
    // Het model citeerde dan tekst die niet meer op de bron staat, mét een
    // bronlink die hem niet bevat.
    store.removePage(page.url);
    return { empty: true, url: page.url };
  }

  const embedStart = Date.now();
  const vectors: Float32Array[] = [];
  for (let i = 0; i < chunks.length; i += EMBED_BATCH) {
    const batch = chunks.slice(i, i + EMBED_BATCH);
    vectors.push(...(await embedMetHerkansing(cfg, batch.map(embeddableText), onStatus)));
  }
  const embedMs = Date.now() - embedStart;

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
  };
}
