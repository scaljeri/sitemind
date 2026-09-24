/**
 * De enige plek die weet wélke modelserver wat doet. De rest van de app roept
 * `embed()` en `chatStream()` aan en merkt niet of daar Ollama of een
 * OpenAI-compatibele server (vLLM) achter zit.
 *
 * Twee endpoints, want het zijn twee soorten werk: `chat` schrijft antwoorden en
 * mag ergens op een GPU-machine staan, `embed` maakt de vectoren en staat
 * meestal lokaal. Ze mogen op verschillende hosts met verschillende protocollen
 * draaien.
 */
import type { AppConfig, ChatEndpoint, EmbedEndpoint } from './config.js';
import type { ChatMessage, Protocol, StreamSlot } from './model.js';
import { ModelError, nietBereikbaarHint, waarschuwOverContext } from './model.js';
import * as ollama from './ollama.js';
import * as openai from './openai.js';
import { WorkQueue } from './work-queue.js';
import { IncompleteAnswerError } from './model.js';

export type { ChatMessage } from './model.js';
export { ModelError } from './model.js';

/**
 * Ontdekt protocollen en modelnamen blijven een proces lang geldig — een
 * draaiende server wisselt niet van API en vLLM niet van model. Opnieuw
 * ontdekken bij elke vraag zou twee extra verzoeken per antwoord kosten.
 */
const protocolCache = new Map<string, Protocol>();

/**
 * Ollama serveert *ook* een OpenAI-compatibele laag op `/v1`. Daarom eerst op
 * `/api/version` toetsen: raden we daar verkeerd, dan verliezen we `keep_alive`
 * en de capabilities waarmee `think: false` wordt bepaald — zonder dat er ooit
 * iets stukgaat, dus zonder dat iemand het merkt.
 */
export async function detectProtocol(host: string): Promise<Protocol> {
  const gecached = protocolCache.get(host);
  if (gecached) return gecached;

  const redenen: string[] = [];
  try {
    await ollama.version(host);
    protocolCache.set(host, 'ollama');
    return 'ollama';
  } catch (err) {
    redenen.push(`/api/version: ${(err as Error).message}`);
  }
  try {
    await openai.listModels(host);
    protocolCache.set(host, 'openai');
    return 'openai';
  } catch (err) {
    redenen.push(`/v1/models: ${(err as Error).message}`);
  }
  // Allebei de pogingen noemen: "kan niet verbinden" zonder te zeggen wat er
  // geprobeerd is, laat je raden of het adres, de poort of het protocol fout is.
  throw new ModelError(
    `Op ${host} luistert geen herkenbare modelserver. Geprobeerd — ${redenen.join(' | ')}`,
    nietBereikbaarHint(null),
  );
}

/** De modellen die deze server aanbiedt, in de vorm die het protocol geeft. */
async function beschikbareModellen(host: string, protocol: Protocol): Promise<string[]> {
  return protocol === 'ollama'
    ? (await ollama.listModels(host)).map((m) => m.name)
    : openai.listModels(host);
}

/**
 * Lege modelnaam = zelf uitzoeken. Bij vLLM is dat eenduidig (één server, één
 * model); bij Ollama staan er meestal meerdere en is "de eerste" een gok. Die
 * gok maken we wél — zo vroeg de gebruiker het — maar nooit stilzwijgend: de
 * gekozen naam én de lijst waaruit gekozen is gaan de terminal in. Een
 * verkeerd geraden embed-model levert namelijk bruikbaar ogende vectoren op
 * die nergens op slaan, en dat kost een volledige herindexering.
 */
