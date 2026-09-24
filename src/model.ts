import { describeFetchError } from './netfout.js';

/**
 * De twee protocollen die we spreken. `ollama` is de eigen API van Ollama
 * (`/api/chat`, NDJSON); `openai` is de OpenAI-compatibele API die vLLM,
 * llama.cpp en TGI serveren (`/v1/chat/completions`, SSE).
 */
export type Protocol = 'ollama' | 'openai';

export class IncompleteAnswerError extends Error {
  readonly code = 'fout.onvolledig';
  constructor(reason: string) { super(`The answer is incomplete (${reason}). Please try again or ask a shorter question.`); }
}

export class ModelError extends Error {
  /**
   * De HTTP-status als de server er één gaf, anders `null` (verbindingsfout of
   * timeout). De indexer beslist hierop of een herkansing zin heeft: een 5xx is
   * vaak een modelherlaad, een 4xx betekent dat het model weg is.
   */
  readonly status: number | null;

  constructor(message: string, readonly hint?: string, status: number | null = null) {
    super(message);
    this.name = 'ModelError';
    this.status = status;
  }
}

/**
 * Hoe lang we op de modelserver wachten voordat we het een storing noemen.
 * Zonder deze grens hing een verzoek tot undici's standaard van 300 s: gemeten
 * kwam een hangende server pas na 396 s terug, en dan als een kale `TypeError:
 * terminated` die nergens als modelfout werd herkend.
 */
export const REQUEST_TIMEOUT_MS = 120_000;
/** Stilte tussen twee stukjes van een antwoord voordat we het opgeven. */
export const IDLE_TIMEOUT_MS = 60_000;

/**
 * Combineert het signaal van de bezoeker met onze eigen deadline.
 *
 * `losKoppelen()` bestaat omdat een fetch-signaal ná de headers aan de
 * body-stream blijft hangen. Gemeten: een gezonde stream die elke 100 ms een
 * regel stuurt wordt door een deadline van 500 ms afgekapt na 4 van de 20
 * stukjes, met `TimeoutError`. Bij een chat-antwoord is dat fataal — een vol
 * antwoord van 1500 tokens op ~8 tokens/s duurt ruim drie minuten, dus de
 * deadline van 120 s knipt het antwoord zelf door. En omdat die fout geen
 * status draagt, markeert `noteOllamaFailure` de app voor élke bezoeker als
 * offline. Bij een stream geldt de deadline daarom tot de headers; daarna
 * neemt `IDLE_TIMEOUT_MS` het over (stilte is het echte faalsignaal).
 */
export function metDeadline(signal: AbortSignal | undefined, ms: number): {
  signal: AbortSignal;
  losKoppelen: () => void;
} {
  const deadline = new AbortController();
  const timer = setTimeout(
    () => deadline.abort(new DOMException(`Timeout na ${ms} ms`, 'TimeoutError')),
    ms,
  );
  timer.unref?.();
  return {
    signal: signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal,
    losKoppelen: () => clearTimeout(timer),
  };
}

/**
 * Een timeout van ónze deadline is een storing; een abort van de bezoeker niet.
 * Dat verschil bepaalt of de app de modelserver als offline markeert, dus het
 * mag niet verloren gaan in één generieke catch.
 */
function isKlantAbort(signal: AbortSignal | undefined): boolean {
  // Ook onze eigen fetch-deadline kan tijdens het uitlezen AbortError geven.
  // Alleen het oorspronkelijke afnemerssignaal bewijst een annulering.
  return signal?.aborted === true;
}

/** Ook na de HTTP-headers kunnen een verbinding, deadline of JSON-body falen. */
export async function readJson(response: Response, signal?: AbortSignal): Promise<unknown> {
  try {
    signal?.throwIfAborted();
    return await response.json();
  } catch (err) {
    if (isKlantAbort(signal)) throw signal!.reason;
    throw new ModelError(`Could not read the model response: ${describeFetchError(err as Error)}`);
  }
}

/** Ollama verpakt zijn melding in JSON; die kale string leest een stuk beter. */
function uitpakken(detail: string): string {
  try {
    const parsed = JSON.parse(detail) as { error?: string | { message?: string } };
    if (typeof parsed.error === 'string') return parsed.error;
    // vLLM volgt de OpenAI-vorm: {"error": {"message": "...", "type": "..."}}.
    if (parsed.error?.message) return parsed.error.message;
    return detail;
  } catch {
    return detail;
  }
}

