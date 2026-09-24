import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

/**
 * Een gedeclareerde bron. Meer is het niet: de app haalt zelf niets meer op, hij
 * ontvángt. Wat er in een bron terechtkomt bepaalt het script dat naar
 * `POST /api/upload/:source` uploadt — een export uit Jira, uit Confluence,
 * of waar dan ook vandaan.
 *
 * Dat is de reden dat `url`, `path`, `scope`, `maxPages`, `include` en
 * `exclude` hier niet meer staan: dat zijn instructies voor wie ophaalt, en die
 * woont buiten de app.
 */
export interface Source {
  /**
   * De identiteit van deze bron, door jou gekozen en niet afgeleid. Hij komt
   * onder `pages.source` te staan, `pruneSourcesExcept` werkt erop, en hij staat
   * in `?sources=` van een gedeelde link.
   *
   * Expliciet, omdat een afgeleide sleutel al een keer een complete index heeft
   * gewist: die was `file://` plus het absolute pad, dus dezelfde config in een
   * container (werkmap `/app`) gaf een andere sleutel en de eerste run ruimde
   * alles op wat hij niet terugzag — in stilte, want dat ziet er van binnen
   * precies zo uit als een bron die je zelf uit de config haalde.
   *
   * Hij is daarmee ook **permanent**: verander je hem, dan is de inhoud eronder
   * wees en ruimt de volgende start hem op. Er is bewust geen hernoemhulp — één
   * pad dat zelden gedraaid wordt, is één pad dat zelden klopt.
   *
   * Beperkt tot letters, cijfers, `.`, `_` en `-`: hij gaat onversleuteld de
   * querystring in.
   */
  id: string;
  /**
   * Het label in de bron-keuze van de UI en op de verwijzingen onder een
   * antwoord. Verplicht: er is niets meer om op terug te vallen sinds de app
   * niet meer crawlt en dus geen paginatitel meer "ziet".
   */
  title: string;
}

/** Wat elk modelendpoint gemeen heeft. */
interface Endpoint {
  host: string;
  /**
   * Leeg = bij het opstarten zelf ontdekken. Zijn er meerdere, dan wint de
   * eerste — met de keuze én de lijst in de terminal, want een verkeerd geraden
   * embed-model levert vectoren op die nergens op slaan.
   */
  model: string;
  /** `auto` (ontdekken), `ollama` (eigen API) of `openai` (vLLM en verwanten). */
  protocol: string;
  /**
   * Hoe lang Ollama het model na een verzoek in het geheugen houdt. Een string
   * moet een Go-duur zijn (`10m`, `30s`); getallen zijn seconden, en `-1`
   * (zonder aanhalingstekens) betekent onbeperkt. Bij `openai` genegeerd — daar
   * staat het model altijd geladen.
   */
  keepAlive: string | number;
}

export interface ChatEndpoint extends Endpoint {
  temperature: number;
  /**
   * Het contextvenster. Bij Ollama sturen we dit mee als `num_ctx`; bij een
   * OpenAI-compatibele server ligt het vast bij het starten (`--max-model-len`)
   * en is deze waarde dus een *aanname over die server*, die alleen het
   * promptbudget begrenst. Zet hem gelijk, anders over- of onderschat je het.
   */
  numCtx: number;
  /** Hoe lang bij het opstarten op de modelserver gewacht wordt. */
  startupTimeoutMs: number;
  /** Het model bij het opstarten alvast inladen. */
  warmup: boolean;
  /**
   * Bovengrens op de lengte van één antwoord. Zonder deze grens genereert een
   * model dat geen einde-signaal geeft door tot het contextvenster vol is —
   * minutenlang, met een bezet modelslot.
   */
  maxTokens: number;
  /**
   * De systeemtekst in de eerste user-beurt vouwen in plaats van als eigen
   * bericht sturen. Nodig voor chat-templates die geen system-role kennen
   * (de Gemma-familie); staat dit uit, dan wordt het na één HTTP 400 alsnog
   * automatisch aangezet.
   */
  foldSystemPrompt: boolean;
}

export type EmbedEndpoint = Endpoint;