async function kiesModel(
  host: string,
  protocol: Protocol,
  doel: 'chat' | 'embed',
  log: (line: string) => void,
): Promise<string> {
  const modellen = await beschikbareModellen(host, protocol);
  if (!modellen.length) {
    throw new ModelError(
      `${host} serveert geen enkel model, dus er valt niets te kiezen voor "${doel}".`,
      protocol === 'ollama'
        ? 'Haal er een op met `ollama pull <model>`.'
        : 'Start de server met een --model, of controleer of dit de goede host is.',
    );
  }
  const gekozen = modellen[0]!;
  if (modellen.length > 1) {
    log(`${doel}: "${gekozen}" gekozen uit ${modellen.length} modellen (${modellen.join(', ')}).`);
    log(`   Bedoel je een ander model, zet het dan expliciet in "${doel}.model".`);
  } else {
    log(`${doel}: "${gekozen}" ontdekt op ${host}.`);
  }
  return gekozen;
}

/** Bestaat het gevraagde model op deze server? Scheelt een 404 bij de eerste vraag. */
async function controleerModel(
  host: string,
  protocol: Protocol,
  model: string,
  doel: 'chat' | 'embed',
): Promise<void> {
  const beschikbaar = await beschikbareModellen(host, protocol);
  if (protocol === 'openai') {
    // vLLM serveert onder de naam waarmee hij gestart is (`--served-model-name`),
    // en dat is vaak een heel pad. Exacte match dus, maar met de lijst erbij.
    if (!beschikbaar.includes(model)) {
      throw new ModelError(
        `${host} serveert "${model}" niet (${doel}). Beschikbaar: ${beschikbaar.join(', ') || 'niets'}.`,
        `Laat "${doel}.model" leeg om het te laten ontdekken.`,
      );
    }
    return;
  }
  // Zonder tag mag elke variant; mét tag moet die tag er ook echt zijn — anders
  // keurt `qwen2.5:32b` de gevraagde `qwen2.5:7b` goed en komt de fout pas als
  // 404 bij de eerste vraag boven water.
  const [wantName, wantTag] = model.split(':');
  const gevonden = beschikbaar.some((naam) => {
    const [haveName, haveTag = 'latest'] = naam.split(':');
    if (haveName !== wantName) return false;
    return wantTag === undefined || wantTag === haveTag;
  });
  if (!gevonden) {
    throw new ModelError(
      `Ontbrekend Ollama-model voor ${doel}: ${model}`,
      `Haal het op met: ollama pull ${model}`,
    );
  }
}

/**
 * Wacht tot de server antwoordt. Handig als de app en de modelserver tegelijk
 * starten (npm-script, launchd, docker-compose): de eerste seconden faalt de
 * verbinding dan nog.
 */
/** Wat de config zegt, genormaliseerd naar iets wat `nietBereikbaarHint` kent. */
function protocolKeuze(protocol: string): Protocol | 'auto' {
  return protocol === 'ollama' || protocol === 'openai' ? protocol : 'auto';
}

/** Dezelfde wachtregels voor chat en embed; alleen het woord verschilt. */
function wachtLogger(log: (line: string) => void, wat: string, host: string) {
  return (attempt: number, waited: number) => {
    if (attempt === 1) log(`Wachten op de ${wat} op ${host}…`);
    else if (waited % 5000 < 1100) log(`  …nog steeds wachten (${Math.round(waited / 1000)}s)`);
  };
}

/** De hint bij "niets luisterde", met het protocol uit de config erbij. */
function onbereikbaarHint(cfg: AppConfig, doel: 'chat' | 'embed'): string | undefined {
  const keuze = protocolKeuze(doel === 'chat' ? cfg.chat.protocol : (cfg.embed?.protocol ?? 'auto'));
  return nietBereikbaarHint(keuze === 'auto' ? null : keuze);
}