/**
 * Elke status heeft zijn eigen vervolgstap; "probeer opnieuw" helpt niemand.
 * De vervolgstap verschilt per protocol: bij Ollama haal je een model op met
 * `ollama pull`, bij vLLM staat het model vast bij het starten van de server en
 * is een 404 dus een verkeerde naam in de config.
 */
function hintBijStatus(status: number, protocol: Protocol): string | undefined {
  if (status === 404) {
    return protocol === 'ollama'
      ? 'Haal het model binnen met `ollama pull <model>`, of controleer de naam.'
      : 'Deze server serveert dat model niet. Laat "model" leeg om het te laten ontdekken, of kijk met `curl <host>/v1/models`.';
  }
  if (status === 400) {
    return protocol === 'ollama'
      ? 'Ollama begreep het verzoek niet; controleer "keepAlive" en "numCtx" in de config.'
      : 'De server wees het verzoek af. Bij Gemma-achtige chat-templates komt dit vaak door de system-role; zie README.';
  }
  if (status >= 500) return 'Onvoldoende geheugen of een gevallen modelproces; kijk in de serverlog.';
  return undefined;
}

const OLLAMA_NIET_GESTART =
  'Start de server met `ollama serve` (zie OLLAMA.md) en probeer het opnieuw.';

/** De hint bij "er luisterde niets": alleen bij Ollama is starten de vervolgstap. */
export function nietBereikbaarHint(protocol: Protocol | null): string {
  return protocol === 'openai'
    ? 'Draait de modelserver op dit adres, en is hij vanaf hier bereikbaar (firewall, VPN, containernetwerk)?'
    : OLLAMA_NIET_GESTART;
}

export async function post(
  host: string,
  path: string,
  body: unknown,
  protocol: Protocol,
  signal?: AbortSignal,
  /** Zet dit bij een streamend antwoord; zie `metDeadline`. */
  streaming = false,
): Promise<Response> {
  const deadline = metDeadline(signal, REQUEST_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(new URL(path, host), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: deadline.signal,
    });
  } catch (err) {
    deadline.losKoppelen();
    // Een afgebroken verzoek is geen storing bij het model — de bezoeker klikte
    // weg. Inpakken als ModelError zou de hele app als "offline" markeren.
    if (isKlantAbort(signal)) throw err;
    if ((err as Error).name === 'TimeoutError') {
      throw new ModelError(
        `${host} antwoordde niet binnen ${REQUEST_TIMEOUT_MS / 1000}s op ${path}.`,
        'Laadt het model nog, of is de machine aan het swappen? Kijk in de serverlog.',
      );
    }
    // `fetch failed` alleen zegt niets: DNS, TLS en een dichte poort zien er
    // identiek uit terwijl ze om iets heel anders vragen.
    throw new ModelError(
      `Kan de modelserver niet bereiken op ${host}: ${describeFetchError(err as Error)}`,
      nietBereikbaarHint(protocol),
    );
  }
  if (!res.ok) {
    let detail: string;
    // Eerst ruim lezen, pas ná `uitpakken()` afkappen: andersom breekt de JSON
    // middenin en verlies je juist bij de langste fouten de leesbare zin.
    try { detail = (await res.text()).slice(0, 8192); }
    catch (err) {
      deadline.losKoppelen();
      if (isKlantAbort(signal)) throw signal!.reason;
      // De ontvangen HTTP-status blijft leidend voor retry/splitsen, ook als
      // de foutbody onderweg afbreekt.
      detail = `Could not read the error response: ${describeFetchError(err as Error)}`;
    }
    deadline.losKoppelen();
    throw new ModelError(
      `${host}${path} gaf HTTP ${res.status}: ${uitpakken(detail).slice(0, 400)}`,
      hintBijStatus(res.status, protocol),
      res.status,
    );
  }
  // De headers zijn binnen. Bij een stream mag de klok nu los, anders kapt hij
  // het antwoord zelf af; bij een JSON-antwoord moet hij de body juist dekken.
  if (streaming) deadline.losKoppelen();
  return res;
}