export interface AppConfig {
  title: string;
  subtitle: string;
  /**
   * De bronnen waar inhoud onder mag vallen. Alleen declaraties: de app haalt
   * niets meer op, dus er staat niet bij wáár de inhoud vandaan komt. Pushen
   * kan alleen naar een id die hier staat.
   */
  sources: Source[];
  /** Het model dat antwoorden schrijft. Mag op een remote GPU-machine staan. */
  chat: ChatEndpoint;
  /**
   * Het model dat vectoren maakt — bij het indexeren én bij elke vraag opnieuw,
   * want de vraag moet in dezelfde vectorruimte belanden als de fragmenten.
   * `null` betekent: geen vectoren, alleen trefwoordzoeken. Dat is een geldige
   * keuze (een image met een ingebakken index en alleen een chatmodel), maar het
   * kost je precies het semantische zoeken, dus de app zegt het hardop.
   */
  embed: EmbedEndpoint | null;
  chunk: { targetChars: number; overlapChars: number; minChars: number };
  search: {
    candidates: number;
    /** Bovengrens voor gecachete vectormatrices; 0 schakelt caching uit. */
    vectorCacheMiB: number;
    topK: number;
    minScore: number;
    /** Ondergrens voor cosine, vóór RRF. Stem af met eigen evaluatievragen. */
    minVectorScore: number;
    /**
     * Hoe zwaar de leeftijd van een pagina meeweegt, als factor op de
     * RRF-score: `1 + boost` voor iets van nu, `1` op de halfwaardetijd,
     * `1 - boost` voor iets veel ouders. `0` zet het uit.
     *
     * Het middelpunt ligt bewust op 1, zodat een pagina zónder datum — elke
     * gecrawlde pagina — neutraal is. Een factor die alleen omhoog kan, zou
     * elk gedateerd item elke ongedateerde pagina laten verslaan puur omdat
     * het een datum draagt.
     *
     * Twee losse velden en geen genest object: `mergeSection` is ondiep en
     * `controleerTypen` kijkt naar primitieven, dus een genest object zou
     * ongecontroleerd binnenkomen — precies de stilte waar de rest van dit
     * bestand tegen beschermt.
     */
    recencyBoost: number;
    /** Na hoeveel dagen de weging op 1 uitkomt; zie `recencyBoost`. */
    recencyHalfLifeDays: number;
  };
  server: {
    port: number;
    host: string;
    /**
     * Hoe groot het hele uploadverzoek mag zijn, in bytes.
     *
     * Fastify staat standaard 1 MB toe, en dat is voor een lange
     * Confluence-pagina te weinig — die kreeg dan een kale `Payload Too Large`
     * terug. Instelbaar omdat de grens van je inhoud afhangt en niet van de
     * app. Ook bij een array geldt deze grens voor het hele verzoek.
     */
    maxUploadBytes: number;
    questionConcurrency: number;
    uploadConcurrency: number;
    uploadItemConcurrency: number;
    embedConcurrency: number;
    embedBatchSize: number;
    embedBatchBytes: number;
    maxQueuedRequests: number;
  };
  answerLanguage: string;
  dbPath: string;
}

/**
 * De omgevingsvariabelen heetten `AI_SITE_*` voordat het project SiteMind werd.
 * Stil negeren van de oude naam is het ergste van drie kwaden: wie
 * `AI_SITE_INSECURE_TLS=1` zet en niets ziet gebeuren, denkt dat de vlag werkt.
 * Stil accepteren is net zo goed fout — dan blijft de oude naam eeuwig leven.
 * Dus: één duidelijke fout die de nieuwe naam noemt.
 */
export function readEnv(naam: string): string | undefined {
  const nieuw = process.env[`SITEMIND_${naam}`];
  if (nieuw !== undefined) return nieuw;
  if (process.env[`AI_SITE_${naam}`] !== undefined) {
    throw new Error(
      `AI_SITE_${naam} bestaat niet meer — de variabele heet sinds de naamswijziging SITEMIND_${naam}.`,
    );
  }
  return undefined;
}

