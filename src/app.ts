import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import type { AppConfig } from './config.js';
import { Store } from './store.js';
import { ingestItem, withItemLock } from './ingest.js';
import { SearchWorker } from './search-worker-client.js';
import { WorkQueue, QueueFullError } from './work-queue.js';
import { IncompleteAnswerError } from './model.js';
import { ContextBudgetError } from './answer.js';
import { ExtractionError } from './extract.js';
import { once } from 'node:events';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { leesItems } from './upload.js';
import { search, buildCitations } from './search.js';
import { buildPrompt, emptyAnswer, isAnswerLanguage, parseMode, DEFAULT_MODE } from './answer.js';
import { chatStream, connect, initialStatus, modelInfo, resolveEmbedModel, ModelError, type ProviderStatus } from './provider.js';

const here = dirname(fileURLToPath(import.meta.url));

/**
 * Hoe lang we op een SSE-afnemer wachten die niet leest. Zie `openSse`: zonder
 * deze grens houdt één zo'n afnemer een antwoordslot bezet tot het OS de
 * TCP-verbinding opgeeft, en dat duurt uren.
 */
const SSE_WRITE_TIMEOUT_MS = 30_000;

export async function createApp(cfg: AppConfig, accessToken: string | null = null) {
  // Zónder vectorcachebudget: deze store doet geen `loadVectors`, dat is het
  // werk van de zoekworker. Stond het er wel, dan leek het alsof de app twee
  // keer `vectorCacheMiB` reserveert — en dat is precies de rekenfout die je
  // bij het instellen van een geheugenlimiet niet wilt maken.
  const store = new Store(cfg.dbPath);
  // Bij élke start opnieuw, vóór het eerste verzoek: een titel die je in de config
  // bijstelt hoort meteen te gelden.
  store.setSources(cfg.sources);

  // Bronnen die uit de config verdwenen zijn, gaan hier weg. Dit is de enige plek
  // die een hele bron wist, dus hij zegt wát er weg is — een aantal alleen is niet
  // te onderscheiden van een bron die je zelf net hebt weggehaald.
  for (const { source, pages } of store.pruneSourcesExcept(new Set(cfg.sources.map((s) => s.id)))) {
    console.warn(
      `  ⚠️  Bron "${source}" staat niet meer in sources[]; ${pages} pagina('s) verwijderd.`,
    );
  }

  /**
   * Zonder token bestaan de upload-routes niet. Uit, niet open: elk ander endpoint
   * van deze app leest, dit is het eerste dat schrijft — en het schrijft in de
   * index die alle bezoekers lezen. Wie mag pushen bepaalt wat het model straks
   * mét bronvermelding citeert.
   *
   * Geen lege standaardwaarde: dan is "vergeten te zetten" niet te onderscheiden
   * van "bewust uit".
   */
  const ACCESS_TOKEN = accessToken?.trim() || null;
  let closing = false;
  const searchWorker = new SearchWorker(cfg);
  const questions = new WorkQueue(cfg.server.questionConcurrency, cfg.server.maxQueuedRequests);
  // Verzoeken en items zijn begrensd; withItemLock serialiseert dezelfde identiteit.
  const uploads = new WorkQueue(cfg.server.uploadConcurrency, cfg.server.maxQueuedRequests);

  /** Status van de koppeling met de modelserver(s); wordt bij het opstarten gevuld. */
  let ollama: ProviderStatus = initialStatus(cfg, 'Nog niet verbonden met de modelserver.');

  const app = Fastify({
    // Met `SITEMIND_`-prefix zoals elke andere variabele van deze app: een
    // chart die globaal LOG_LEVEL=debug zet hoorde dit logniveau niet
    // ongevraagd mee te veranderen.
    logger: { level: process.env.SITEMIND_LOG_LEVEL ?? 'warn' },
    // Zie `server.maxUploadBytes` in de config: Fastify's standaard van 1 MB is
    // te weinig voor een lange pagina, en de juiste grens hangt van je inhoud af.
    bodyLimit: cfg.server.maxUploadBytes,
    // Zonder dit blijft `app.close()` wachten op de gehijackte SSE-sockets, en
    // dan reageert Ctrl+C niet zolang er ergens een tabblad openstaat.
    forceCloseConnections: true,
  });
  await app.register(fastifyStatic, { root: join(here, '..', 'public') });

  app.get('/api/config', async () => ({
    title: cfg.title,
    subtitle: cfg.subtitle,
    // Uit de config, dus inclusief een bron waar nog niets in staat. Kwam deze
    // lijst uit `pages`, dan ontbrak precies de bron waar je als eerste naartoe
    // pusht — en dan kon je hem in de UI ook niet kiezen.
    sources: store.stats().sources,
    // De UI mag laten zien dat er zónder vectoren gezocht wordt; anders lijkt een
    // mager antwoord een modelprobleem terwijl het de zoekhelft is die ontbreekt.
    ...modelInfo(cfg),
    defaultMode: DEFAULT_MODE,
  }));

  /**
   * Wat er in de index zit, per bron. Een eigen endpoint en geen uitbreiding van
   * `/api/status`: die wordt elke 15 seconden gepolld en deze telling loopt over
   * de fragmenten. Iemand die de pagina opent betaalt dat; een open tabblad niet.
   */
  /**
   * Op de hoofdthread-store, niet via de zoekworker.
   *
   * Die worker handelt berichten strikt serieel af, en `detailedStats()` is een
   * LEFT JOIN met GROUP BY over alle fragmenten — honderden milliseconden op
   * 800.000 rijen. Zolang die liep stond élke vraag stil, en met genoeg
   * gelijktijdige stats-verzoeken raakten vragen uitgehongerd. De reden om het
   * in de worker te doen (één connectie per database) gold niet: `app.ts` heeft
   * zijn eigen store.
   *
   * Plus een korte cache: de cijfers bewegen alleen bij een upload, en een
   * openstaande statistiekpagina met refresh hoort geen scan per keer te kosten.
   */
  let statsCache: { at: number; value: Awaited<ReturnType<Store['detailedStats']>> } | null = null;
  app.get('/api/stats', async () => {
    if (!statsCache || Date.now() - statsCache.at > 5_000) {
      statsCache = { at: Date.now(), value: store.detailedStats() };
    }
    return {
      index: store.stats(),
      sources: statsCache.value,
      ...modelInfo(cfg),
    };
  });

  app.get('/api/status', async () => ({
    index: store.stats(),
    ollama,
    // Zoeken kan stuk zijn terwijl de index en het model kloppen: de worker
    // draait apart en kan OOM'en. Zonder dit veld bleef de statusbalk groen bij
    // een app die geen enkele vraag meer beantwoordde.
    search: searchWorker.health(),
  }));

  /* ---------------- inhoud ontvangen ---------------- */

  /**
   * Vergelijkt in constante tijd. Zonder dit verraadt de responstijd hoeveel
   * tekens van het token kloppen.
   */
  function tokenKlopt(meegestuurd: string): boolean {
    if (!ACCESS_TOKEN) return false;
    const a = Buffer.from(meegestuurd);
    const b = Buffer.from(ACCESS_TOKEN);
    // `timingSafeEqual` eist gelijke lengte; die vergelijking zelf lekt alleen de
    // lengte, en die is geen geheim.
    return a.length === b.length && timingSafeEqual(a, b);
  }

  function geautoriseerd(req: { headers: Record<string, unknown> }): boolean {
    const raw = req.headers.authorization;
    if (typeof raw !== 'string') return false;
    const match = /^Bearer\s+(.+)$/i.exec(raw.trim());
    return match ? tokenKlopt(match[1]!.trim()) : false;
  }

  if (ACCESS_TOKEN) {
    /**
     * De wachtrij begrenst het wérk, niet de payload.
     *
     * `uploads.run()` geeft pas 429 nádat Fastify de hele body gebufferd en
     * geparsed heeft. Met `uploadConcurrency: 4` plus `maxQueuedRequests: 16`
     * kunnen er dus twintig verzoeken tegelijk in de app zitten, elk tot
     * `maxUploadBytes` — en die grens zet je juist omhoog voor lange pagina's.
     * Ruwe body plus de geparste objectgraaf is dan al snel een gigabyte, naast
     * de vectorcache. Het proces gaat OOM in plaats van netjes 429 te geven.
     *
     * Deze hook telt de aangekondigde bytes vóór het lezen. `content-length`
     * kan ontbreken of liegen; dat is geen bezwaar, want `bodyLimit` blijft de
     * harde grens per verzoek. Dit begrenst alleen hoeveel er tegelijk binnen
     * mag zijn.
     */
    const MAX_INFLIGHT_BYTES = cfg.server.maxUploadBytes * (cfg.server.uploadConcurrency + 1);
    let inflightBytes = 0;
    /**
     * Token en bron één keer, niet per route. De wacht stond vier keer
     * uitgeschreven en de broncontrole drie keer, elk met hun eigen
     * `req as never`-cast.
     */
    app.addHook('preHandler', async (req, reply) => {
      if (!req.url.startsWith('/api/upload')) return;
      if (!geautoriseerd(req as never)) return reply.code(401).send({ error: 'Invalid token.' });
      const { source } = (req.params ?? {}) as { source?: string };
      if (source !== undefined && !cfg.sources.some((s) => s.id === source)) {
        // Mét de bekende id's erbij: "onbekende bron" alleen laat je zoeken naar
        // een typefout zonder te tonen waar je uit kunt kiezen.
        return reply.code(404).send({
          error: `Unknown source "${source}". Add it to sources[] in the config.`,
          sources: cfg.sources.map((s) => s.id),
        });
      }
    });

    app.addHook('onRequest', async (req, reply) => {
      if (req.method !== 'POST' || !req.url.startsWith('/api/upload/')) return;
      const aangekondigd = Number(req.headers['content-length'] ?? 0);
      const bytes = Number.isFinite(aangekondigd) && aangekondigd > 0 ? aangekondigd : 0;
      if (inflightBytes + bytes > MAX_INFLIGHT_BYTES && inflightBytes > 0) {
        reply.header('retry-after', '1');
        return reply.code(429).send({
          message: 'The server is busy. Please try again shortly.',
          code: 'fout.druk',
        });
      }
      inflightBytes += bytes;
      // `onResponse` vuurt ook bij een afgebroken of mislukt verzoek, dus de
      // teller loopt niet weg.
      reply.raw.once('close', () => { inflightBytes -= bytes; });
    });

    /**
     * Valideert het token én levert de bronnenlijst, in één aanroep. Daarom een
     * eigen endpoint en niet `/api/config`: zo merkt de aanbieder een fout token
     * voordat hij alles heeft ingevuld, in plaats van bij het eerste item.
     */
    app.get('/api/upload', async (req, reply) => {
      return { sources: store.stats().sources,
        // `embedConcurrency` erbij: meer gelijktijdige uploads dan embed-slots
        // leveren geen doorvoer op, alleen wachttijd binnen de deadline van de
        // client. Het script neemt dit als plafond zolang je zelf niets opgeeft.
        upload: { fingerprintVersion: 1, maxBytes: cfg.server.maxUploadBytes, maxItems: 1000,
          embedConcurrency: cfg.server.embedConcurrency } };
    });

    app.post('/api/upload/:source/check', async (req, reply) => {
      const { source } = req.params as { source: string };
      if (!Array.isArray(req.body) || req.body.length > 1000) return reply.code(400).send({ error: 'Expected at most 1000 fingerprints.' });
      const checks = req.body as { id: string; url: string; hash: string; lastUpdated: number | null }[];
      if (checks.some((c) => !c || typeof c.id !== 'string' || !c.id.trim() || typeof c.url !== 'string' ||
        typeof c.hash !== 'string' || !/^[a-f0-9]{64}$/.test(c.hash) ||
        (c.lastUpdated !== null && (typeof c.lastUpdated !== 'number' || !Number.isFinite(c.lastUpdated))))) {
        return reply.code(400).send({ error: 'Invalid fingerprint.' });
      }
      const model = await resolveEmbedModel(cfg);
      return { results: checks.map((c) => {
        const known = store.pageState({ source, externalId: c.id });
        return { id: c.id, needed: !known || known.hash === null || known.inputHash !== c.hash || known.embedModel !== model ||
          known.url !== c.url || known.sourceUpdated !== c.lastUpdated };
      }) };
    });

    app.post('/api/upload/:source', async (req, reply) => {

      const { source } = req.params as { source: string };
      const force = (req.query as { force?: string }).force === '1';
      if (Array.isArray(req.body) && req.body.length > 1000) return reply.code(413).send({ error: 'At most 1000 items per request.' });
      const { items, fouten } = leesItems(req.body);
      // `new` en `updated` staan los van elkaar omdat het antwoord op "wat is er
      // met mijn upload gebeurd?" anders halveert: bij een herhaalde run wil je
      // zien wát er veranderde, niet alleen dát er iets veranderde.
      const results: {
        url?: string;
        id?: string;
        status: 'new' | 'updated' | 'skipped' | 'failed';
        chunks?: number;
        reason?: string;
        /** Alleen gezet als `format` ontbrak en dus geraden is; zie `detecteerFormat`. */
        detectedFormat?: string;
      }[] = fouten.map((f) => ({ url: f.url, id: f.id, status: 'failed', reason: f.reason }));

      const abort = clientAbort(req, reply);
      const started = performance.now();
      let processingStarted = started;
      const generatie = koppelingGeneratie;
      try {
        await uploads.run(async () => {
          processingStarted = performance.now();
          let next = 0;
          await Promise.all(Array.from({ length: Math.min(items.length, cfg.server.uploadItemConcurrency) }, async () => {
            while (next < items.length) {
              const item = items[next++]!;
              abort.signal.throwIfAborted();
              try {
                const outcome = await ingestItem(item, source, cfg, store, force, abort.signal);
                results.push({ url: item.url, id: item.id, ...outcome,
                  ...(item.detectedFormat ? { detectedFormat: item.format } : {}) });
              } catch (err) {
                if (abort.signal.aborted) throw err;
                noteOllamaFailure(err, generatie);
                results.push({ url: item.url, id: item.id, status: 'failed', reason: describe(err).message });
              }
            }
          }));
        }, abort.signal);
      } catch (err) {
        if (abort.signal.aborted) { reply.hijack(); return; }
        if (err instanceof QueueFullError) reply.header('retry-after', '1');
        return reply.code(err instanceof QueueFullError ? 429 : 500).send(describe(err));
      }

      const tel = (status: string) => results.filter((r) => r.status === status).length;
      return {
        new: tel('new'),
        updated: tel('updated'),
        skipped: tel('skipped'),
        failed: tel('failed'),
        results,
        timings: { queueMs: Math.round(processingStarted - started), totalMs: Math.round(performance.now() - started) },
      };
    });
    app.delete('/api/upload/:source/:id', async (req, reply) => {
      const { source, id } = req.params as { source: string; id: string };
      const abort = clientAbort(req, reply);
      try {
        return await uploads.run(() => withItemLock(store, source, id, async () => ({ id, source,
          status: store.removePage({ source, externalId: id }) ? 'deleted' : 'not_found' }), abort.signal), abort.signal);
      } catch (err) {
        if (abort.signal.aborted) { reply.hijack(); return; }
        return reply.code(err instanceof QueueFullError ? 429 : 500).send(describe(err));
      }
    });

  }

  /** Handmatig opnieuw koppelen, bijvoorbeeld nadat `ollama serve` alsnog is gestart. */
  app.post('/api/ollama/reconnect', async () => {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    return connectOllama();
  });

  app.get('/api/search', async (req, reply) => {
    let q: string;
    try {
      q = question(req);
    } catch (err) {
      return reply.code(400).send(describe(err));
    }
    if (!q) return reply.code(400).send({ message: 'Parameter "q" is missing.', code: 'fout.geenvraag' });
    // Vóór de try, zodat de catch hem ziet: een fout uit dit verzoek telt alleen
    // als de koppeling sindsdien niet opnieuw is opgebouwd.
    const generatie = koppelingGeneratie;
    try {
      const abort = clientAbort(req, reply);
      const hits = await questions.run(() => search(q, cfg, searchWorker, sourceFilter(req), abort.signal), abort.signal);
      return {
        query: q,
        hits: buildCitations(hits),
        debug: hits.map((h) => ({ id: h.id, score: h.score, from: h.from })),
      };
    } catch (err) {
      if (req.raw.aborted || reply.raw.destroyed) { reply.hijack(); return; }
      noteOllamaFailure(err, generatie);
      return reply.code(err instanceof QueueFullError ? 429 : 502).send(describe(err));
    }
  });

  /**
   * "De index is leeg" is een doodlopend spoor: het zegt niet wát er moet
   * gebeuren. Sinds de app zelf niets meer ophaalt, is dat antwoord kort — er is
   * nog niets gepusht — maar het moet er wél staan, en het moet het commando
   * noemen.
   */
  function explainEmptyIndex(): string {
    const leeg = cfg.sources.filter((s) => store.countPages(s.id) === 0).map((s) => s.id);
    const bron = leeg[0] ?? cfg.sources[0]?.id ?? '<bron>';
    return (
      `Er staat nog niets in de index. De app haalt zelf geen inhoud op; die wordt aangeboden ` +
      `via POST /api/upload/<bron>. ` +
      (leeg.length
        ? `Nog leeg: ${leeg.join(', ')}. `
        : '') +
      `Bijvoorbeeld: node scripts/upload.js --source ${bron} ./export` +
      (ACCESS_TOKEN ? '' : ' — en zet eerst SITEMIND_ACCESS_TOKEN, anders bestaan die routes niet.')
    );
  }

  /**
   * De bronkeuze uit de querystring: `?sources=a,b`. Ontbreekt hij, dan is het
   * alles — en dat is met opzet niet hetzelfde als een lege lijst. Een id die niet
   * (meer) bestaat laten we vallen in plaats van er nul resultaten op te geven:
   * bronnen komen en gaan, gedeelde links blijven.
   */
  function sourceFilter(req: { query: unknown }): Set<string> | null {
    const raw = (req.query as { sources?: unknown }).sources;
    const value = Array.isArray(raw) ? raw[0] : raw;
    if (typeof value !== 'string' || !value.trim()) return null;
    const bekend = new Set(cfg.sources.map((s) => s.id));
    const gekozen = new Set(
      value
        .split(',')
        .map((k) => k.trim())
        .filter((k) => bekend.has(k)),
    );
    // Alles gekozen is hetzelfde als niets kiezen; dan hoeft er ook niet
    // gefilterd te worden en profiteert een nieuwe bron meteen mee.
    if (gekozen.size === 0 || gekozen.size === bekend.size) return null;
    return gekozen;
  }

  /**
   * De taal waarin het antwoord geschreven moet worden, uit `?lang=`. Een
   * onbekende code negeren we in plaats van hem door te geven: dat zou vreemde
   * tekst in de systeemprompt zetten, en die tekst komt van buiten.
   */
  function answerLanguage(req: { query: unknown }): string | undefined {
    const raw = (req.query as { lang?: unknown }).lang;
    const value = Array.isArray(raw) ? raw[0] : raw;
    return isAnswerLanguage(value) ? value : undefined;
  }

  /** Een vraag van megabytes hoort niet ongefilterd de embedding en de prompt in. */
  const MAX_QUESTION_CHARS = 1000;

  /**
   * Een melding die voor de bezoeker bedoeld is.
   *
   * De tekst is **Engels**, want de API is Engels — zie de taalgrens in
   * `CLAUDE.md`. Maar de bezoeker leest de site in zijn eigen taal, en een Engelse
   * foutregel onder een Spaanse interface is precies het soort halve vertaling
   * waar de rest van dit project tegen beschermt. Daarom draagt elke melding een
   * `code`: de UI zoekt die op in `i18n.js` en valt terug op de Engelse tekst als
   * hij hem niet kent. Zo blijft de API zelfstandig leesbaar én de site meertalig.
   *
   * `waarden` vult de plaatshouders van de vertaalde variant; zonder dat zou een
   * vertaling het aantal tekens niet kunnen noemen.
   */
  class AppMelding extends Error {
    constructor(
      readonly code: string,
      message: string,
      readonly waarden: Record<string, string | number> = {},
    ) {
      super(message);
    }
  }

  /**
   * Te lang afkappen deed de app stilzwijgend: een vraag van 1500 tekens werd
   * beantwoord als de eerste 1000, en de bezoeker zag alleen een antwoord op een
   * halve vraag. Nu is te lang een fout, en die zegt hoeveel er past.
   */
  class VraagTeLang extends AppMelding {
    constructor(lengte: number) {
      super(
        'fout.telang',
        `Your question is ${lengte} characters; ${MAX_QUESTION_CHARS} is the maximum.`,
        { n: lengte, max: MAX_QUESTION_CHARS },
      );
    }
  }

  function question(req: { query: unknown }): string {
    // Fastify maakt van een dubbele ?q= een array; en tellen op codepunten,
    // anders telt een emoji voor twee.
    const raw = (req.query as { q?: unknown }).q;
    const value = Array.isArray(raw) ? raw[0] : raw;
    if (typeof value !== 'string') return '';
    const tekens = [...value.trim()];
    if (tekens.length > MAX_QUESTION_CHARS) throw new VraagTeLang(tekens.length);
    return tekens.join('');
  }

  /** Het hoofdendpoint: bronnen eerst, daarna het antwoord token voor token. */
  app.get('/api/ask', (req, reply) => {
    const mode = parseMode((req.query ?? {}) as Record<string, unknown>);
    const stream = openSse(reply);
    const abort = clientAbort(req, reply);
    // Vastleggen wélke koppeling dit antwoord gebruikt: een fout die pas na
    // twee minuten terugkomt, mag een intussen herstelde verbinding niet
    // opnieuw op offline zetten.
    const generatie = koppelingGeneratie;

    // Een stille SSE-stroom is voor een tussenliggende proxy niet te
    // onderscheiden van een dode verbinding, en voor de bezoeker niet van een
    // vastloper. `/api/progress` had al een hartslag; deze route niet.
    const hartslag = setInterval(() => stream.comment('keepalive'), 15_000);

    void (async () => {
      try {
        await questions.run(async () => {
          await stream.send('mode', { mode });
          const q = question(req);
          if (!q) throw new AppMelding('fout.geenvraag', 'Ask a question first.');
          if (!ollama.ok) {
            // Zonder code, dus onvertaald: deze melding noemt een host en soms een
            // commando ("start `ollama serve`"). Dat is de vervolgstap voor wie de
            // app draait; vertalen zou hem onherkenbaar maken.
            throw new AppMelding('', ollama.hint ? `${ollama.message} — ${ollama.hint}` : ollama.message);
          }
          if (store.stats().chunks === 0) {
            // De uitgebreide versie is voor wie de app draait en noemt het commando;
            // die hoort in de log en niet in de browser van een bezoeker.
            app.log.warn(explainEmptyIndex());
            throw new AppMelding('fout.leeg', 'There is nothing in the index yet.');
          }
          const lang = answerLanguage(req);
          const hits = await search(q, cfg, searchWorker, sourceFilter(req), abort.signal);
          if (!hits.length) {
            await stream.send('sources', []);
            await stream.send('token', { text: emptyAnswer(mode, lang) });
            await stream.send('done', { ok: true });
            return;
          }

          // Alleen de fragmenten die het model daadwerkelijk krijgt, worden als
          // bron getoond — anders staat er een bron in de lijst waarvan het model
          // zegt dat hij er niet is.
          const { messages, used } = await buildPrompt(q, hits, cfg, mode, lang);
          await stream.send('sources', buildCitations(used, { compact: true }));
          for await (const token of chatStream(cfg, messages, abort.signal)) {
            await stream.send('token', { text: token });
          }
          await stream.send('done', { ok: true });
        }, abort.signal);
      } catch (err) {
        if (!abort.signal.aborted) {
          noteOllamaFailure(err, generatie);
          await stream.send('error', describe(err)).catch(() => {});
        }
      } finally {
        clearInterval(hartslag);
        stream.end();
      }
    })();
  });

  /**
   * Wat de bezoeker te zien krijgt: een Engelse tekst plus een `code` waarmee de
   * UI hem kan vertalen.
   *
   * Onze eigen meldingen zijn geschreven om gelezen te worden en noemen de
   * vervolgstap; die mogen door. Alles wat er verder uit komt is een interne fout
   * — een SQLite-melding, een TypeError uit een bug — en die hoort in de
   * serverlog, niet in de browser: `server.host` is instelbaar en staat niet
   * noodzakelijk op localhost.
   *
   * Een `ModelError` heeft geen code: die meldingen noemen hosts en commando's
   * ("start `ollama serve`") en zijn voor wie de app draait, niet voor wie hem
   * bezoekt. Vertalen zou de vervolgstap onherkenbaar maken.
   */
  function describe(err: unknown): { message: string; code?: string; waarden?: Record<string, string | number> } {
    if (err instanceof ExtractionError) return { message: err.message };
    if (err instanceof QueueFullError || err instanceof IncompleteAnswerError || err instanceof ContextBudgetError) {
      return { message: err.message, code: err.code };
    }
    if (err instanceof ModelError) {
      return { message: err.hint ? `${err.message} — ${err.hint}` : err.message };
    }
    if (err instanceof AppMelding) {
      return { message: err.message, code: err.code, waarden: err.waarden };
    }
    app.log.error({ err }, 'onverwachte fout naar de client');
    return {
      message: 'Something went wrong internally. The details are in the app\'s server log.',
      code: 'fout.intern',
    };
  }

  /**
   * Ollama kan ná een geslaagde koppeling alsnog omvallen. Zonder dit blijft de
   * status "verbonden" terwijl elke vraag faalt, en wordt er nooit opnieuw
   * geprobeerd.
   */
  /**
   * Hoogt op bij elke geslaagde koppeling. Een fout uit een verzoek dat vóór
   * die koppeling begon bewijst niets over de huidige verbinding: een vraag die
   * na 120 s op zijn deadline liep terwijl de reconnect op t=15 s al geslaagd
   * was, zette de app alsnog voor iedereen op offline — op grond van een fout
   * die 105 seconden oud was.
   */
  let koppelingGeneratie = 0;

  function noteOllamaFailure(err: unknown, generatie = koppelingGeneratie): void {
    if (generatie !== koppelingGeneratie) return;
    if (!ollama.ok || !(err instanceof ModelError) || (err.status !== null && err.status < 500)) return;
    ollama = { ...ollama, ok: false, version: null, message: err.message, hint: err.hint ?? null };
    scheduleReconnect();
  }

  /** De response-socket sluit ook als het requestbody al volledig ontvangen was. */
  function clientAbort(req: FastifyRequest, reply: FastifyReply): AbortController {
    const abort = new AbortController();
    req.raw.once('aborted', () => abort.abort());
    reply.raw.once('close', () => { if (!reply.raw.writableFinished) abort.abort(); });
    return abort;
  }

  function openSse(reply: FastifyReply) {
    reply.hijack();
    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive', 'x-accel-buffering': 'no',
    });
    const closed = new AbortController();
    reply.raw.once('close', () => closed.abort());
    return {
      async send(event: string, data: unknown) {
        closed.signal.throwIfAborted();
        if (!reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)) {
          // Wachten op `drain` met alléén het close-signaal betekende: wachten
          // tot het OS de TCP-verbinding opgeeft. Een afnemer die niet leest
          // (een slapende mobiele tab, een proxy die hangt, TCP zero-window)
          // hield daarmee één van de twee antwoordslots uren bezet, en de
          // hartslag merkte het niet eens omdat die de write overslaat zodra
          // `writableNeedDrain` staat. Een client die niet leest is niet te
          // onderscheiden van een dode verbinding, dus behandel hem zo.
          try {
            await once(reply.raw, 'drain', {
              signal: AbortSignal.any([closed.signal, AbortSignal.timeout(SSE_WRITE_TIMEOUT_MS)]),
            });
          } catch (err) {
            // `destroy()` is nodig: pas daarna vuurt `close`, en pas dán stopt
            // `clientAbort` het werk dat nog achter deze stream hangt.
            reply.raw.destroy();
            throw err;
          }
        }
      },
      comment(text: string) {
        if (!closed.signal.aborted && !reply.raw.writableNeedDrain) reply.raw.write(`: ${text}\n\n`);
      },
      end() { if (!reply.raw.destroyed) reply.raw.end(); },
    };
  }

  /**
   * Zonder FTS5 mist de zoekfunctie zijn trefwoordhelft. Dat is te overleven,
   * maar de gebruiker hoort te weten waaróm exacte termen minder goed werken.
   */
  function warnIfNoFts(hasFts: boolean): void {
    if (hasFts) return;
    console.warn(
      `  ⚠️  Deze Node (${process.version}) heeft geen FTS5 in zijn ingebouwde SQLite.\n` +
        '      Zoeken draait daarom vector-only: parafrases werken, exacte termen\n' +
        '      (foutcodes, API-namen) wegen minder zwaar mee.\n' +
        '      Een nieuwere Node lost dit op; controleer met:\n' +
        `      node -e "new (require('node:sqlite').DatabaseSync)(':memory:').exec('CREATE VIRTUAL TABLE t USING fts5(x)')"\n`,
    );
  }

  /* ---------------- koppeling met de Ollama-server ---------------- */

  const RECONNECT_INTERVAL_MS = 15_000;
  let reconnectTimer: NodeJS.Timeout | null = null;
  let connecting: Promise<ProviderStatus> | null = null;

  /**
   * Legt de verbinding en start daarna pas het indexeren: zonder embeddings valt
   * er niets te indexeren, en zonder chatmodel niets te beantwoorden.
   *
   * `quiet` bewaart de regels tot het einde en drukt ze alleen af als de poging
   * slaagt: een achtergrondretry hoeft elke 15 seconden niet dezelfde
   * foutmelding te herhalen, maar het hérstel is wel nieuws.
   */
  function connectOllama(opts: { quiet?: boolean } = {}): Promise<ProviderStatus> {
    // Een handmatige /api/ollama/reconnect kan samenvallen met de achtergrond-
    // poging; twee gelijktijdige warmups en door elkaar lopende logregels zijn
    // niemand van dienst.
    if (connecting) return connecting;
    connecting = runConnect(opts).finally(() => {
      connecting = null;
    });
    return connecting;
  }

  /** Ouderdom van de index in mensentaal; minuten zijn hier nauwkeurig genoeg. */
  function ageLabel(ms: number): string {
    const minutes = Math.round(ms / 60_000);
    if (minutes < 60) return `${minutes} min`;
    const hours = Math.round(minutes / 60);
    return hours < 48 ? `${hours} uur` : `${Math.round(hours / 24)} dagen`;
  }

  async function runConnect({ quiet = false }: { quiet?: boolean }): Promise<ProviderStatus> {
    const buffer: string[] = [];
    const log = (line: string) => (quiet ? buffer.push(line) : console.log(line));
    const flush = () => buffer.splice(0).forEach((line) => console.log(line));

    try {
      ollama = await connect(cfg, (line) => log(`  ${line}`));
    } catch (err) {
      // `connect()` gooit bewust alles door wat géén ModelError is — een bug in
      // onze eigen code mag niet als "start ollama serve" gepresenteerd worden.
      // Maar dat mag hem ook niet hier laten ontsnappen: deze functie wordt
      // vanuit `scheduleReconnect()` met `void` aangeroepen, en een verwerping
      // daar is een unhandledRejection die het hele proces beëindigt. Bereikbaar
      // met de standaardinstellingen: de warmup-embed loopt door dezelfde
      // WorkQueue als de uploads, dus tijdens een bulk-upload geeft hij
      // `QueueFullError` — geen ModelError.
      const melding = describe(err).message;
      log(`\n  ⚠️  Verbinden met de modelserver liep stuk: ${melding}`);
      log(`      De site blijft bereikbaar; opnieuw proberen elke ${RECONNECT_INTERVAL_MS / 1000}s.\n`);
      flush();
      ollama = { ...ollama, ok: false, version: null, message: melding, hint: null };
      if (!closing) scheduleReconnect();
      return ollama;
    }
    if (closing) return ollama;

    if (!ollama.ok) {
      log(`\n  ⚠️  ${ollama.message}${ollama.hint ? `\n      ${ollama.hint}` : ''}`);
      log(`      De site blijft bereikbaar; opnieuw proberen elke ${RECONNECT_INTERVAL_MS / 1000}s.\n`);
      buffer.length = 0;
      scheduleReconnect();
      return ollama;
    }
    // Vanaf hier is de koppeling gezond. Alles wat vóór dit punt begon en later
    // alsnog faalt, gaat niet meer over déze verbinding.
    koppelingGeneratie++;

    // Vectoren uit en FTS5 ontbreekt: dan is er geen enkele manier meer om een
    // fragment te vinden en beantwoordt de app elke vraag met "niets gevonden".
    // Elk van de twee alleen is te overleven; samen is het een dood product, en
    // dat mag niet als een gewone lege index in beeld komen.
    if (!cfg.embed && !store.hasFts) {
      log(
        '\n  ⚠️  Zoeken is volledig uitgeschakeld: er is geen embed-endpoint ("embed": null)\n' +
          `      én deze Node (${process.version}) heeft geen FTS5. Elke vraag levert nul bronnen op.\n` +
          '      Zet een "embed"-sectie terug, of draai op een Node mét FTS5.\n',
      );
    } else if (!cfg.embed) {
      log(
        '  Zoeken gaat alleen op trefwoord: er is geen embed-endpoint, dus geen vectoren.\n' +
          '      Een pagina waarvan de woorden niet in de vraag voorkomen, wordt niet gevonden.',
      );
    }

    const stats = store.stats();
    // Er begint hier niets meer op de achtergrond: de app haalt niets op. Zeg dat
    // hardop, want een terminal die na het opstarten stil blijft is niet te
    // onderscheiden van logging die stuk is.
    const age = stats.lastIndexedAt === null ? '' : `, ${ageLabel(Date.now() - stats.lastIndexedAt)} oud`;
    log(
      `  Index: ${stats.pages} pagina's, ${stats.chunks} fragmenten${age}, ` +
        `${stats.sources.length} bron(nen).\n` +
        `      De app haalt zelf niets op; inhoud komt binnen via POST /api/upload/<bron>.`,
    );
    if (!ACCESS_TOKEN) {
      log(
        `      SITEMIND_ACCESS_TOKEN staat niet, dus die routes bestaan niet — de index kan nu\n` +
          `      alleen gelezen worden.`,
      );
    }
    for (const s of stats.sources) {
      if (s.pages === 0) log(`      Bron "${s.id}" is nog leeg.`);
    }
    flush();
    return ollama;
  }

  function scheduleReconnect(): void {
    if (closing || reconnectTimer) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      // Tweede lijn naast de try in `runConnect`: een verwerping hier is een
      // unhandledRejection, en Node beëindigt daarop het proces.
      void connectOllama({ quiet: true }).catch((err) => {
        console.error(`  ⚠️  Achtergrondreconnect faalde: ${describe(err).message}`);
      });
    }, RECONNECT_INTERVAL_MS);
    reconnectTimer.unref();
  }

  app.addHook('onClose', async () => {
    closing = true;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    await searchWorker.close();
    store.close();
  });
  warnIfNoFts(store.hasFts);
  return { app, connectModels: connectOllama, store };
}