async function wachtOpServer(
  host: string,
  timeoutMs: number,
  /**
   * Wat er in de config staat. Bij `auto` weten we het echt niet en blijft de
   * hint algemeen; staat er `openai`, dan is "start `ollama serve`" onzin en
   * stuurt hij de beheerder naar een programma dat hij niet draait en een
   * document dat niet over zijn opstelling gaat. Die hint gaat bovendien
   * onvertaald door naar élke bezoeker.
   */
  gekozen: Protocol | 'auto',
  onRetry?: (attempt: number, waitedMs: number) => void,
): Promise<Protocol> {
  const deadline = Date.now() + timeoutMs;
  const started = Date.now();
  let attempt = 0;
  let last: ModelError | null = null;

  while (Date.now() <= deadline) {
    attempt += 1;
    try {
      return await detectProtocol(host);
    } catch (err) {
      last = err as ModelError;
      if (Date.now() >= deadline) break;
      onRetry?.(attempt, Date.now() - started);
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  throw last ?? new ModelError(`${host} reageerde niet binnen ${timeoutMs} ms.`,
    nietBereikbaarHint(gekozen === 'auto' ? null : gekozen));
}

/**
 * Zoekt het protocol en (zo nodig) de modelnaam op, en schrijft ze terug in de
 * config. Daarna is `cfg.chat.model` overal synchroon te lezen — de indexer
 * hangt die naam onder `pages.embed_model`, en dat moet één vaste waarde zijn.
 */
const beslecht = new WeakSet<object>();
const beslechting = new WeakMap<object, Promise<Protocol>>();

async function beslechten(
  endpoint: ChatEndpoint | EmbedEndpoint,
  doel: 'chat' | 'embed',
  log: (line: string) => void,
): Promise<Protocol> {
  if (beslecht.has(endpoint)) return endpoint.protocol as Protocol;

  if (endpoint.protocol === 'auto') {
    endpoint.protocol = await detectProtocol(endpoint.host);
    log(`${doel}: ${endpoint.protocol === 'ollama' ? 'Ollama' : 'OpenAI-compatibel'} op ${endpoint.host}.`);
  }
  const protocol = endpoint.protocol as Protocol;
  if (!endpoint.model.trim()) {
    endpoint.model = await kiesModel(endpoint.host, protocol, doel, log);
  } else {
    await controleerModel(endpoint.host, protocol, endpoint.model, doel);
  }
  // De capability meteen vaststellen, uit dezelfde bron. `chatStream` deed dat
  // met een eigen `/api/tags`-verzoek dat óók zijn mislukking onthield; die
  // informatie ligt hier al klaar en is gegarandeerd vóór de eerste vraag
  // opgehaald. Lukt `beslechten()` niet, dan komt `chatStream` er sowieso niet
  // doorheen — de stille terugval op `false` bestaat daarmee niet meer.
  if (doel === 'chat' && protocol === 'ollama') {
    try {
      const modellen = await ollama.listModels(endpoint.host);
      const gevonden = modellen.find(
        (m) => m.name === endpoint.model || m.name.split(':')[0] === endpoint.model.split(':')[0],
      );
      denktPerEndpoint.set(endpoint as ChatEndpoint, gevonden?.capabilities.includes('thinking') ?? false);
    } catch {
      // Liever niets meesturen dan een HTTP 400 riskeren.
      denktPerEndpoint.set(endpoint as ChatEndpoint, false);
    }
  }
  // Eén keer per endpoint. Zonder dit kost elke vraag en elke embed-batch twee
  // extra verzoeken aan de modelserver om iets vast te stellen wat niet
  // verandert zolang het proces draait.
  beslecht.add(endpoint);
  return protocol;
}

/**
 * `connect()` doet dit bij het opstarten mét nette terminalregels. Maar de
 * indexer en het zoeken mogen ook zónder werken — de tests draaien de indexer
 * rechtstreeks — dus valt het hier terug op ontdekken ter plekke. Stil gebeurt
 * dat niet: een geraden model is precies het soort keuze dat je wilt zien.
 */
async function zorgVoorEndpoint(
  endpoint: ChatEndpoint | EmbedEndpoint,
  doel: 'chat' | 'embed',
): Promise<Protocol> {
  const pending = beslechting.get(endpoint);
  if (pending) return pending;
  const work = beslechten(endpoint, doel, (line) => {
    // Geen `beslecht.has()`-wacht: die wordt pas ná álle logregels gezet, dus
    // hij onderdrukte nooit iets. De memoïsatie hierboven zorgt er al voor dat
    // dit per endpoint één keer draait.
    console.warn(`  ℹ️  ${line}`);
  }).finally(() => beslechting.delete(endpoint));
  beslechting.set(endpoint, work);
  return work;
}

/* ---------------- embeddings ---------------- */

/** Draait deze installatie met vectoren, of alleen op trefwoorden? */
export function hasEmbedProvider(cfg: AppConfig): boolean {
  return cfg.embed !== null;
}

/**
 * De modelnaam waaronder vectoren worden weggeschreven. `null` als er geen
 * embed-endpoint is; de indexer en het zoeken hangen hierop.
 */
export function embedModelName(cfg: AppConfig): string | null {
  return cfg.embed ? cfg.embed.model : null;
}

export async function resolveEmbedModel(cfg: AppConfig): Promise<string> {
  if (!cfg.embed) return '';
  await zorgVoorEndpoint(cfg.embed, 'embed');
  return cfg.embed.model;
}

const embedQueues = new WeakMap<AppConfig, WorkQueue>();

export async function embed(cfg: AppConfig, input: string[], signal?: AbortSignal, priority = 0): Promise<Float32Array[]> {
  signal?.throwIfAborted();
  if (!input.length) return [];
  const ep = cfg.embed;
  if (!ep) {
    throw new ModelError(
      'Er is geen embed-endpoint geconfigureerd, dus er kunnen geen vectoren gemaakt worden.',
      'Zet een "embed"-sectie in de config, of accepteer dat er alleen op trefwoord gezocht wordt.',
    );
  }
  const protocol = await zorgVoorEndpoint(ep, 'embed');
  let queue = embedQueues.get(cfg);
  if (!queue) {
    queue = new WorkQueue(cfg.server.embedConcurrency, cfg.server.maxQueuedRequests);
    embedQueues.set(cfg, queue);
  }
  return queue.run(() => protocol === 'ollama'
    ? ollama.embed(ep.host, ep.model, input, ep.keepAlive, signal)
    : openai.embed(ep.host, ep.model, input, signal), signal, priority);
}

/* ---------------- chatten ---------------- */

/**
 * Of het chatmodel kan denken. `think: false` blind meesturen kan niet: een
 * model zónder die capability antwoordt met HTTP 400.
 *
 * Wordt bepaald in `beslechten()`, uit dezelfde `/api/tags`-respons die daar
 * tóch al opgehaald wordt. Het stond hier als een eigen, gememoïseerd verzoek,
 * en dat memoïseerde ook de míslukking: één trage `/api/tags` (Ollama leest
 * daarvoor de manifests van elk geïnstalleerd model, en `get()` geeft na 5 s
 * op) zette dit permanent op `false` voor de rest van de procesduur. Een
 * denkmodel leverde dan bij élke vraag alleen redenering en geen `content`.
 */
const denktPerEndpoint = new WeakMap<ChatEndpoint, boolean>();

/**
 * Gemma-achtige chat-templates kennen geen system-role en weigeren het hele
 * verzoek met HTTP 400 vanuit de Jinja-template. Dat is van buiten niet te
 * herkennen aan iets anders dan die 400, dus: één keer proberen, en bij een 400
 * de systeemtekst in de eerste user-beurt vouwen en het opnieuw doen. De 400
 * valt vóór het eerste token, dus er is op dat moment nog niets gestreamd.
 */
let vouwSysteem = false;

function lijktOpSystemRoleFout(err: unknown): boolean {
  if (!(err instanceof ModelError) || err.status !== 400) return false;
  return /system/i.test(err.message);
}

export async function* chatStream(
  cfg: AppConfig,
  messages: ChatMessage[],
  signal?: AbortSignal,
): AsyncGenerator<string> {
  const ep = cfg.chat;
  const protocol = await zorgVoorEndpoint(ep, 'chat');
  const slot: StreamSlot = { promptTokens: null, reden: null };

  try {
    if (protocol === 'ollama') {
      yield* ollama.chatStream(
        {
          host: ep.host,
          model: ep.model,
          temperature: ep.temperature,
          numCtx: ep.numCtx,
          maxTokens: ep.maxTokens,
          keepAlive: ep.keepAlive,
          denkt: denktPerEndpoint.get(ep) ?? false,
        },
        messages,
        slot,
        signal,
      );
    } else {
      const opties = {
        host: ep.host,
        model: ep.model,
        temperature: ep.temperature,
        maxTokens: ep.maxTokens,
        vouwSysteem: ep.foldSystemPrompt || vouwSysteem,
      };
      try {
        yield* openai.chatStream(opties, messages, slot, signal);
      } catch (err) {
        if (!opties.vouwSysteem && lijktOpSystemRoleFout(err)) {
          vouwSysteem = true;
          console.warn(
            `  ⚠️  ${ep.model} weigert een aparte system-role; de systeemtekst gaat voortaan in de ` +
              'eerste user-beurt mee. Zet "chat.foldSystemPrompt": true om deze poging over te slaan.',
          );
          yield* openai.chatStream({ ...opties, vouwSysteem: true }, messages, slot, signal);
        } else {
          throw err;
        }
      }
    }
  } finally {
    waarschuwOverContext(slot, ep.numCtx, protocol);
  }
  if (slot.reden !== 'stop') throw new IncompleteAnswerError(slot.reden ?? 'missing completion');
}

/* ---------------- opstarten ---------------- */

export interface ProviderStatus {
  ok: boolean;
  /** De chat-host; dit veld heet zo omdat de frontend erop staat. */
  host: string;
  version: string | null;
  chatModel: string;
  chatProtocol: string;
  embedModel: string | null;
  embedProtocol: string | null;
  /** `hybride` = vectoren + trefwoorden, `trefwoord` = alleen BM25. */
  /** Engels, want dit gaat over de API-grens; de UI vertaalt het. */
  searchMode: 'hybrid' | 'keyword';
  message: string;
  hint: string | null;
}

/**
 * De modelinfo die drie routes tonen. Stond vier keer uitgeschreven — in
 * `status()` hieronder, in `/api/config`, in `/api/stats` en in het beginobject
 * van `app.ts` — en een nieuw veld moest dan op vier plekken bij, met een
 * typecheck die dat alleen ziet als het veld verplicht is.
 */
export function modelInfo(cfg: AppConfig) {
  return {
    chatModel: cfg.chat.model,
    embedModel: cfg.embed?.model ?? null,
    embedProtocol: cfg.embed?.protocol ?? null,
    searchMode: (cfg.embed ? 'hybrid' : 'keyword') as 'hybrid' | 'keyword',
  };
}

/** De beginstand vóór de eerste koppelingspoging; `app.ts` gebruikt dezelfde vorm. */
export function initialStatus(cfg: AppConfig, message: string): ProviderStatus {
  return status(cfg, { message });
}

function status(cfg: AppConfig, extra: Partial<ProviderStatus>): ProviderStatus {
  return {
    ok: false,
    host: cfg.chat.host,
    version: null,
    chatProtocol: cfg.chat.protocol,
    ...modelInfo(cfg),
    message: '',
    hint: null,
    ...extra,
  };
}

/**
 * De koppeling die bij het opstarten wordt gelegd: wachten op de server(s),
 * protocol en model vaststellen, en warmdraaien. Gooit niet — de app blijft
 * bruikbaar en toont de reden in de UI.
 */
export async function connect(
  cfg: AppConfig,
  log: (line: string) => void = () => {},
  opts: { skipChat?: boolean } = {},
): Promise<ProviderStatus> {
  if (opts.skipChat) return connectEmbedOnly(cfg, log);
  try {
    const protocol = await wachtOpServer(cfg.chat.host, cfg.chat.startupTimeoutMs, protocolKeuze(cfg.chat.protocol), (attempt, waited) => {
      wachtLogger(log, 'modelserver', cfg.chat.host)(attempt, waited);
    });
    const versie = protocol === 'ollama' ? await ollama.version(cfg.chat.host) : null;
    log(
      protocol === 'ollama'
        ? `Verbonden met Ollama ${versie} op ${cfg.chat.host}`
        : `Verbonden met een OpenAI-compatibele server op ${cfg.chat.host}`,
    );

    await beslechten(cfg.chat, 'chat', log);
    if (cfg.embed) {
      await beslechten(cfg.embed, 'embed', log);
    } else {
      // Stil weglaten zou het verschil tussen "hybride" en "alleen trefwoord"
      // onzichtbaar maken, en dat is precies het verschil dat de app verkoopt.
      log('Geen embed-endpoint: er wordt alléén op trefwoord gezocht, niet op betekenis.');
    }

    if (cfg.chat.warmup) {
      log(`Model laden: ${cfg.chat.model} (antwoorden)…`);
      await probeer(cfg.chat, cfg.chat.model);
      if (cfg.embed) {
        log(`Model laden: ${cfg.embed.model} (indexeren)…`);
        await embed(cfg, ['warmup']);
      }
      log('Modellen staan warm.');
    } else {
      // Zonder deze probe controleert `connect()` alleen of de server léeft. Een
      // chatmodel dat bij élke vraag 500 geeft (een gevallen runner) haalde die
      // controle glansrijk, waarna de app elke 15 seconden tussen "verbonden" en
      // "offline" flapte en iedere bezoeker in het goede venster de kale 500 zag.
      await probeer(cfg.chat, cfg.chat.model);
    }

    return status(cfg, {
      ok: true,
      version: versie,
      message:
        protocol === 'ollama'
          ? `Verbonden met Ollama ${versie}`
          : `Verbonden met ${cfg.chat.model} op ${cfg.chat.host}`,
    });
  } catch (err) {
    // Alleen verbindings- en modelproblemen zijn "de modelserver is er niet".
    // Een bug in onze eigen code hoort niet als "start `ollama serve`"
    // gepresenteerd te worden, dus die laten we gewoon doorslaan.
    if (!(err instanceof ModelError)) throw err;
    return status(cfg, {
      ok: false,
      message: err.message,
      // De "start hem dan"-hint alleen als er écht niets luisterde. Antwoordde de
      // server met een status, dan draait hij en is die hint misleidend.
      hint: err.hint ?? (err.status === null ? onbereikbaarHint(cfg, 'chat') : undefined) ?? null,
    });
  }
}

/**
 * Indexeren chat niet. Vroeg het indexeerpad tóch een chatverbinding, dan kon
 * er geen index gebouwd worden zonder dat de antwoordserver draaide — en dat is
 * precies de situatie bij het bouwen van een image, waar het chatmodel later op
 * een heel andere machine komt te staan.
 */
async function connectEmbedOnly(
  cfg: AppConfig,
  log: (line: string) => void,
): Promise<ProviderStatus> {
  if (!cfg.embed) {
    return status(cfg, {
      ok: false,
      message: 'Indexeren kan niet zonder embed-endpoint: elk fragment moet een vector krijgen.',
      hint: 'Zet een "embed"-sectie in de config.',
    });
  }
  try {
    await wachtOpServer(cfg.embed.host, cfg.chat.startupTimeoutMs, protocolKeuze(cfg.embed.protocol), (attempt, waited) => {
      wachtLogger(log, 'embed-server', cfg.embed!.host)(attempt, waited);
    });
    await beslechten(cfg.embed, 'embed', log);
    log(`Embedden met ${cfg.embed.model} op ${cfg.embed.host}.`);
    await embed(cfg, ['warmup']);
    return status(cfg, { ok: true, message: `Klaar om te embedden met ${cfg.embed.model}` });
  } catch (err) {
    if (!(err instanceof ModelError)) throw err;
    return status(cfg, {
      ok: false,
      message: err.message,
      hint: err.hint ?? (err.status === null ? onbereikbaarHint(cfg, 'embed') : undefined) ?? null,
    });
  }
}

async function probeer(ep: ChatEndpoint, model: string): Promise<void> {
  if (ep.protocol === 'ollama') await ollama.chatProbe(ep.host, model, ep.keepAlive);
  else await openai.chatProbe(ep.host, model);
}
