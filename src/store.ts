import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { Chunk } from './chunk.js';
import { embeddableText } from './chunk.js';

export interface StoredChunk {
  id: number;
  pageId?: number;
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
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS pages (
  id          INTEGER PRIMARY KEY,
  url         TEXT NOT NULL,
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
  input_hash TEXT,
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
CREATE INDEX IF NOT EXISTS pages_source_url_idx ON pages(source, url);
CREATE INDEX IF NOT EXISTS pages_model_source_idx ON pages(embed_model, source);
CREATE INDEX IF NOT EXISTS pages_fetched_idx ON pages(fetched_at);
CREATE TABLE IF NOT EXISTS vector_changes (
  page_id INTEGER PRIMARY KEY,
  revision INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS vector_changes_revision_idx ON vector_changes(revision);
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
  // Geen escaping nodig: de tokenizer hierboven splitst op alles wat geen
  // letter, cijfer, `_` of `-` is, dus een aanhalingsteken kán niet in een term
  // zitten. De `replace` die hier stond was onbereikbaar.
  return terms.map((t) => `"${t}"`).join(' OR ');
}

/**
 * Blob naar vector en terug.
 *
 * De `byteOffset`-slice is geen detail: een `Float32Array` kan een view op een
 * grotere buffer zijn, en die ene keer vergeten levert stil de verkeerde
 * dimensie op. Het stond drie keer woordelijk uitgeschreven — twee keer heen,
 * één keer terug — dus stond die val er ook drie keer.
 */
const naarVector = (blob: Uint8Array): Float32Array =>
  new Float32Array(blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength));

const naarBlob = (vec: Float32Array): Uint8Array =>
  new Uint8Array(vec.buffer.slice(vec.byteOffset, vec.byteOffset + vec.byteLength));

/**
 * Waarmee een pagina wordt teruggevonden. `externalId` wint als hij er is; dat
 * is wat de bron als identiteit bedoelt en het enige dat een hernoeming
 * overleeft. Zonder id is de URL de identiteit, zoals vroeger.
 */
export interface PaginaSleutel {
  source: string;
  url?: string;
  externalId?: string | null;
}

type VectorBlock = { ids: Float64Array; matrix: Float32Array; dim: number; radius: number };
type CachedVectors = { blocks: VectorBlock[]; bytes: number };

export class Store {
  private readonly db: DatabaseSync;
  // Per pagina bewaren: één upload vervangt één matrix, ook bij een grote index.
  private statements = new Map<string, ReturnType<DatabaseSync['prepare']>>();
  private prepare(sql: string) {
    const statement = this.statements.get(sql);
    if (statement) {
      // Echt LRU: zonder deze verplaatsing is het FIFO, en dan gooit de grens
      // juist de statements van het startpad weg — die zijn het heetst. De
      // SQL-variatie is onbegrensd doordat `IN`-lijsten hun placeholders in de
      // string dragen; met het verdubbelende kandidaatbudget loopt dat tot
      // 8192 varianten op, en compileren kost daar 0,8 ms per stuk.
      this.statements.delete(sql);
      this.statements.set(sql, statement);
      return statement;
    }
    const nieuw = this.db.prepare(sql);
    if (this.statements.size >= 128) this.statements.delete(this.statements.keys().next().value!);
    this.statements.set(sql, nieuw);
    return nieuw;
  }
  private vectorCache: {
    pages: Map<number, CachedVectors>; bytes: number;
    revision: number; dataVersion: number; model: string;
  } | null = null;
  private readonly maxVectorCacheBytes: number;
  vectorCacheStats() {
    return { pages: this.vectorCache?.pages.size ?? 0, bytes: this.vectorCache?.bytes ?? 0, maxBytes: this.maxVectorCacheBytes };
  }
  private statsCache: { version: number; value: IndexStats } | null = null;

  /** Of deze Node-build FTS5 heeft; zo niet, dan zoeken we vector-only. */
  readonly hasFts: boolean;