const DEFAULTS: Omit<AppConfig, 'sources' | 'embed'> & { embed: EmbedEndpoint } = {
  title: 'SiteMind',
  subtitle: 'Je site denkt met je mee',
  chat: {
    host: 'http://127.0.0.1:11434',
    model: '',
    protocol: 'auto',
    temperature: 0.2,
    numCtx: 8192,
    startupTimeoutMs: 30_000,
    keepAlive: '10m',
    warmup: true,
    maxTokens: 1500,
    foldSystemPrompt: false,
  },
  embed: {
    host: 'http://127.0.0.1:11434',
    model: 'bge-m3',
    protocol: 'auto',
    keepAlive: '10m',
  },
  chunk: { targetChars: 1400, overlapChars: 200, minChars: 120 },
  // De twee recency-waarden zijn beredeneerd, niet gemeten: er was nog geen
  // gedateerde inhoud om ze op te toetsen. Zet `recencyBoost` op 0 om de
  // weging uit te zetten en exact de oude volgorde terug te krijgen.
  search: { vectorCacheMiB: 512, candidates: 60, topK: 8, minScore: 0, minVectorScore: 0.35, recencyBoost: 0.15, recencyHalfLifeDays: 180 },
  server: { port: 4173, host: '127.0.0.1', maxUploadBytes: 8 * 1024 * 1024,
    questionConcurrency: 2, uploadConcurrency: 4, uploadItemConcurrency: 8,
    embedConcurrency: 2, embedBatchSize: 32, embedBatchBytes: 131072, maxQueuedRequests: 16 },
  answerLanguage: 'auto',
  dbPath: 'data/index.db',
};

/** Zie `Source.id`: hij belandt in een querystring, dus geen vrije tekst. */
const ID_PATROON = /^[A-Za-z0-9._-]+$/;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** OLLAMA_HOST mag "host:poort" zijn; onze fetch heeft een volledige URL nodig. */
function normalizeHost(value: string): string {
  const trimmed = value.trim();
  return /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
}

/**
 * Ondiepe merge per sectie. Geeft altijd een kopie terug — anders zou een
 * latere wijziging (zoals de OLLAMA_HOST-override) het module-globale
 * DEFAULTS-object vervuilen.
 *
 * Onbekende sleutels zijn nu een fout in plaats van stilte. `"timeoutms": 1`
 * laadde zonder één woord met de standaard van 20 seconden erin, en `"ollma"`
 * op topniveau verdween helemaal — je denkt dan dat je iets hebt ingesteld
 * terwijl er niets gebeurt, en dat is niet te onderscheiden van een bug.
 */
function mergeSection<T extends object>(base: T, override: unknown, waar: string, bron: string): T {
  if (!isRecord(override)) {
    if (override !== undefined) {
      throw new Error(`${waar} in ${bron} moet een object zijn (kreeg: ${JSON.stringify(override)}).`);
    }
    return { ...base };
  }
  const onbekend = Object.keys(override).filter((k) => !(k in base));
  if (onbekend.length) {
    throw new Error(
      `Onbekende sleutel${onbekend.length > 1 ? 's' : ''} ${onbekend.map((k) => `"${waar}.${k}"`).join(', ')} ` +
        `in ${bron}. Bekend zijn: ${Object.keys(base).join(', ')}.`,
    );
  }
  const merged = { ...base, ...override } as T;
  controleerTypen(base, merged, waar, bron);
  return merged;
}

/**
 * Elk veld moet het type van zijn standaardwaarde houden, en getallen moeten
 * bruikbaar zijn. Zonder deze controle kwam `concurrency: "vier"` als NaN in
 * `Array.from({ length: NaN })` terecht: nul workers, nul pagina's, en een
 * diagnose die je naar het netwerk stuurde voor een tikfout in de config.
 */
/**
 * Velden waar nul geen betekenis heeft maar wél stil doorwerkt: `concurrency: 0`
 * gaf nul workers en dus nul pagina's, `topK: 0` gaf nooit bronnen, en
 * `targetChars: 0` liet het chunken op een `RangeError` stuklopen. Nul is
 * elders juist zinvol (`minScore`, `requestDelayMs`, `maxAgeHours`), dus dit is
 * een lijst en geen algemene regel.
 */
const MINSTENS_EEN = new Set([
  'search.recencyHalfLifeDays',
  'chunk.targetChars',
  'chunk.minChars',
  'search.candidates',
  'search.topK',
  'chat.numCtx',
  'chat.startupTimeoutMs',
  'chat.maxTokens',
  'server.port',
  'server.maxUploadBytes',
  'server.questionConcurrency',
  'server.uploadConcurrency',
  'server.uploadItemConcurrency',
  'server.embedConcurrency',
  'server.embedBatchSize',
  'server.embedBatchBytes',
]);