export async function get(
  host: string,
  path: string,
  protocol: Protocol | null,
  timeoutMs = 5000,
): Promise<Response> {
  try {
    const res = await fetch(new URL(path, host), { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) {
      throw new ModelError(
        `${host}${path} gaf HTTP ${res.status}`,
        protocol ? hintBijStatus(res.status, protocol) : undefined,
        res.status,
      );
    }
    return res;
  } catch (err) {
    if (err instanceof ModelError) throw err;
    throw new ModelError(
      `Kan de modelserver niet bereiken op ${host}: ${describeFetchError(err as Error)}`,
      nietBereikbaarHint(protocol),
    );
  }
}

/** L2-normaliseren maakt cosine-similarity een simpel dotproduct. */
export function normalize(vec: Float32Array): Float32Array {
  let sum = 0;
  for (const v of vec) sum += v * v;
  const norm = Math.sqrt(sum) || 1;
  for (let i = 0; i < vec.length; i++) vec[i] = vec[i]! / norm;
  return vec;
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

/** Wat een protocol-implementatie over een afgelopen antwoord terugmeldt. */
export interface StreamSlot {
  /** Tokens in de prompt, als de server ze noemt. Voor de afkapwaarschuwing. */
  promptTokens: number | null;
  /** `stop`, `length`, … — alles behalve een natuurlijk einde is verdacht. */
  reden: string | null;
}

/**
 * Ollama kapt een te lange prompt stil af — gemeten: 5655 tokens prompt in een
 * venster van 1024 werd `prompt_eval_count: 514`, en de systeemprompt was weg.
 * Zonder deze waarschuwing is dat van buiten niet te zien; het lijkt dan alsof
 * het model de instructies negeert. vLLM kapt niet af maar geeft een 400 — daar
 * blijft de waarschuwing dus stil, en dat klopt.
 */
export function waarschuwOverContext(slot: StreamSlot, numCtx: number, protocol: Protocol): void {
  if (slot.promptTokens !== null && slot.promptTokens > 0 && slot.promptTokens >= numCtx - 512) {
    // De diagnose én de vervolgstap verschillen per protocol. Eén tekst voor
    // allebei was bij vLLM twee keer onjuist: die kapt niet af maar weigert met
    // HTTP 400, en `chat.numCtx` doet daar niets aan het venster — dat is
    // `--max-model-len`. Bovendien vuurde hij daar bij élke vraag, omdat
    // `numCtx` bij OpenAI alleen een aanname over die server is.
    console.warn(
      protocol === 'ollama'
        ? `  ⚠️  De prompt vulde ${slot.promptTokens} van ${numCtx} tokens. Verlaag "search.topK" of ` +
          'verhoog "chat.numCtx" — hierboven kapt Ollama de prompt af en verdwijnt de systeemprompt.'
        : `  ⚠️  De prompt was ${slot.promptTokens} tokens terwijl "chat.numCtx" op ${numCtx} staat. ` +
          'Deze server kapt niet af maar weigert met HTTP 400; zet "chat.numCtx" gelijk aan --max-model-len.',
    );
  }
  if (slot.reden && slot.reden !== 'stop') {
    console.warn(`  ⚠️  Het antwoord stopte op "${slot.reden}", niet op een natuurlijk einde.`);
  }
}

/**
 * Leest een stroom regel voor regel met een eigen deadline per stukje. Een
 * stroom die na één stukje verstomt, hing tot undici's standaard van 300
 * seconden — en kwam er dan uit als een kale `TypeError: terminated`, die
 * nergens als modelfout werd herkend.
 */
export async function* leesRegels(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal | undefined,
): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const leesMetDeadline = async (): Promise<{ done?: boolean; value?: Uint8Array }> => {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new ModelError(
                  `De modelserver stuurde ${IDLE_TIMEOUT_MS / 1000}s niets meer; het antwoord is afgebroken.`,
                  'Draait het model nog? Kijk in de serverlog.',
                ),
              ),
            IDLE_TIMEOUT_MS,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };

  try {
    while (true) {
      let stukje: { done?: boolean; value?: Uint8Array };
      try {
        stukje = await leesMetDeadline();
      } catch (err) {
        // Alleen een abort van de bezoeker mag ongewijzigd door; al het andere
        // is een storing en moet als zodanig herkenbaar zijn.
        if (err instanceof ModelError || isKlantAbort(signal)) throw err;
        throw new ModelError(`De stroom van de modelserver brak af: ${describeFetchError(err as Error)}`);
      }
      const { done, value } = stukje;
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) yield line;
    }
    // Eindigt de stream zonder afsluitende newline, dan staat de laatste regel
    // nog in de buffer; de flush van de decoder haalt er een half
    // multibyte-teken uit.
    const tail = buffer + decoder.decode();
    if (tail.trim()) yield tail;
  } finally {
    // Ook bij een vroegtijdige return (client weg) of een throw: zonder cancel
    // blijft de verbinding met een half uitgelezen body hangen.
    await reader.cancel().catch(() => {});
  }
}
