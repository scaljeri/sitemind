import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { Chunk } from './chunk.js';

export interface StoredChunk {
  id: number;
  url: string;
  anchorUrl: string;
  pageTitle: string;
  heading: string;
  text: string;
  /** De `id` van de bron waar dit fragment vandaan komt. */
  source: string;
  /** Het label van die bron; valt terug op de id. Voor de verwijzingenlijst. */
  sourceTitle: string;
  /**
   * Wanneer de bron zegt dat deze pagina voor het laatst wijzigde, of `null`.
   * Voedt de leeftijdsweging in `search.ts`; `null` is daar neutraal en niet
   * "oud", want een gecrawlde pagina draagt nooit een datum.
   */
  sourceUpdated: number | null;
}

/** Eén regel op de statistiekpagina. */
export interface SourceStats {
  id: string;
  title: string;
  /**
   * `false` voor een bron die wél rijen heeft maar niet meer in `sources[]`
   * staat. Dat is geen fout maar wel iets om te zien: bij de volgende start
   * wordt hij opgeruimd.
   */
  inConfig: boolean;
  pages: number;
  chunks: number;
  chunksPerPage: number;
  /** Oudste en nieuwste `lastUpdated` die deze bron aanleverde. */
  oldestUpdate: number | null;
  newestUpdate: number | null;
  /** Pagina's zonder datum; die zijn neutraal in de leeftijdsweging. */
  withoutDate: number;
  /** Wanneer er voor het laatst naar deze bron geüpload is. */
  lastUpload: number | null;
}

export interface IndexStats {
  pages: number;
  chunks: number;
  /**
   * Elke bron uit de config, óók als er nog niets in staat. Bewust niet
   * `SELECT DISTINCT source FROM pages`: dan ontbreekt precies de lege bron
   * waar je voor het eerst naartoe wil pushen, en die staat dan noch in de
   * bron-keuze van de UI noch in de lijst die `GET /api/upload` teruggeeft.
   */
  sources: { id: string; title: string; pages: number }[];
  lastIndexedAt: number | null;
  embedModel: string | null;
  /** False als deze Node-build geen FTS5 heeft; zoeken draait dan vector-only. */
  keywordSearch: boolean;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS pages (
  id          INTEGER PRIMARY KEY,
  url         TEXT NOT NULL UNIQUE,
  source      TEXT NOT NULL,
  title       TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  language    TEXT,
  fetched_at  INTEGER NOT NULL,
  -- Wat de bron zelf zegt over de laatste wijziging (lastUpdated in een
  -- upload-item), in ms sinds epoch. NULL als de bron geen datum meestuurt.
  -- Twee gebruikers: de leeftijdsweging in het zoeken, en het overslaan van
  -- een ongewijzigd item bij het pushen — zonder dat laatste embedt een
  -- nachtelijke run alles opnieuw voor een handvol wijzigingen.
  source_updated INTEGER,
  -- SHA-256 over precies datgene wat het resultaat bepaalt: de inhoud, de
  -- vorm en de titel. Hiermee is "is dit al gedaan?" een feit in plaats van
  -- een bewering van de bron. Dat is wat een afgebroken upload laat hervatten
  -- zonder alles opnieuw te embedden, én wat een echte wijziging herkent ook
  -- als de bron zijn lastUpdated niet bijwerkt.
  content_hash TEXT,
  -- De id die de bron aan dit item geeft, uniek bínnen die bron. Hij is de
  -- identiteit, niet de URL: een Confluence-pagina hernoemen verandert de URL
  -- (de titel zit erin), en op de URL vergelijken gaf dan een tweede pagina met
  -- dezelfde inhoud terwijl de oude bleef staan — allebei citeerbaar. NULL als
  -- de bron geen id meestuurt; dan valt de vergelijking terug op de URL.
  external_id TEXT,
  -- Met welk model de vectoren van deze pagina gemaakt zijn. Zonder dit veld
  -- kon een halve modelwissel (run afgebroken, daarna ander embedmodel) oude en
  -- nieuwe vectoren door elkaar laten staan: bij gelijke dimensie werden ze
  -- gewoon met elkaar vergeleken, bij verschillende dimensie liet loadVectors
  -- de minderheid stil weg. Beide keren zonder een melding.
  embed_model TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS chunks (
  id         INTEGER PRIMARY KEY,
  page_id    INTEGER NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  ordinal    INTEGER NOT NULL,
  heading    TEXT NOT NULL DEFAULT '',
  anchor_url TEXT NOT NULL,
  text       TEXT NOT NULL,
  embedding  BLOB
);
CREATE INDEX IF NOT EXISTS chunks_page_idx ON chunks(page_id);
-- stats() groepeert op bron en wordt elke 15 seconden door elke open tab
-- opgevraagd. Zonder deze index is dat een volledige scan: op 800.000 pagina's
-- 95 ms per aanroep, en dat bij elke bezoeker.
CREATE INDEX IF NOT EXISTS pages_source_idx ON pages(source);
`;

/**
 * De BM25-helft van het zoeken. Niet elke Node-build heeft FTS5 in zijn
 * ingebouwde SQLite; daarom is dit een aparte stap die mag mislukken.
 */
const FTS_SCHEMA = `
CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(text, heading, title, tokenize='unicode61');
`;

/**
 * Woorden waar BM25 niets aan heeft. In een docs-site zijn "ik", "wil" en
 * "weten" juist zéldzaam, dus IDF-zwaar: op de vraag "Ik wil iets weten over
 * plugins" won een FAQ-fragment ("Ik wil meer weten over…") met 10,83 tegen de
 * plugins-fragmenten op 3,70. De vraagwoorden verdrongen het onderwerp.
 */
const STOPWOORDEN = new Set([
  'de', 'het', 'een', 'ik', 'je', 'jij', 'we', 'wij', 'u', 'me', 'mij', 'mijn', 'zijn', 'is', 'was',
  'wil', 'wilt', 'kan', 'kun', 'kunt', 'moet', 'mag', 'heb', 'hebt', 'heeft', 'doe', 'doet',
  'iets', 'wat', 'hoe', 'waar', 'wanneer', 'waarom', 'welke', 'wie', 'weten', 'over', 'van', 'voor',
  'met', 'op', 'in', 'aan', 'te', 'en', 'of', 'dat', 'die', 'dit', 'deze', 'er', 'niet', 'ook',
  'the', 'a', 'an', 'i', 'you', 'we', 'is', 'are', 'was', 'want', 'can', 'how', 'what', 'where',
  'about', 'of', 'for', 'with', 'on', 'in', 'to', 'and', 'or', 'that', 'this', 'know', 'tell', 'me',
]);

/** Woorden losweken en als OR-query aanbieden: recall telt zwaarder dan precisie in fase 1. */
export function toFtsQuery(question: string): string {
  // Termen van één teken blijven: "C#", "C++" en "R" tokeniseert unicode61 tot
  // één letter, en juist die exacte-termvragen zijn waar BM25 voor bedoeld is.
  // Weg mogen alleen tekens zónder letter of cijfer.
  const alle = question
    .toLowerCase()
    .split(/[^\p{L}\p{N}_-]+/u)
    .filter((t) => /[\p{L}\p{N}]/u.test(t));

  // Stopwoorden er alleen uit als er daarna nog iets inhoudelijks overblijft;
  // op "wat is dit" is een zwakke query beter dan helemaal geen query.
  const inhoud = alle.filter((t) => !STOPWOORDEN.has(t));
  const terms = (inhoud.length ? inhoud : alle).slice(0, 24);
  if (!terms.length) return '';
  return terms.map((t) => `"${t.replace(/"/g, '""')}"`).join(' OR ');
}