function controleerTypen<T extends object>(base: T, merged: T, waar: string, bron: string): void {
  for (const key of Object.keys(base) as (keyof T & string)[]) {
    const standaard = base[key];
    const waarde = merged[key];
    const pad = `${waar}.${key}`;

    if (typeof standaard === 'boolean' && typeof waarde !== 'boolean') {
      throw new Error(`${pad} in ${bron} moet true of false zijn (kreeg: ${JSON.stringify(waarde)}).`);
    }
    if (typeof standaard === 'number') {
      if (typeof waarde !== 'number' || !Number.isFinite(waarde) || waarde < 0) {
        throw new Error(
          `${pad} in ${bron} moet een getal van 0 of hoger zijn (kreeg: ${JSON.stringify(waarde)}).`,
        );
      }
      if (MINSTENS_EEN.has(pad) && waarde < 1) {
        throw new Error(
          `${pad} in ${bron} moet minstens 1 zijn (kreeg: ${JSON.stringify(waarde)}); ` +
            'met 0 doet de app niets en meldt dat niet.',
        );
      }
      if ((pad.startsWith('server.') || ['chat.numCtx', 'chat.maxTokens', 'search.topK', 'search.candidates'].includes(pad)) && !Number.isInteger(waarde)) {
        throw new Error(`${pad} moet een geheel getal zijn.`);
      }
      if (['search.minVectorScore', 'search.recencyBoost'].includes(pad) && waarde > 1) {
        throw new Error(`${pad} moet tussen 0 en 1 liggen.`);
      }
    }
    // Strings met een vrije vorm (host, keepAlive) worden elders gecontroleerd;
    // hier alleen dat het type niet omslaat. De getal-uitzondering bestaat voor
    // `keepAlive: string | number` en gold per ongeluk voor élk tekstveld:
    // `"model": 3` kwam er zo doorheen en knalde pas in `provider.ts` op
    // `.trim()` — een TypeError, dus geen ModelError, dus geen nette melding.
    const magGetal = pad.endsWith('.keepAlive');
    if (typeof standaard === 'string' && typeof waarde !== 'string' && !(magGetal && typeof waarde === 'number')) {
      throw new Error(`${pad} in ${bron} moet tekst zijn (kreeg: ${JSON.stringify(waarde)}).`);
    }
  }
}