  constructor(dbPath: string, options: { vectorCacheBytes?: number } = {}) {
    this.maxVectorCacheBytes = options.vectorCacheBytes ?? 512 * 1024 * 1024;
    if (!Number.isFinite(this.maxVectorCacheBytes) || this.maxVectorCacheBytes < 0) throw new Error('Invalid vector cache size.');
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
    // Vóór `SCHEMA`, want daarna bestaat `source` altijd en is dit niet meer te
    // zien. Een index van vóór de bronnen-omzetting draagt `pages.site`: een
    // sleutel die uit een URL of een pad werd afgeleid, en die dus niet
    // één-op-één op een `sources[].id` te leggen is. Raden zou hier het ergste
    // zijn — een verkeerde gok laat de app draaien met inhoud onder een bron
    // waar hij niet hoort. Dus één duidelijke fout die de vervolgstap noemt.
    const oldColumns = this.prepare('PRAGMA table_info(pages)').all() as { name: string }[];
    if (oldColumns.some((c) => c.name === 'site') && !oldColumns.some((c) => c.name === 'source')) {
      this.db.close();
      throw new Error(
        `De index in ${abs} is van vóór de omzetting naar bronnen: hij heeft nog een kolom "site" ` +
          `met een afgeleide sleutel. Die is niet automatisch op een "sources[].id" te leggen. ` +
          `Verwijder de index (index.db, index.db-wal en index.db-shm) en push de inhoud opnieuw.`,
      );
    }
    this.db.exec(SCHEMA);
    // Bestaande database van vóór deze kolom: toevoegen kan niet in SCHEMA,
    // want CREATE TABLE IF NOT EXISTS doet niets aan een tabel die er al is.
    const kolommen = this.prepare('PRAGMA table_info(pages)').all() as { name: string }[];
    const heeft = (naam: string) => kolommen.some((k) => k.name === naam);
    if (!heeft('embed_model')) {
      this.db.exec("ALTER TABLE pages ADD COLUMN embed_model TEXT NOT NULL DEFAULT ''");
    }
    if (!heeft('source_updated')) {
      this.db.exec('ALTER TABLE pages ADD COLUMN source_updated INTEGER');
    }
    if (!heeft('content_hash')) {
      this.db.exec('ALTER TABLE pages ADD COLUMN content_hash TEXT');
    }
    if (!heeft('input_hash')) this.db.exec('ALTER TABLE pages ADD COLUMN input_hash TEXT');
    if (!heeft('external_id')) {
      this.db.exec('ALTER TABLE pages ADD COLUMN external_id TEXT');
    }
    this.migratePageIdentity();
    this.ontdubbelIdentiteiten();
    // Uniek per bron, niet globaal: "PROJ-123" in Jira en "PROJ-123" in een
    // wiki zijn twee dingen. Een partiële index, want NULL betekent "deze bron
    // stuurt geen id" en dat mag zo vaak voorkomen als het wil.
    try {
      this.db.exec(
        `CREATE UNIQUE INDEX IF NOT EXISTS pages_source_extid_idx
         ON pages(source, external_id) WHERE external_id IS NOT NULL`,
      );
    } catch (err) {
      // Nooit een kale SQLite-regel laten ontsnappen: dit is het pad waar een
      // bestaande index op omvalt, en dan hoort er een vervolgstap bij.
      this.db.close();
      throw new Error(
        `De index in ${abs} bevat twee items met dezelfde id binnen één bron en kan niet worden ` +
          `omgezet. Verwijder de index (index.db, index.db-wal en index.db-shm) en push de inhoud ` +
          `opnieuw. (${(err as Error).message})`,
      );
    }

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

  /** SQLite kan de oude UNIQUE(url) niet laten vallen zonder de tabel te herbouwen. */
  /**
   * Ruimt het spookdubbel op dat de oude `UNIQUE(url)` kon maken.
   *
   * Onder die index leverde een hernoemde pagina een tweede rij op: zelfde
   * `external_id`, andere URL. Dat is precies waarom de identiteit naar
   * `(source, external_id)` is verhuisd — maar de unieke index die dat
   * afdwingt faalde dán op die dubbelen. Gemeten: de tabelherbouw committeerde,
   * de index-aanmaak gooide, en bij de vólgende start zag `migratePageIdentity`
   * geen `UNIQUE(url)` meer, sloeg over, en faalde identiek. De database was
   * daarmee permanent onstartbaar.
   *
   * De nieuwste rij wint: dat is de versie die de bron het laatst leverde.
   */
  private ontdubbelIdentiteiten(): void {
    const dubbel = this.prepare(
      `SELECT source, external_id FROM pages WHERE external_id IS NOT NULL
       GROUP BY source, external_id HAVING COUNT(*) > 1`,
    ).all() as { source: string; external_id: string }[];
    if (!dubbel.length) return;
    let weg = 0;
    this.transaction(() => {
      const zelfdeId = this.prepare(
        `SELECT id FROM pages WHERE source=? AND external_id=? ORDER BY fetched_at DESC, id DESC`,
      );
      for (const rij of dubbel) {
        const ids = zelfdeId.all(rij.source, rij.external_id) as { id: number }[];
        for (const { id } of ids.slice(1)) { this.deletePage(id); weg++; }
      }
    });
    console.warn(
      `  ℹ️  ${weg} dubbele pagina('s) opgeruimd: ${dubbel.length} item-id('s) stonden er meer dan\n` +
        `      één keer in, een restant van de oude URL-identiteit. De nieuwste versie is behouden.`,
    );
  }

  private migratePageIdentity(): void {
    const indexes = this.prepare('PRAGMA index_list(pages)').all() as { name: string; unique: number }[];
    const globalUrl = indexes.some((index) => {
      if (!index.unique) return false;
      const columns = this.prepare('SELECT name FROM pragma_index_info(?)').all(index.name) as { name: string }[];
      return columns.length === 1 && columns[0]?.name === 'url';
    });
    if (!globalUrl) return;
    this.db.exec('PRAGMA foreign_keys = OFF');
    try {
      this.transaction(() => {
        const definition = SCHEMA.slice(SCHEMA.indexOf('CREATE TABLE IF NOT EXISTS pages ('), SCHEMA.indexOf('CREATE TABLE IF NOT EXISTS chunks ('));
        this.db.exec(definition.replace('IF NOT EXISTS pages', 'pages_new'));
        this.db.exec(`INSERT INTO pages_new(id,url,source,title,description,language,fetched_at,source_updated,content_hash,input_hash,external_id,embed_model)
          SELECT id,url,source,title,description,language,fetched_at,source_updated,content_hash,input_hash,external_id,embed_model FROM pages;
          DROP TABLE pages;
          ALTER TABLE pages_new RENAME TO pages;`);
        this.db.exec(SCHEMA);
        if (this.prepare('PRAGMA foreign_key_check').all().length) {
          throw new Error('Migratie van pagina-identiteit brak een verwijzing; wijzigingen teruggedraaid.');
        }
      });
    } finally {
      this.db.exec('PRAGMA foreign_keys = ON');
    }
  }

  /**
   * Er is geschreven, maar geen vector veranderd.
   *
   * De zoekworker valt terug op een vólledige cachereset als `PRAGMA
   * data_version` opschuift terwijl `vectorRevision` gelijk blijft — dat is het
   * vangnet voor schrijvers buiten de app. Een schrijfactie van ónze kant die
   * alleen metadata raakt zag er precies zo uit: de tak in
   * `updatePageMetadata` die enkel `input_hash` bijwerkt committeerde wél maar
   * markeerde niets, waarna elke vraag tijdens een hervat-run de complete
   * vectorcache opnieuw van schijf las. Deze bump zegt "ik was het, en er is
   * niets aan de vectoren veranderd".
   */
  private bumpRevision(): number {
    const revision = Number(this.getMeta('vectorRevision') ?? 0) + 1;
    this.setMeta('vectorRevision', String(revision));
    this.statsCache = null;
    return revision;
  }

  /** Eén duurzame wijzigingsmarkering per pagina; ook de zoekworker ziet die. */
  private recordChange(pageId: number): void {
    const revision = this.bumpRevision();
    this.prepare(`INSERT INTO vector_changes(page_id, revision) VALUES(?, ?)
      ON CONFLICT(page_id) DO UPDATE SET revision = excluded.revision`).run(pageId, revision);
  }

  /**
   * Fragmenten die zijn geschreven door een Node zónder FTS5 hebben geen
   * trefwoordrijen, en verwijderingen zonder FTS5 laten juist wezen achter.
   * Wie tussen Node-builds wisselt zou dan blijvend halve zoekresultaten
   * krijgen, zonder dat iets dat meldt. Loopt het uiteen: opnieuw opbouwen.
   */
  /**
   * Markeren in plaats van tellen.
   *
   * De oude toets vergeleek `COUNT(chunks)` met `COUNT(chunks_fts)` en miste
   * daarmee elke divergentie met gelijk aantal — precies wat het gedocumenteerde
   * scenario oplevert. Op een Node zónder FTS5 laat `removeChunksOfPage` de
   * FTS-rijen staan en schrijft `upsertPage` er geen nieuwe: het aantal blijft
   * gelijk, maar `chunks.id` wordt nooit hergebruikt, dus `chunks_fts` wijst
   * naar dode rowids. BM25 levert dan een spook-id waar `getChunks` niets mee
   * kan, nieuwe inhoud is blijvend onvindbaar op trefwoord, en mét bronfilter
   * filtert de join de hele BM25-helft weg.
   *
   * De schrijver die deze vlag zet heeft `hasFts === false` en raakt
   * `chunks_fts` dus nooit; de lezer die hem wist heeft FTS5. Exact in plaats
   * van heuristisch — en het scheelt bij élke open een `BEGIN IMMEDIATE` plus
   * twee tellingen over de volledige tabel.
   */
  private markeerFtsVuil(): void {
    if (!this.hasFts) this.setMeta('ftsDirty', '1');
  }

  private repairFtsIfStale(): void {
    // Twee signalen, want ze dekken verschillende gevallen. De markering vangt
    // onze eigen schrijfacties op een Node zónder FTS5: die laten het aantal
    // gelijk maar leveren dode rowids op, en een telling ziet dat niet. De
    // telling vangt wat buiten de app gebeurde — een ander proces, een
    // handmatige ingreep — want daar weet geen enkele markering van.
    //
    // Tellen gebeurt búiten een transactie. Het stond in `BEGIN IMMEDIATE`, dus
    // élke open pakte de schrijflock, ook als er niets te herstellen viel:
    // gemeten 5183 ms voordat de constructor opgaf terwijl een bulk-upload de
    // lock vasthield. Een herstart van de server of van de zoekworker viel
    // daarmee om op iets dat verder in orde was. Verschillen de tellingen, dan
    // worden ze binnen de transactie opnieuw vastgesteld.
    const vuil = this.getMeta('ftsDirty') === '1';
    const tel = () => ({
      chunks: (this.prepare('SELECT COUNT(*) n FROM chunks').get() as { n: number }).n,
      indexed: (this.prepare('SELECT COUNT(*) n FROM chunks_fts').get() as { n: number }).n,
    });
    if (!vuil) {
      const eerste = tel();
      if (eerste.chunks === eerste.indexed) { this.setMeta('ftsDirty', '0'); return; }
    }

    let hersteld: { chunks: number; indexed: number } | null = null;
    this.transaction(() => {
      // Binnen de lock opnieuw tellen: een gelijktijdige indexrun kan tussen de
      // controle hierboven en dit punt door gecommit hebben, en dan zou de
      // server een volledige herbouw doen op grond van een verschil dat niet
      // meer bestaat.
      const { chunks, indexed } = tel();
      this.setMeta('ftsDirty', '0');
      if (!vuil && chunks === indexed) return;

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
    const row = this.prepare('PRAGMA data_version').get() as { data_version: number };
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
    this.statements.clear();
    this.vectorCache = null;
    this.statsCache = null;
    this.db.close();
  }

  getMeta(key: string): string | null {
    const row = this.prepare('SELECT value FROM meta WHERE key = ?').get(key) as
      | { value: string }
      | undefined;
    return row?.value ?? null;
  }

  setMeta(key: string, value: string): void {
    this
      .prepare(
        'INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      )
      .run(key, value);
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
    inputHash: string | null;
    embedModel: string;
    url: string;
    title: string;
    externalId: string | null;
  } | null {
    const row = this.vindPagina(sleutel);
    if (!row) return null;
    return {
      sourceUpdated: row.source_updated,
      hash: row.content_hash,
      inputHash: row.input_hash,
      embedModel: row.embed_model,
      url: row.url,
      title: row.title,
      externalId: row.external_id,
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
        title: string;
        source_updated: number | null;
        content_hash: string | null;
        input_hash: string | null;
        embed_model: string;
        external_id: string | null;
      }
    | undefined {
    const kolommen = 'id, url, title, source_updated, content_hash, input_hash, embed_model, external_id';
    if (sleutel.externalId) {
      const opId = this
        .prepare(`SELECT ${kolommen} FROM pages WHERE source = ? AND external_id = ?`)
        .get(sleutel.source, sleutel.externalId) as never;
      if (opId) return opId;
    }
    if (!sleutel.url) return undefined;
    // Alleen een rij zonder id mag bij een eerste upload de oude URL-identiteit inruilen.
    const legacy = sleutel.externalId ? ' AND external_id IS NULL' : '';
    return this.prepare(`SELECT ${kolommen} FROM pages WHERE source = ? AND url = ?${legacy} ORDER BY id LIMIT 1`)
      .get(sleutel.source, sleutel.url) as never;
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
      inputHash?: string | null;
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
      if (existing) this.removeChunksOfPage(existing.id);
      const values = [page.url, page.source, page.title, page.description, page.language,
        Date.now(), page.embedModel ?? '', page.sourceUpdated ?? null,
        page.contentHash ?? null, page.externalId ?? null, page.inputHash ?? null];
      const pageId = existing?.id ?? Number(this.prepare(
        `INSERT INTO pages(url, source, title, description, language, fetched_at, embed_model, source_updated, content_hash, external_id, input_hash)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`).get(...values)!.id);
      if (existing) {
        this.prepare(`UPDATE pages SET url=?, source=?, title=?, description=?, language=?,
          fetched_at=?, embed_model=?, source_updated=?, content_hash=?, external_id=?, input_hash=? WHERE id=?`)
          .run(...values, pageId);
      }

      const insertChunk = this.prepare(
        `INSERT INTO chunks(page_id, ordinal, heading, anchor_url, text, embedding)
         VALUES(?, ?, ?, ?, ?, ?)`,
      );
      const insertFts = this.hasFts
        ? this.prepare('INSERT INTO chunks_fts(rowid, text, heading, title) VALUES(?, ?, ?, ?)')
        : null;
      // Zonder FTS5 schrijven we geen trefwoordrijen, dus de index loopt achter.
      this.markeerFtsVuil();

      chunks.forEach((chunk, i) => {
        const vec = embeddings[i];
        // Alleen het eigen deel van de buffer: een Float32Array kan een view op
        // een groter geheel zijn, en dan zou hier de verkeerde dimensie landen.
        const blob = vec
          ? naarBlob(vec)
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
      this.recordChange(pageId);
    });
  }

  private removeChunksOfPage(pageId: number): void {
    // Zonder FTS5 blijven de trefwoordrijen staan en wijzen ze straks naar
    // rowids die niet meer bestaan.
    this.markeerFtsVuil();
    if (this.hasFts) {
      const ids = this.prepare('SELECT id FROM chunks WHERE page_id = ?').all(pageId) as {
        id: number;
      }[];
      const delFts = this.prepare('DELETE FROM chunks_fts WHERE rowid = ?');
      for (const { id } of ids) delFts.run(id);
    }
    this.prepare('DELETE FROM chunks WHERE page_id = ?').run(pageId);
  }

  /** Hoeveel pagina's er onder deze bron in de index staan. */
  countPages(source: string): number {
    return (
      this.prepare('SELECT COUNT(*) n FROM pages WHERE source = ?').get(source) as { n: number }
    ).n;
  }

  /** Verwijdert expliciet een hele bron; een onvolledige upload is nooit een verwijderopdracht. */
  removeSource(source: string): number {
    return this.transaction(() => {
      const rows = this.prepare('SELECT id FROM pages WHERE source = ?').all(source) as { id: number }[];
      for (const { id } of rows) this.deletePage(id);
      return rows.length;
    });
  }

  private deletePage(id: number): void {
    this.removeChunksOfPage(id);
    this.prepare('DELETE FROM pages WHERE id = ?').run(id);
    this.recordChange(id);
  }

  removePage(key: PaginaSleutel): boolean {
    return this.transaction(() => {
      const row = this.vindPagina(key);
      if (!row) return false;
      this.deletePage(row.id);
      return true;
    });
  }

  /** Een verhuizing of nieuwe datum verandert geen embedding. */
  updatePageMetadata(key: PaginaSleutel, url: string, updated: number | null, inputHash?: string): boolean {
    return this.transaction(() => {
      const row = this.vindPagina(key);
      if (!row) return false;
      const changed = row.url !== url || row.source_updated !== updated || row.external_id !== key.externalId;
      if (!changed) {
        if (inputHash && row.input_hash !== inputHash) {
          this.prepare('UPDATE pages SET input_hash=? WHERE id=?').run(inputHash, row.id);
          // Wél markeren, ook al verandert er geen vector: zonder deze bump
          // schuift `data_version` op terwijl `vectorRevision` gelijk blijft,
          // en dát leest de zoekworker als "een vreemde schreef" — waarop hij
          // de héle vectorcache weggooit. Bij een hervat-run over duizenden
          // ongewijzigde items gebeurt dat per commit.
          this.bumpRevision();
        }
        return false;
      }
      if (row.url !== url) {
        const chunks = this.prepare('SELECT id, anchor_url FROM chunks WHERE page_id=?').all(row.id) as { id: number; anchor_url: string }[];
        const update = this.prepare('UPDATE chunks SET anchor_url=? WHERE id=?');
        for (const chunk of chunks) {
          const suffix = chunk.anchor_url.startsWith(row.url) ? chunk.anchor_url.slice(row.url.length) : '';
          update.run(url + suffix, chunk.id);
        }
      }
      this.prepare('UPDATE pages SET url=?, source_updated=?, external_id=?, fetched_at=? WHERE id=?')
        .run(url, updated, key.externalId ?? row.external_id, Date.now(), row.id);
      if (inputHash) this.prepare('UPDATE pages SET input_hash=? WHERE id=?').run(inputHash, row.id);
      // Alleen de anchor-URL's van de fragmenten kunnen hier veranderd zijn; de
      // vectoren niet. `recordChange` zou die pagina uit de cache gooien, en dat
      // is precies wat deze functie goedkoop wil houden.
      if (row.url !== url) this.recordChange(row.id);
      else this.bumpRevision();
      return true;
    });
  }

  /** Alleen vectoren van dit item en dit model; een gewijzigde titel verandert de sleutel. */
  reusableEmbeddings(key: PaginaSleutel, model: string): Map<string, Float32Array> {
    const page = this.vindPagina(key);
    if (!page || page.embed_model !== model) return new Map();
    const rows = this.prepare('SELECT heading,text,embedding FROM chunks WHERE page_id=? AND embedding IS NOT NULL')
      .all(page.id) as { heading: string; text: string; embedding: Uint8Array }[];
    return new Map(rows.map((row) => [embeddableText({ pageTitle: page.title, heading: row.heading, text: row.text }),
      naarVector(row.embedding)]));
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
    this.statsCache = null;
  }

  /** Wat de bezoeker leest. Een onbekende id valt terug op de id zelf. */
  sourceTitle(id: string): string {
    return this.declared.find((s) => s.id === id)?.title ?? id;
  }

  /** Welke bron-id's er daadwerkelijk pagina's in de index hebben. */
  sourceIds(): string[] {
    return (
      this.prepare('SELECT DISTINCT source FROM pages ORDER BY source').all() as {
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
    const rijen = this
      .prepare(
        `SELECT p.source,
                COUNT(DISTINCT p.id)   AS pages,
                COUNT(c.id)            AS chunks,
                MIN(p.source_updated)  AS oudste,
                MAX(p.source_updated)  AS nieuwste,
                COUNT(DISTINCT CASE WHEN p.source_updated IS NULL THEN p.id END) AS zonderDatum,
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
    // Eén vorm voor beide gevallen; de deling stond er anders twee keer, en dat
    // is precies het soort regel dat bij de volgende wijziging uiteenloopt.
    const rij = (
      id: string,
      title: string,
      inConfig: boolean,
      r: (typeof rijen)[number] | undefined,
    ): SourceStats => ({
      id,
      title,
      inConfig,
      pages: r?.pages ?? 0,
      chunks: r?.chunks ?? 0,
      chunksPerPage: r && r.pages ? r.chunks / r.pages : 0,
      oldestUpdate: r?.oudste ?? null,
      newestUpdate: r?.nieuwste ?? null,
      withoutDate: r?.zonderDatum ?? 0,
      lastUpload: r?.laatstGeupload ?? null,
    });

    const uit: SourceStats[] = this.declared.map((d) => {
      const r = perBron.get(d.id);
      perBron.delete(d.id);
      return rij(d.id, d.title, true, r);
    });
    for (const r of perBron.values()) uit.push(rij(r.source, r.source, false, r));
    return uit;
  }

  stats(): IndexStats {
    const version = this.dataVersion();
    if (this.statsCache?.version === version) return this.statsCache.value;
    const pages = (this.prepare('SELECT COUNT(*) n FROM pages').get() as { n: number }).n;
    const chunks = (this.prepare('SELECT COUNT(*) n FROM chunks').get() as { n: number }).n;
    const perBron = new Map(
      (
        this.prepare('SELECT source, COUNT(*) n FROM pages GROUP BY source').all() as {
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
    const last = this.prepare('SELECT MAX(fetched_at) AS last FROM pages').get()!.last;
    const models = this.prepare("SELECT DISTINCT embed_model AS model FROM pages WHERE embed_model != ''").all() as { model: string }[];
    const value: IndexStats = {
      pages,
      chunks,
      sources,
      lastIndexedAt: last ? Number(last) : null,
      embedModel: models.length === 1 ? models[0]!.model : null,
    };
    this.statsCache = { version, value };
    return value;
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
      const rows = this.prepare(sql).all(query, ...(sources ? [...sources] : []), limit) as {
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

  /** Bronfilter vóór vector-I/O; LRU begrenst de matrices, grote pagina's streamen. */
  private *loadVectors(model: string, sources: Set<string> | null, cancelled: () => boolean): Generator<VectorBlock> {
    const check = () => { if (cancelled()) throw new DOMException('Search cancelled', 'AbortError'); };
    check();
    if (sources && !sources.size) return;
    const dataVersion = this.dataVersion();
    const revision = Number(this.getMeta('vectorRevision') ?? 0);
    let cache = this.vectorCache;
    if (!cache || cache.model !== model || revision < cache.revision ||
      (cache.dataVersion !== dataVersion && cache.revision === revision)) {
      cache = this.vectorCache = { model, revision, dataVersion, pages: new Map(), bytes: 0 };
    } else if (revision !== cache.revision) {
      for (const row of this.prepare('SELECT page_id FROM vector_changes WHERE revision > ?').iterate(cache.revision)) {
        check();
        const id = Number(row.page_id);
        const old = cache.pages.get(id);
        if (old) { cache.bytes -= old.bytes; cache.pages.delete(id); }
      }
      cache.revision = revision;
      cache.dataVersion = dataVersion;
    }
    // Vol is klaar: níét evicteren om ruimte te maken.
    //
    // De scan hieronder loopt élke zoekactie in `ORDER BY id`, en dat is het
    // pessimale geval voor LRU. Gemeten met een cache die precies de helft van
    // de pagina's kon houden: 5% hitrate in plaats van 50%, omdat elke miss
    // precies de pagina wegwierp die een paar stappen later weer aan de beurt
    // was. Op schaal (3,3 GB vectoren tegen `vectorCacheMiB: 512`) betekende
    // dat elke vraag een volledige koude scan, plús de retentie en GC-druk van
    // een halve gigabyte die niets opleverde.
    //
    // Door te behouden wat er staat blijft de kop van de scan permanent
    // resident en scoort die élke vraag. Ruimte komt vrij via de
    // revisie-invalidatie hierboven; dát is het enige dat inhoudelijk hoort te
    // evicteren.
    const save = (id: number, blocks: VectorBlock[], bytes: number) => {
      if (bytes && cache!.bytes + bytes <= this.maxVectorCacheBytes) {
        cache!.pages.set(id, { blocks, bytes }); cache!.bytes += bytes;
      }
    };
    const read = function* (this: Store, ids: number[]): Generator<VectorBlock> {
      const sql = `SELECT id,page_id,embedding FROM chunks WHERE page_id IN (${ids.map(() => '?').join(',')})
        AND embedding IS NOT NULL ORDER BY page_id,id`;
      let pageId = -1, dim = 0, rows: { id: number; embedding: Uint8Array }[] = [];
      let blocks: VectorBlock[] = [], bytes = 0, retain = true;
      const pageBudget = Math.min(this.maxVectorCacheBytes, 8 * 1024 * 1024);
      const block = (): VectorBlock => {
        const matrix = new Float32Array(rows.length * dim);
        const chunkIds = new Float64Array(rows.length);
        let radiusSquared = 0;
        rows.forEach((row, i) => {
          check();
          const vec = naarVector(row.embedding);
          matrix.set(vec, i * dim); chunkIds[i] = row.id;
          let distance = 0;
          for (let d = 0; d < dim; d++) distance += (vec[d]! - matrix[d]!) ** 2;
          radiusSquared = Math.max(radiusSquared, distance);
        });
        const value = { ids: chunkIds, matrix, dim, radius: Math.sqrt(radiusSquared) };
        bytes += matrix.byteLength + chunkIds.byteLength;
        if (bytes > pageBudget) { retain = false; blocks = []; }
        if (retain) blocks.push(value);
        rows = [];
        return value;
      };
      for (const raw of this.prepare(sql).iterate(...ids)) {
        check();
        const row = raw as unknown as { id: number; page_id: number; embedding: Uint8Array };
        const nextDim = row.embedding.byteLength / 4;
        if (!Number.isInteger(nextDim) || nextDim <= 0) continue;
        if (rows.length && (row.page_id !== pageId || dim !== nextDim || rows.length >= 128 || (rows.length + 1) * dim * 4 > 1024 * 1024)) yield block();
        if (row.page_id !== pageId) {
          if (retain && pageId !== -1) save(pageId, blocks, bytes);
          pageId = row.page_id; blocks = []; bytes = 0; retain = true;
        }
        dim = nextDim; rows.push(row);
      }
      if (rows.length) yield block();
      if (retain && pageId !== -1) save(pageId, blocks, bytes);
    }.bind(this);
    const selected = sources?.size ? [...sources] : null;
    const sql = `SELECT id FROM pages WHERE embed_model=?${selected ? ` AND source IN (${selected.map(() => '?').join(',')})` : ''} ORDER BY id`;
    const pending: number[] = [];
    for (const row of this.prepare(sql).iterate(model, ...(selected ?? []))) {
      check();
      const id = Number(row.id);
      const hit = cache.pages.get(id);
      if (hit) {
        // Eerst eerdere ID's afhandelen: gelijke scores houden een stabiele volgorde.
        if (pending.length) { yield* read(pending); pending.length = 0; }
        // Niet herordenen: de volgorde ís de scanvolgorde, en bij een
        // sequentiële scan maakt LRU-herordening de cache waardeloos (zie
        // `save`). De Map blijft dus staan zoals hij gevuld is.
        yield* hit.blocks;
      } else {
        pending.push(id);
        if (pending.length >= 128) { yield* read(pending); pending.length = 0; }
      }
    }
    if (pending.length) yield* read(pending);
  }

  /** Top-K zonder volledige sortering. De server voert dit in zijn zoekworker uit. */
  vectorSearch(query: Float32Array, limit: number, model = '', sources: Set<string> | null = null,
    cancelled: () => boolean = () => false): { id: number; score: number }[] {
    if (limit <= 0) return [];
    const pages = this.loadVectors(model, sources, cancelled);
    let queryNormSquared = 0;
    for (const value of query) queryNormSquared += value * value;
    const queryNorm = Math.sqrt(queryNormSquared);
    const ids = new Float64Array(limit);
    const scores = new Float64Array(limit).fill(-Infinity);
    let filled = 0;
    for (const page of pages) {
      if (cancelled()) throw new DOMException('Search cancelled', 'AbortError');
      if (page.dim !== query.length) continue;
      if (filled === limit) {
        let centerDot = 0;
        for (let d = 0; d < page.dim; d++) centerDot += page.matrix[d]! * query[d]!;
        const reach = page.radius * queryNorm;
        // Cauchy-Schwarz geeft een bovengrens op iedere vector in dit blok.
        // Marge voor afronding, behalve bij exact identieke vectoren (radius=0).
        const upper = centerDot + reach + (page.radius === 0 ? 0 : 1e-6 * (1 + Math.abs(centerDot) + reach));
        if (upper <= scores[filled - 1]!) continue;
      }
      for (let i = 0; i < page.ids.length; i++) {
        let dot = 0;
        const offset = i * page.dim;
        for (let d = 0; d < page.dim; d++) dot += page.matrix[offset + d]! * query[d]!;
        if (filled === limit && dot <= scores[filled - 1]!) continue;
        let pos = Math.min(filled, limit - 1);
        while (pos > 0 && scores[pos - 1]! < dot) {
          scores[pos] = scores[pos - 1]!;
          ids[pos] = ids[pos - 1]!;
          pos--;
        }
        scores[pos] = dot;
        ids[pos] = page.ids[i]!;
        if (filled < limit) filled++;
      }
    }
    return Array.from({ length: filled }, (_, i) => ({ id: ids[i]!, score: scores[i]! }));
  }

  /** Eén SQLite-snapshot voorkomt dat een upload kandidaat-id's tussendoor vervangt. */
  searchCandidates(question: string, vector: Float32Array | null, limit: number, model: string,
    sources: Set<string> | null, signal?: AbortSignal, cancelled?: () => boolean) {
    this.db.exec('BEGIN');
    try {
      const vectorHits = vector ? this.vectorSearch(vector, limit, model, sources, cancelled ?? (() => signal?.aborted ?? false)) : [];
      const keywordHits = this.keywordSearch(question, limit, sources);
      const chunks = this.getChunks([...new Set([...vectorHits, ...keywordHits].map((h) => h.id))]);
      return { vectorHits, keywordHits, chunks };
    } finally {
      this.db.exec('COMMIT');
    }
  }

  getChunks(ids: number[]): Map<number, StoredChunk> {
    const out = new Map<number, StoredChunk>();
    if (!ids.length) return out;
    const placeholders = ids.map(() => '?').join(',');
    const rows = this
      .prepare(
        `SELECT c.id, p.id AS page_id, p.url, c.anchor_url, p.title, c.heading, c.text, p.source, p.source_updated
         FROM chunks c JOIN pages p ON p.id = c.page_id
         WHERE c.id IN (${placeholders})`,
      )
      .all(...ids) as {
      id: number;
      page_id: number;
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
        pageId: r.page_id,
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