/**
 * Waarmee een pagina wordt teruggevonden. `externalId` wint als hij er is; dat
 * is wat de bron als identiteit bedoelt en het enige dat een hernoeming
 * overleeft. Zonder id is de URL de identiteit, zoals vroeger.
 */
export interface PaginaSleutel {
  source: string;
  url: string;
  externalId?: string | null;
}

export class Store {
  private readonly db: DatabaseSync;
  /** In-memory kopie van alle vectoren; herladen zodra de index verandert. */
  private vectorCache:
    | {
        ids: Int32Array;
        matrix: Float32Array;
        dim: number;
        /** De bron van elk fragment, op dezelfde index als `ids`. */
        sources: string[];
        dataVersion: number;
        model: string;
      }
    | null = null;

  /** Of deze Node-build FTS5 heeft; zo niet, dan zoeken we vector-only. */
  readonly hasFts: boolean;

  constructor(dbPath: string) {
    const abs = resolve(process.cwd(), dbPath);
    mkdirSync(dirname(abs), { recursive: true });
    // Zonder busy-timeout gooit een schrijfactie meteen "database is locked"
    // zodra de CLI en de server tegelijk op dezelfde index werken.
    this.db = new DatabaseSync(abs, { timeout: 5000 });
    // De optie hierboven bestaat pas sinds Node 24.0 (en 22.16) en wordt
    // daarvóór stíl genegeerd — de belofte gold dus precies niet op de versies
    // waar hij het hardst nodig is. De PRAGMA werkt op elke build; hem twee
    // keer zetten kan geen kwaad.
    this.db.exec('PRAGMA busy_timeout = 5000');
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec('PRAGMA foreign_keys = ON');
    this.db.exec(SCHEMA);
    // Bestaande database van vóór deze kolom: toevoegen kan niet in SCHEMA,
    // want CREATE TABLE IF NOT EXISTS doet niets aan een tabel die er al is.
    const kolommen = this.db.prepare('PRAGMA table_info(pages)').all() as { name: string }[];
    const heeft = (naam: string) => kolommen.some((k) => k.name === naam);
    // Een index van vóór de bronnen-omzetting draagt `pages.site`: een sleutel
    // die uit een URL of een pad werd afgeleid, en die dus niet één-op-één op
    // een `sources[].id` te leggen is. Raden zou hier het ergste zijn — een
    // verkeerde gok laat de app draaien met inhoud onder een bron waar hij niet
    // hoort. Dus één duidelijke fout die de vervolgstap noemt.
    if (heeft('site') && !heeft('source')) {
      throw new Error(
        `De index in ${abs} is van vóór de omzetting naar bronnen: hij heeft nog een kolom "site" ` +
          `met een afgeleide sleutel. Die is niet automatisch op een "sources[].id" te leggen. ` +
          `Verwijder de map met de index (index.db, index.db-wal en index.db-shm) en push de inhoud opnieuw.`,
      );
    }
    if (!heeft('embed_model')) {
      this.db.exec("ALTER TABLE pages ADD COLUMN embed_model TEXT NOT NULL DEFAULT ''");
    }
    if (!heeft('source_updated')) {
      this.db.exec('ALTER TABLE pages ADD COLUMN source_updated INTEGER');
    }
    if (!heeft('content_hash')) {
      this.db.exec('ALTER TABLE pages ADD COLUMN content_hash TEXT');
    }
    if (!heeft('external_id')) {
      this.db.exec('ALTER TABLE pages ADD COLUMN external_id TEXT');
    }
    // Uniek per bron, niet globaal: "PROJ-123" in Jira en "PROJ-123" in een
    // wiki zijn twee dingen. Een partiële index, want NULL betekent "deze bron
    // stuurt geen id" en dat mag zo vaak voorkomen als het wil.
    this.db.exec(
      `CREATE UNIQUE INDEX IF NOT EXISTS pages_source_extid_idx
       ON pages(source, external_id) WHERE external_id IS NOT NULL`,
    );

    // Een Node zonder FTS5 mag de app niet blokkeren: de semantische helft van
    // het zoeken werkt gewoon, alleen exacte termen wegen dan minder mee.
    try {
      this.db.exec(FTS_SCHEMA);
      this.hasFts = true;
    } catch (err) {
      if (!/no such module: fts5/i.test((err as Error).message)) throw err;
      this.hasFts = false;
    }

    if (this.hasFts) this.repairFtsIfStale();
  }