export async function loadConfig(path = 'sitemind.config.json'): Promise<AppConfig> {
  const abs = resolve(process.cwd(), path);
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(abs, 'utf8'));
  } catch (err) {
    throw new Error(`Kon config niet lezen (${abs}): ${(err as Error).message}`);
  }
  if (!isRecord(raw)) throw new Error(`Config ${abs} moet een JSON-object zijn.`);

  // Stil accepteren van de oude naam laat twee namen naast elkaar leven; stil
  // negeren geeft "geen sources-array" als diagnose van een config die er vol
  // uitziet. Dus één fout die de oude naam bij naam noemt — zoals `readEnv`
  // dat voor de AI_SITE_-variabelen doet.
  if (raw.sources === undefined && raw.sites !== undefined) {
    throw new Error(
      `Config ${abs} gebruikt "sites"; die sleutel heet nu "sources". De app haalt zelf geen ` +
        `inhoud meer op — een bron is nu alleen een declaratie ({ "id", "title" }) waar een script ` +
        `naartoe pusht. Hernoem de sleutel en geef elke bron een "id" en een "title".`,
    );
  }

  const sourcesRaw = raw.sources;
  if (!Array.isArray(sourcesRaw) || sourcesRaw.length === 0) {
    throw new Error(`Config ${abs} heeft geen "sources"-array met minstens één bron.`);
  }

  const BEKENDE_SLEUTELS = ['id', 'title'];
  const gezieneIds = new Map<string, number>();
  const sources: Source[] = sourcesRaw.map((entry, i) => {
    if (!isRecord(entry)) {
      throw new Error(
        `sources[${i}] moet een object zijn met "id" en "title"` +
          `${typeof entry === 'string' ? ' — een kale URL-string kan geen "id" dragen, en de app crawlt niet meer zelf' : ''}.`,
      );
    }
    const obj = entry;

    if (typeof obj.id !== 'string' || !obj.id.trim()) {
      throw new Error(
        `sources[${i}] heeft geen "id". Kies er zelf een (bijvoorbeeld "handboek"); ` +
          `hij is de identiteit van deze bron in de index, in gedeelde links, en in de URL ` +
          `waar je naartoe pusht (POST /api/upload/<id>).`,
      );
    }
    const id = obj.id.trim();
    if (!ID_PATROON.test(id)) {
      throw new Error(
        `sources[${i}].id mag alleen letters, cijfers, "." , "_" en "-" bevatten ` +
          `(kreeg: ${JSON.stringify(obj.id)}). Hij gaat onversleuteld de querystring in.`,
      );
    }
    // Twee bronnen met dezelfde id delen hun pagina's, hun label en hun
    // opruiming — en dat is aan de index niet te zien.
    const eerder = gezieneIds.get(id);
    if (eerder !== undefined) {
      throw new Error(
        `sources[${i}].id "${id}" is al gebruikt door sources[${eerder}]; een id hoort uniek te zijn.`,
      );
    }
    gezieneIds.set(id, i);

    // Verplicht, in tegenstelling tot vroeger. Er is niets meer om op terug te
    // vallen: de app crawlt niet meer en ziet dus nooit een paginatitel die als
    // label kan dienen. Zonder deze eis zou de bron-keuze de kale id tonen.
    if (typeof obj.title !== 'string' || !obj.title.trim()) {
      throw new Error(
        `sources[${i}].title ontbreekt of is leeg. Hij is verplicht: hij staat in de bron-keuze ` +
          `en op elke verwijzing onder een antwoord, en er is niets om op terug te vallen.`,
      );
    }

    // Deze velden staan hier bij naam, want ze zeggen iets over ophalen — en
    // dat doet de app niet. "Onbekende sleutel" zou je naar een typefout laten
    // zoeken die er niet is.
    const verhuisd = ['url', 'path', 'scope', 'maxPages', 'include', 'exclude'].filter(
      (k) => k in obj,
    );
    if (verhuisd.length) {
      throw new Error(
        `sources[${i}] heeft ${verhuisd.map((k) => `"${k}"`).join(', ')}. Die horen niet meer in de ` +
          `app-config: de app haalt zelf niets meer op. Zet ze in de aanroep van het script dat ` +
          `naar deze bron uploadt.`,
      );
    }
    const onbekend = Object.keys(obj).filter((k) => !BEKENDE_SLEUTELS.includes(k));
    if (onbekend.length) {
      throw new Error(
        `sources[${i}] heeft onbekende sleutel(s) ${onbekend.map((k) => `"${k}"`).join(', ')}. ` +
          `Bekend zijn: ${BEKENDE_SLEUTELS.join(', ')}.`,
      );
    }

    return { id, title: obj.title.trim() };
  });

  // De ene `ollama`-sectie is gesplitst in `chat` en `embed`, omdat het twee
  // servers mogen zijn. Stil negeren zou een complete modelconfiguratie laten
  // verdampen; de generieke "onbekende sleutel"-fout zou wel afgaan maar niet
  // vertellen wát er nu moet gebeuren.
  // Zelfde reden als bij `sites`: stil negeren laat je denken dat je iets hebt
  // ingesteld. `crawl.insecureTls` is het gevaarlijkste geval — wie dat hier
  // laat staan denkt iets over certificaatcontrole geregeld te hebben, terwijl
  // niets die waarde nog leest.
  if (raw.crawl !== undefined) {
    throw new Error(
      `De "crawl"-sectie in ${abs} bestaat niet meer: de app haalt zelf geen inhoud op. ` +
        `Ophalen doet een eigen script, buiten dit project; dat stuurt zijn resultaat naar ` +
        `POST /api/upload/<bron>.`,
    );
  }

  if (raw.ollama !== undefined) {
    throw new Error(
      `De "ollama"-sectie in ${abs} bestaat niet meer: hij is gesplitst in "chat" (het model dat ` +
        'antwoordt) en "embed" (het model dat vectoren maakt), zodat ze op verschillende servers ' +
        'mogen draaien. Zet host/chatModel onder "chat" als host/model, en host/embedModel onder ' +
        '"embed". Zie README.md.',
    );
  }

  // Onbekende sleutels op topniveau. `mergeSection` weigert ze binnen een
  // sectie, en het commentaar daar belooft dat ook voor het topniveau — maar
  // `loadConfig` las dit niveau met de hand uit en controleerde niets. Gevolg:
  // `"serach": { "topK": 20 }` laadde zonder één woord met `topK: 8`, en
  // `"dbpath"` met een kleine p zette de index stil terug op het standaardpad
  // in plaats van op het volume. Ná de drie naam-specifieke controles
  // hierboven, zodat die hun eigen, betere melding houden.
  const TOPNIVEAU = ['title', 'subtitle', 'sources', 'chat', 'embed', 'chunk',
    'search', 'server', 'answerLanguage', 'dbPath'];
  const onbekendTop = Object.keys(raw).filter((k) => !TOPNIVEAU.includes(k));
  if (onbekendTop.length) {
    throw new Error(
      `Onbekende sleutel(s) ${onbekendTop.map((k) => `"${k}"`).join(', ')} in ${abs}. ` +
        `Bekend zijn: ${TOPNIVEAU.join(', ')}.`,
    );
  }

  const chat = mergeSection(DEFAULTS.chat, raw.chat, 'chat', abs);
  // `"embed": null` is een bewuste keuze en geen vergissing: geen vectoren, dus
  // alleen trefwoordzoeken. De sectie wéglaten geeft juist de standaard (lokale
  // Ollama), want dat is wat vrijwel iedereen wil.
  const embed = raw.embed === null ? null : mergeSection(DEFAULTS.embed, raw.embed, 'embed', abs);

  for (const [ep, waar] of [
    [chat, 'chat'],
    ...(embed ? [[embed, 'embed'] as const] : []),
  ] as const) {
    // Ollama parst deze waarde met Go's time.ParseDuration: `"-1"` als string
    // geeft HTTP 400 ("missing unit in duration"), en dat kwam er als "Start de
    // server met `ollama serve`" uit terwijl Ollama gewoon draaide. Hier vangen
    // is het verschil tussen een onbegrijpelijke storing en één duidelijke regel.
    if (typeof ep.keepAlive === 'string' && !/^-?\d+(ms|s|m|h)$/.test(ep.keepAlive.trim())) {
      throw new Error(
        `${waar}.keepAlive moet een duur met eenheid zijn ("10m", "30s") of een getal in seconden ` +
          `(-1 zonder aanhalingstekens = onbeperkt). Kreeg: ${JSON.stringify(ep.keepAlive)}.`,
      );
    }
    if (!['auto', 'ollama', 'openai'].includes(String(ep.protocol))) {
      throw new Error(
        `${waar}.protocol moet "auto", "ollama" of "openai" zijn (kreeg: ${JSON.stringify(ep.protocol)}). ` +
          '"auto" zoekt het bij het opstarten zelf uit.',
      );
    }
    // Ook de waarde uit de config normaliseren: `"localhost:11434"` laadde prima
    // en sneuvelde pas bij het eerste verzoek op `Invalid URL`, gepresenteerd als
    // "start `ollama serve`" — de verkeerde vervolgstap.
    ep.host = normalizeHost(String(ep.host));
    try {
      const u = new URL(ep.host);
      if (!u.hostname) throw new Error('geen hostnaam');
    } catch {
      throw new Error(`${waar}.host is geen bruikbare URL: ${JSON.stringify(ep.host)}.`);
    }
  }

  // Env-overrides, zodat één image met verschillende servers kan draaien zonder
  // dat de config mee de container in hoeft.
  const chatHost = readEnv('CHAT_HOST');
  if (chatHost) chat.host = normalizeHost(chatHost);
  // Modelnamen op `!== undefined` en niet op waarheid: een lege waarde betekent
  // in de config "ontdek het zelf", en `SITEMIND_CHAT_MODEL=` hoort exact
  // hetzelfde te doen. Op waarheid toetsen liet zo'n lege override stilzwijgend
  // vallen, waarna het model uit de config alsnog werd opgezocht — op een
  // server die het niet heeft.
  const chatModel = readEnv('CHAT_MODEL');
  if (chatModel !== undefined) chat.model = chatModel.trim();
  const embedHost = readEnv('EMBED_HOST');
  const embedModelEnv = readEnv('EMBED_MODEL');
  // Stil negeren is hier het ergste van drie kwaden — dezelfde redenering als
  // bij `readEnv` en de AI_SITE_-variabelen. Een image met `"embed": null` in
  // de gebakken config, gedeployed mét SITEMIND_EMBED_HOST (precies wat het
  // k8s-voorbeeld zet), deed dan niets: zoeken bleef trefwoord-only en de enige
  // knop die de container bood was een no-op.
  if (!embed && (embedHost || embedModelEnv !== undefined)) {
    throw new Error(
      `SITEMIND_EMBED_HOST of SITEMIND_EMBED_MODEL is gezet, maar ${abs} heeft "embed": null — ` +
        `dan worden er geen vectoren gemaakt en doen die variabelen niets. Haal die regel uit de ` +
        `config, of laat de variabelen weg.`,
    );
  }
  if (embedHost && embed) embed.host = normalizeHost(embedHost);
  if (embedModelEnv !== undefined && embed) embed.model = embedModelEnv.trim();

  const server = mergeSection(DEFAULTS.server, raw.server, 'server', abs);
  // In een container is 127.0.0.1 alleen door de container zélf bereikbaar, en
  // dat leest van buiten als "de app start niet".
  const serverHost = readEnv('HOST');
  // Leeg is een fout en geen stille terugval, net als bij SITEMIND_DB_PATH: een
  // variabele die je zet en die niets doet, is niet te onderscheiden van een
  // variabele die niet werkt.
  if (serverHost !== undefined && !serverHost.trim()) {
    throw new Error('SITEMIND_HOST is gezet maar leeg; geef een adres (bijvoorbeeld 0.0.0.0).');
  }
  if (serverHost) server.host = serverHost.trim();
  const serverPort = readEnv('PORT');
  if (serverPort !== undefined && !serverPort.trim()) {
    throw new Error('SITEMIND_PORT is gezet maar leeg; geef een poortnummer.');
  }
  if (serverPort) {
    const poort = Number(serverPort);
    if (!Number.isInteger(poort) || poort < 1 || poort > 65535) {
      throw new Error(`SITEMIND_PORT moet een poortnummer zijn (kreeg: ${JSON.stringify(serverPort)}).`);
    }
    server.port = poort;
  }
  // Dezelfde env-var als de Ollama-CLI. Hij geldt alleen voor endpoints die
  // ook echt Ollama zijn; op een expliciete `openai`-host zou hij het adres
  // stilzwijgend kapotmaken.
  // De specifieke variabele wint van de algemene: wie `SITEMIND_EMBED_HOST`
  // zet naar een remote embedder én `OLLAMA_HOST` naar zijn lokale Ollama,
  // kreeg zonder de `!embedHost`-wacht stilzwijgend de lokale host voor het
  // embedden. Chat had die wacht al; embed niet, en dat verschil was per
  // ongeluk.
  if (process.env.OLLAMA_HOST) {
    const host = normalizeHost(process.env.OLLAMA_HOST);
    if (chat.protocol !== 'openai' && !chatHost) chat.host = host;
    if (embed && embed.protocol !== 'openai' && !embedHost) embed.host = host;
  }

  // Waar de index staat. In een container hoort dat een volume te zijn en niet
  // een pad onder /app: de Dockerfile zet `SITEMIND_DB_PATH=/data/index.db`,
  // zodat een Kubernetes-deployment één mount op `/data` doet en de config
  // ongemoeid blijft.
  const dbPathEnv = readEnv('DB_PATH');
  if (dbPathEnv !== undefined && !dbPathEnv.trim()) {
    throw new Error('SITEMIND_DB_PATH is gezet maar leeg; geef een bestandspad (bijvoorbeeld /data/index.db).');
  }

  return {
    title: typeof raw.title === 'string' ? raw.title : DEFAULTS.title,
    subtitle: typeof raw.subtitle === 'string' ? raw.subtitle : DEFAULTS.subtitle,
    sources,
    chat,
    embed,
    chunk: mergeSection(DEFAULTS.chunk, raw.chunk, 'chunk', abs),
    search: mergeSection(DEFAULTS.search, raw.search, 'search', abs),
    server,
    answerLanguage:
      typeof raw.answerLanguage === 'string' ? raw.answerLanguage : DEFAULTS.answerLanguage,
    dbPath: dbPathEnv?.trim() ?? (typeof raw.dbPath === 'string' ? raw.dbPath : DEFAULTS.dbPath),
  };
}