  /**
   * Fragmenten die zijn geschreven door een Node zónder FTS5 hebben geen
   * trefwoordrijen, en verwijderingen zonder FTS5 laten juist wezen achter.
   * Wie tussen Node-builds wisselt zou dan blijvend halve zoekresultaten
   * krijgen, zonder dat iets dat meldt. Loopt het uiteen: opnieuw opbouwen.
   */
  private repairFtsIfStale(): void {
    // Tellen binnen de transactie: buiten de lock kan een gelijktijdige
    // indexrun tussen de twee COUNT's door committen, en dan begon de server
    // een volledige herbouw op grond van een verschil dat niet bestond.
    let hersteld: { chunks: number; indexed: number } | null = null;
    this.transaction(() => {
      const chunks = (this.db.prepare('SELECT COUNT(*) n FROM chunks').get() as { n: number }).n;
      const indexed = (this.db.prepare('SELECT COUNT(*) n FROM chunks_fts').get() as { n: number }).n;
      if (chunks === indexed) return;

      this.db.exec('DELETE FROM chunks_fts');
      this.db.exec(
        `INSERT INTO chunks_fts(rowid, text, heading, title)
         SELECT c.id, c.text, c.heading, p.title
         FROM chunks c JOIN pages p ON p.id = c.page_id`,
      );
      hersteld = { chunks, indexed };
    });

    // Buiten de transactie melden: schrijven naar de console terwijl je de
    // schrijflock vasthoudt houdt een gelijktijdige indexrun onnodig op.
    const h = hersteld as { chunks: number; indexed: number } | null;
    if (h) {
      console.warn(
        `  ℹ️  Trefwoordindex liep uit de pas (${h.indexed} van ${h.chunks} fragmenten); opnieuw opgebouwd.`,
      );
    }
  }

  /**
   * Telt op bij elke wijziging door welk proces dan ook — de enige manier om te
   * merken dat een ánder proces (bv. een gelijktijdige push) de index heeft aangepast.
   */
  private dataVersion(): number {
    const row = this.db.prepare('PRAGMA data_version').get() as { data_version: number };
    return row.data_version;
  }

  /** Voert `work` uit in één transactie, zodat half werk nooit blijft staan. */
  private transaction<T>(work: () => T): T {
    // IMMEDIATE pakt de schrijflock meteen: anders ontdekt SQLite het conflict
    // pas bij de eerste schrijfactie en is upgraden niet meer mogelijk.
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  close(): void {
    this.db.close();
  }

  getMeta(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as
      | { value: string }
      | undefined;
    return row?.value ?? null;
  }

  setMeta(key: string, value: string): void {
    this.db
      .prepare(
        'INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      )
      .run(key, value);
  }

  pageFetchedAt(url: string): number | null {
    const row = this.db.prepare('SELECT fetched_at FROM pages WHERE url = ?').get(url) as
      | { fetched_at: number }
      | undefined;
    return row?.fetched_at ?? null;
  }

  /**
   * Wat er over deze pagina is opgeslagen als "laatst gewijzigd volgens de
   * bron". `null` betekent óf onbekende pagina óf een bron zonder datum; de
   * ingest maakt dat onderscheid zelf met `pageFetchedAt`.
   */
  pageSourceUpdated(url: string): number | null {
    return this.pageState({ source: '', url })?.sourceUpdated ?? null;
  }

  /**
   * Wat er over deze pagina is opgeslagen, voor de vraag "moet dit opnieuw?".
   * `null` = onbekende pagina.
   *
   * `embedModel` hoort erbij en niet alleen de hash: wissel je van embedmodel,
   * dan zijn de bestaande vectoren onbruikbaar (`loadVectors` filtert ze eruit)
   * en moet dezelfde inhoud alsnog opnieuw. Zonder dat veld zou een
   * modelwissel stilzwijgend een index opleveren waarin niets meer te vinden is.
   */
  pageState(sleutel: PaginaSleutel): {
    sourceUpdated: number | null;
    hash: string | null;
    embedModel: string;
    url: string;
  } | null {
    const row = this.vindPagina(sleutel);
    if (!row) return null;
    return {
      sourceUpdated: row.source_updated,
      hash: row.content_hash,
      embedModel: row.embed_model,
      url: row.url,
    };
  }

  /**
   * De rij die bij deze identiteit hoort. `externalId` gaat vóór: dát is wat de
   * bron als identiteit bedoelt, en het is het enige dat een hernoeming
   * overleeft. Zonder id blijft de URL over.
   */
  private vindPagina(sleutel: PaginaSleutel):
    | {
        id: number;
        url: string;
        source_updated: number | null;
        content_hash: string | null;
        embed_model: string;
      }
    | undefined {
    const kolommen = 'id, url, source_updated, content_hash, embed_model';
    if (sleutel.externalId) {
      const opId = this.db
        .prepare(`SELECT ${kolommen} FROM pages WHERE source = ? AND external_id = ?`)
        .get(sleutel.source, sleutel.externalId) as never;
      if (opId) return opId;
    }
    return this.db.prepare(`SELECT ${kolommen} FROM pages WHERE url = ?`).get(sleutel.url) as never;
  }

  /** Vervangt pagina + al haar fragmenten atomair. */
  upsertPage(
    page: {
      url: string;
      source: string;
      title: string;
      description: string;
      language: string | null;
      /** Met welk embedmodel `embeddings` gemaakt is; zie de kolomtoelichting. */
      embedModel?: string;
      /** Wat de bron zegt over de laatste wijziging; `null` als hij niets zegt. */
      sourceUpdated?: number | null;
      /** Zie de kolomtoelichting: hiermee wordt hervatten en vervangen beslist. */
      contentHash?: string | null;
      /** De id die de bron aan dit item geeft; de identiteit binnen die bron. */
      externalId?: string | null;
    },
    chunks: Chunk[],
    embeddings: Float32Array[],
  ): void {
    this.transaction(() => {
      const existing = this.vindPagina({
        source: page.source,
        url: page.url,
        externalId: page.externalId ?? null,
      });
      if (existing) {
        this.removeChunksOfPage(existing.id);
        // Hernoemd: zelfde id, andere URL. De rij verhuist mee, en een ándere
        // rij die die nieuwe URL al bezet moet weg — anders botst hij op de
        // UNIQUE-index en zou de upsert de verkeerde rij bijwerken.
        if (existing.url !== page.url) {
          const botsing = this.db.prepare('SELECT id FROM pages WHERE url = ? AND id != ?')
            .get(page.url, existing.id) as { id: number } | undefined;
          if (botsing) {
            this.removeChunksOfPage(botsing.id);
            this.db.prepare('DELETE FROM pages WHERE id = ?').run(botsing.id);
          }
          this.db.prepare('UPDATE pages SET url = ? WHERE id = ?').run(page.url, existing.id);
        }
      }

      const pageId = Number(
        (
          this.db
            .prepare(
              `INSERT INTO pages(url, source, title, description, language, fetched_at, embed_model, source_updated, content_hash, external_id)
               VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(url) DO UPDATE SET
                 source = excluded.source, title = excluded.title,
                 description = excluded.description, language = excluded.language,
                 fetched_at = excluded.fetched_at, embed_model = excluded.embed_model,
                 source_updated = excluded.source_updated,
                 content_hash = excluded.content_hash,
                 external_id = excluded.external_id
               RETURNING id`,
            )
            .get(
              page.url,
              page.source,
              page.title,
              page.description,
              page.language,
              Date.now(),
              page.embedModel ?? '',
              page.sourceUpdated ?? null,
              page.contentHash ?? null,
              page.externalId ?? null,
            ) as {
            id: number;
          }
        ).id,
      );

      const insertChunk = this.db.prepare(
        `INSERT INTO chunks(page_id, ordinal, heading, anchor_url, text, embedding)
         VALUES(?, ?, ?, ?, ?, ?)`,
      );
      const insertFts = this.hasFts
        ? this.db.prepare('INSERT INTO chunks_fts(rowid, text, heading, title) VALUES(?, ?, ?, ?)')
        : null;

      chunks.forEach((chunk, i) => {
        const vec = embeddings[i];
        // Alleen het eigen deel van de buffer: een Float32Array kan een view op
        // een groter geheel zijn, en dan zou hier de verkeerde dimensie landen.
        const blob = vec
          ? new Uint8Array(vec.buffer.slice(vec.byteOffset, vec.byteOffset + vec.byteLength))
          : null;
        const info = insertChunk.run(
          pageId,
          chunk.ordinal,
          chunk.heading,
          chunk.anchorUrl,
          chunk.text,
          blob,
        );
        insertFts?.run(Number(info.lastInsertRowid), chunk.text, chunk.heading, page.title);
      });
    });
    this.vectorCache = null;
  }

  private removeChunksOfPage(pageId: number): void {
    if (this.hasFts) {
      const ids = this.db.prepare('SELECT id FROM chunks WHERE page_id = ?').all(pageId) as {
        id: number;
      }[];
      const delFts = this.db.prepare('DELETE FROM chunks_fts WHERE rowid = ?');
      for (const { id } of ids) delFts.run(id);
    }
    this.db.prepare('DELETE FROM chunks WHERE page_id = ?').run(pageId);
  }

  /** Hoeveel pagina's er onder deze bron in de index staan. */
  countPages(source: string): number {
    return (
      this.db.prepare('SELECT COUNT(*) n FROM pages WHERE source = ?').get(source) as { n: number }
    ).n;
  }

  /**
   * Gooit alles van één bron weg. Dit is het enige verwijdermechanisme dat er
   * is: er is geen `DELETE` per item, want de aanbieder stuurt losse items en
   * kan dus niet zeggen "en de rest bestaat niet meer". Een bron uit
   * `sources[]` halen is de manier om inhoud kwijt te raken.
   */
  removeSource(source: string): number {
    const removed = this.transaction(() => {
      const rows = this.db.prepare('SELECT id FROM pages WHERE source = ?').all(source) as {
        id: number;
      }[];
      for (const row of rows) {
        this.removeChunksOfPage(row.id);
        this.db.prepare('DELETE FROM pages WHERE id = ?').run(row.id);
      }
      return rows.length;
    });
    if (removed) this.vectorCache = null;
    return removed;
  }

  /**
   * Haalt één pagina volledig weg. Nodig voor een pagina die zijn tekst is
   * kwijtgeraakt: die werd niet ge-upsert (geen fragmenten) én niet opgeruimd
   * (de URL was "gezien"), dus bleef zijn oude inhoud staan — het model citeerde
   * dan tekst die niet meer op de bron stond, met een bron die hem niet bevat.
   */
  removePage(url: string): boolean {
    const weg = this.transaction(() => {
      const row = this.db.prepare('SELECT id FROM pages WHERE url = ?').get(url) as
        | { id: number }
        | undefined;
      if (!row) return false;
      this.removeChunksOfPage(row.id);
      this.db.prepare('DELETE FROM pages WHERE id = ?').run(row.id);
      return true;
    });
    if (weg) this.vectorCache = null;
    return weg;
  }

  /**
   * De bronnen zoals ze in de config staan, in configvolgorde. Alles wat een
   * bronnaam toont hoort hier langs.
   *
   * Er is geen laag meer onder deze: de app crawlt niet, dus er bestaat geen
   * "titel die de crawl zag" om overheen te leggen. Dat hele mechanisme
   * (`meta`-sleutel `siteTitle:`, de override-map, de voorrangsregeling) is
   * verdwenen met het crawlen. Een titel bijstellen in de config werkt daarmee
   * meteen bij de eerstvolgende start.
   */
  private declared: { id: string; title: string }[] = [];

  setSources(sources: { id: string; title: string }[]): void {
    this.declared = sources.map((s) => ({ ...s }));
  }

  /** Wat de bezoeker leest. Een onbekende id valt terug op de id zelf. */
  sourceTitle(id: string): string {
    return this.declared.find((s) => s.id === id)?.title ?? id;
  }

  /** Welke bron-id's er daadwerkelijk pagina's in de index hebben. */
  sourceIds(): string[] {
    return (
      this.db.prepare('SELECT DISTINCT source FROM pages ORDER BY source').all() as {
        source: string;
      }[]
    ).map((r) => r.source);
  }

  /**
   * Gooit alles weg van bronnen die niet meer in de config staan. Dit is de
   * enige plek die een hele bron wist, dus hij geeft terug wát er weg is en
   * niet alleen hoeveel — het aantal alleen is niet te onderscheiden van een
   * bron die je zelf net hebt weggehaald.
   */
  pruneSourcesExcept(sources: Set<string>): { source: string; pages: number }[] {
    const onbekend = this.sourceIds().filter((id) => !sources.has(id));
    return onbekend.map((source) => ({ source, pages: this.removeSource(source) }));
  }

  /**
   * Wat er in de index zit, per bron uitgesplitst. Voor de statistiekpagina.
   *
   * Bewust géén onderdeel van `stats()`: die wordt elke 15 seconden door elke
   * open tab opgevraagd, en deze telling loopt over de fragmenten. Op 800.000
   * fragmenten is dat honderden milliseconden — prima als iemand er expliciet
   * om vraagt, niet als achtergrondgeruis.
   */
  detailedStats(): SourceStats[] {
    const rijen = this.db
      .prepare(
        `SELECT p.source,
                COUNT(DISTINCT p.id)   AS pages,
                COUNT(c.id)            AS chunks,
                MIN(p.source_updated)  AS oudste,
                MAX(p.source_updated)  AS nieuwste,
                SUM(CASE WHEN p.source_updated IS NULL THEN 1 ELSE 0 END) AS zonderDatum,
                MAX(p.fetched_at)      AS laatstGeupload
         FROM pages p LEFT JOIN chunks c ON c.page_id = p.id
         GROUP BY p.source`,
      )
      .all() as {
      source: string;
      pages: number;
      chunks: number;
      oudste: number | null;
      nieuwste: number | null;
      zonderDatum: number;
      laatstGeupload: number | null;
    }[];

    const perBron = new Map(rijen.map((r) => [r.source, r]));
    // Uit de config, zodat een bron die nog leeg is ook op de pagina staat —
    // dezelfde reden als bij `stats()`. Een bron die wél rijen heeft maar niet
    // meer in de config staat zou onzichtbaar zijn, en dat is precies het geval
    // dat je wilt zien: hij verdwijnt bij de volgende start.
    const uit: SourceStats[] = this.declared.map((d) => {
      const r = perBron.get(d.id);
      perBron.delete(d.id);
      return {
        id: d.id,
        title: d.title,
        inConfig: true,
        pages: r?.pages ?? 0,
        chunks: r?.chunks ?? 0,
        chunksPerPage: r && r.pages ? r.chunks / r.pages : 0,
        oldestUpdate: r?.oudste ?? null,
        newestUpdate: r?.nieuwste ?? null,
        withoutDate: r?.zonderDatum ?? 0,
        lastUpload: r?.laatstGeupload ?? null,
      };
    });
    for (const r of perBron.values()) {
      uit.push({
        id: r.source,
        title: r.source,
        inConfig: false,
        pages: r.pages,
        chunks: r.chunks,
        chunksPerPage: r.pages ? r.chunks / r.pages : 0,
        oldestUpdate: r.oudste,
        newestUpdate: r.nieuwste,
        withoutDate: r.zonderDatum,
        lastUpload: r.laatstGeupload,
      });
    }
    return uit;
  }

  stats(): IndexStats {
    const pages = (this.db.prepare('SELECT COUNT(*) n FROM pages').get() as { n: number }).n;
    const chunks = (this.db.prepare('SELECT COUNT(*) n FROM chunks').get() as { n: number }).n;
    const perBron = new Map(
      (
        this.db.prepare('SELECT source, COUNT(*) n FROM pages GROUP BY source').all() as {
          source: string;
          n: number;
        }[]
      ).map((r) => [r.source, r.n]),
    );
    // Uit de config en niet uit `pages`: een bron waar nog niets in staat moet
    // zichtbaar zijn, want dat is precies de bron waar je als eerste naartoe
    // pusht. Stond hij niet in deze lijst, dan koos je hem nergens.
    const sources = this.declared.map((s) => ({
      id: s.id,
      title: s.title,
      pages: perBron.get(s.id) ?? 0,
    }));
    const last = this.getMeta('lastIndexedAt');
    return {
      pages,
      chunks,
      sources,
      lastIndexedAt: last ? Number(last) : null,
      embedModel: this.getMeta('embedModel'),
      keywordSearch: this.hasFts,
    };
  }

  /** BM25-kandidaten; lagere score = betere match, dus we draaien het teken om. */
  keywordSearch(
    question: string,
    limit: number,
    sources: Set<string> | null = null,
  ): { id: number; score: number }[] {
    if (!this.hasFts) return [];
    const query = toFtsQuery(question);
    if (!query) return [];
    try {
      // De twee joins zijn er alléén om op bron te kunnen filteren, en kosten
      // per treffer twee indexopzoekingen. Zonder filter waren ze pure
      // overhead: op 800.000 fragmenten duurde één zoekopdracht daarmee 6,3
      // seconden, waarvan het overgrote deel joins die niets deden.
      //
      // Het filter blijft ín de query en niet erachter, om dezelfde reden als
      // bij `vectorSearch`: `LIMIT` zou anders op de ongefilterde lijst slaan.
      const sql = sources
        ? `SELECT f.rowid AS id, bm25(chunks_fts, 1.0, 2.0, 1.5) AS score
           FROM chunks_fts f
           JOIN chunks c ON c.id = f.rowid
           JOIN pages p ON p.id = c.page_id
           WHERE chunks_fts MATCH ? AND p.source IN (${[...sources].map(() => '?').join(',')})
           ORDER BY score LIMIT ?`
        : `SELECT f.rowid AS id, bm25(chunks_fts, 1.0, 2.0, 1.5) AS score
           FROM chunks_fts f
           WHERE chunks_fts MATCH ? ORDER BY score LIMIT ?`;
      const rows = this.db.prepare(sql).all(query, ...(sources ? [...sources] : []), limit) as {
        id: number;
        score: number;
      }[];
      return rows.map((r) => ({ id: r.id, score: -r.score }));
    } catch (err) {
      // Een onparseerbare FTS-query is gebruikersinvoer, geen storing. Alles
      // anders (lock, corruptie, I/O) mag niet stil naar vector-only degraderen.
      if (/fts5|syntax error/i.test((err as Error).message)) return [];
      throw err;
    }
  }

  /**
   * `model` filtert op de herkomst van de vectoren. Dat is preciezer dan de
   * oude meerderheidsheuristiek op dimensie: die zag twee modellen mét dezelfde
   * dimensie (bge-m3 → mxbai, allebei 1024) niet eens, en vergeleek ze dan
   * gewoon met elkaar. Leeg model = alles meenemen, voor een index van vóór de
   * `embed_model`-kolom.
   */
  private loadVectors(model = ''): {
    ids: Int32Array;
    matrix: Float32Array;
    dim: number;
    /** De bron van elk fragment, op dezelfde index als `ids`. */
    sources: string[];
  } {
    const version = this.dataVersion();
    if (this.vectorCache && this.vectorCache.dataVersion === version && this.vectorCache.model === model) {
      return this.vectorCache;
    }

    const rows = (
      model
        ? this.db
            .prepare(
              `SELECT c.id, c.embedding, p.source FROM chunks c JOIN pages p ON p.id = c.page_id
               WHERE c.embedding IS NOT NULL AND (p.embed_model = ? OR p.embed_model = '')
               ORDER BY c.id`,
            )
            .all(model)
        : this.db
            .prepare(
              `SELECT c.id, c.embedding, p.source FROM chunks c JOIN pages p ON p.id = c.page_id
               WHERE c.embedding IS NOT NULL ORDER BY c.id`,
            )
            .all()
    ) as { id: number; embedding: Uint8Array; source: string }[];

    // Ook binnen één model kan de dimensie nog uiteenlopen (een index van vóór
    // de kolom); de meest voorkomende wint, de rest doet niet mee in plaats van
    // als nulvector mee te scoren.
    const counts = new Map<number, number>();
    for (const row of rows) {
      const d = row.embedding.byteLength / 4;
      counts.set(d, (counts.get(d) ?? 0) + 1);
    }
    let dim = 0;
    let best = 0;
    for (const [d, n] of counts) if (n > best) [dim, best] = [d, n];

    const usable = rows.filter((row) => row.embedding.byteLength / 4 === dim);
    const ids = new Int32Array(usable.length);
    const matrix = new Float32Array(usable.length * dim);
    const sources: string[] = new Array(usable.length);
    usable.forEach((row, i) => {
      ids[i] = row.id;
      sources[i] = row.source;
      const { buffer, byteOffset, byteLength } = row.embedding;
      matrix.set(new Float32Array(buffer.slice(byteOffset, byteOffset + byteLength)), i * dim);
    });

    this.vectorCache = { ids, matrix, dim, sources, dataVersion: version, model };
    return this.vectorCache;
  }

  /**
   * Brute-force cosine over alle fragmenten — snel zat tot ~100k chunks.
   *
   * `sources` beperkt tot een selectie; `null` betekent alles. Het filter zit
   * in de lus en niet erachter: eerst alles scoren en dan pas wegstrepen zou de
   * top-K vullen met fragmenten die je niet gevraagd hebt, waarna er minder
   * resultaten overblijven dan er goede kandidaten waren.
   */
  vectorSearch(
    query: Float32Array,
    limit: number,
    model = '',
    sources: Set<string> | null = null,
  ): { id: number; score: number }[] {
    const { ids, matrix, dim, sources: perChunk } = this.loadVectors(model);
    if (!dim || query.length !== dim) return [];

    // Alleen de beste `limit` bijhouden, in twee vlakke arrays.
    //
    // Hiervóór werd élk fragment een object in een lijst die daarna volledig
    // gesorteerd werd: op 800.000 fragmenten zijn dat 800.000 allocaties en een
    // sortering van 800.000 elementen om er 60 over te houden. Dat kostte meer
    // dan de cosine zelf. Een lineaire invoeging is bij een top-60 sneller dan
    // een heap en houdt de code leesbaar.
    const besteIds = new Int32Array(limit);
    const besteScores = new Float64Array(limit);
    besteScores.fill(-Infinity);
    let gevuld = 0;
    let drempel = -Infinity;

    for (let i = 0; i < ids.length; i++) {
      if (sources && !sources.has(perChunk[i]!)) continue;
      let dot = 0;
      const offset = i * dim;
      for (let d = 0; d < dim; d++) dot += matrix[offset + d]! * query[d]!;
      // Verreweg de meeste fragmenten halen de lijst niet; die kosten nu één
      // vergelijking in plaats van een allocatie.
      if (gevuld === limit && dot <= drempel) continue;

      let p = Math.min(gevuld, limit - 1);
      while (p > 0 && besteScores[p - 1]! < dot) {
        besteScores[p] = besteScores[p - 1]!;
        besteIds[p] = besteIds[p - 1]!;
        p--;
      }
      besteScores[p] = dot;
      besteIds[p] = ids[i]!;
      if (gevuld < limit) gevuld++;
      drempel = besteScores[gevuld - 1]!;
    }

    const uit: { id: number; score: number }[] = [];
    for (let i = 0; i < gevuld; i++) uit.push({ id: besteIds[i]!, score: besteScores[i]! });
    return uit;
  }

  getChunks(ids: number[]): Map<number, StoredChunk> {
    const out = new Map<number, StoredChunk>();
    if (!ids.length) return out;
    const placeholders = ids.map(() => '?').join(',');
    const rows = this.db
      .prepare(
        `SELECT c.id, p.url, c.anchor_url, p.title, c.heading, c.text, p.source, p.source_updated
         FROM chunks c JOIN pages p ON p.id = c.page_id
         WHERE c.id IN (${placeholders})`,
      )
      .all(...ids) as {
      id: number;
      url: string;
      anchor_url: string;
      title: string;
      heading: string;
      text: string;
      source: string;
      source_updated: number | null;
    }[];

    for (const r of rows) {
      out.set(r.id, {
        id: r.id,
        source: r.source,
        sourceTitle: this.sourceTitle(r.source),
        sourceUpdated: r.source_updated,
        url: r.url,
        anchorUrl: r.anchor_url,
        pageTitle: r.title,
        heading: r.heading,
        text: r.text,
      });
    }
    return out;
  }
}
