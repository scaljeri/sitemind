/**
 * De eigen API van Ollama: `/api/chat` met NDJSON, `/api/embed`, `/api/tags`.
 * Alleen het protocol staat hier; wie welk model gebruikt en welke server
 * daarvoor wordt aangesproken, beslist `provider.ts`.
 */
import type { ChatMessage, StreamSlot } from './model.js';
import { ModelError, IncompleteAnswerError, get, leesRegels, normalize, post, readJson } from './model.js';

export interface OllamaModel {
  name: string;
  /** `thinking`, `vision`, … — zie `chatModelDenkt` in provider.ts. */
  capabilities: string[];
}

/**
 * Versienummer van de draaiende server; faalt als er niets luistert.
 *
 * Het `version`-veld moet er écht in staan. Hierop hangt de protocoldetectie, en
 * een gateway of proxy die elk pad met 200 beantwoordt werd zo als Ollama
 * herkend — waarna de app `keep_alive` en `num_ctx` ging sturen naar een server
 * die daar niets mee doet. Gemeten in de rooktest: "Verbonden met Ollama
 * onbekend", en daarna een 404 op een model dat er wél was.
 */
export async function version(host: string): Promise<string> {
  const data = (await readJson(await get(host, '/api/version', 'ollama'))) as { version?: unknown };
  if (typeof data.version !== 'string' || !data.version.trim()) {
    throw new ModelError(
      `${host}/api/version antwoordde zonder versienummer; dit is geen Ollama.`,
      'Draait hier een proxy of gateway die elk pad met 200 beantwoordt? Zet "protocol" dan expliciet in de config.',
    );
  }
  return data.version;
}

/**
 * `/api/tags` geeft per model ook zijn capabilities. Die gooiden we ooit weg, en
 * daardoor wist niets dat het chatmodel een denkend model is — met als gevolg
 * een pagina die minutenlang leeg blijft. Gemeten met een 26B-denkmodel: 2665
 * tekens redenering, 0 tekens `content`, eerste token na 92 seconden.
 */
export async function listModels(host: string): Promise<OllamaModel[]> {
  const data = (await readJson(await get(host, '/api/tags', 'ollama'))) as {
    models?: { name?: string; capabilities?: string[] }[];
  };
  return (data.models ?? [])
    .filter((m) => m.name)
    .map((m) => ({ name: m.name!, capabilities: m.capabilities ?? [] }));
}

export async function embed(
  host: string,
  model: string,
  input: string[],
  keepAlive: string | number,
  signal?: AbortSignal,
): Promise<Float32Array[]> {
  const res = await post(host, '/api/embed', { model, input, keep_alive: keepAlive }, 'ollama', signal);
  const data = (await readJson(res, signal)) as { embeddings?: number[][] };
  const vectors = data.embeddings ?? [];
  if (vectors.length !== input.length) {
    throw new ModelError(`Ollama gaf ${vectors.length} embeddings voor ${input.length} teksten.`);
  }
  if (vectors.some((v) => !v.length || !v.every(Number.isFinite) || v.length !== vectors[0]!.length)) {
    throw new ModelError('Ollama gaf ongeldige embedding-vectoren.');
  }
  return vectors.map((v) => normalize(Float32Array.from(v)));
}

/** De kleinst mogelijke chat-aanroep; laadt het model warm als `warm` aanstaat. */
export async function chatProbe(
  host: string,
  model: string,
  keepAlive: string | number,
): Promise<void> {
  await post(
    host,
    '/api/chat',
    {
      model,
      messages: [{ role: 'user', content: 'ok' }],
      stream: false,
      options: { num_predict: 1 },
      keep_alive: keepAlive,
    },
    'ollama',
  );
}

export interface OllamaChatOpties {
  host: string;
  model: string;
  temperature: number;
  numCtx: number;
  maxTokens: number;
  keepAlive: string | number;
  /**
   * `think: false` blind meesturen kan niet: een model zónder die capability
   * antwoordt met HTTP 400. `provider.ts` zoekt het één keer per proces op.
   */
  denkt: boolean;
}

interface ChatChunk {
  message?: { content?: string };
  done?: boolean;
  done_reason?: string;
  prompt_eval_count?: number;
  error?: string;
}

/** Streamt de tokens van `/api/chat`; het laatste stukje vult `slot`. */
export async function* chatStream(
  opt: OllamaChatOpties,
  messages: ChatMessage[],
  slot: StreamSlot,
  signal?: AbortSignal,
): AsyncGenerator<string> {
  const res = await post(
    opt.host,
    '/api/chat',
    {
      model: opt.model,
      messages,
      stream: true,
      keep_alive: opt.keepAlive,
      ...(opt.denkt ? { think: false } : {}),
      options: {
        temperature: opt.temperature,
        num_ctx: opt.numCtx,
        // Zonder bovengrens genereert een model dat geen EOS geeft door tot het
        // contextvenster vol is: bij 10 tok/s is dat dertien minuten per vraag,
        // met een bezet Ollama-slot.
        num_predict: opt.maxTokens,
      },
    },
    'ollama',
    signal,
    // Streamend: de deadline geldt tot de headers, daarna bewaakt
    // `IDLE_TIMEOUT_MS` de stilte. Zie `metDeadline` in model.ts.
    true,
  );
  if (!res.body) throw new ModelError('Ollama gaf geen streaming body terug.');

  for await (const line of leesRegels(res.body, signal)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: ChatChunk;
    try {
      parsed = JSON.parse(trimmed) as ChatChunk;
    } catch {
      throw new ModelError(`Onverwacht antwoord van Ollama: ${trimmed.slice(0, 200)}`);
    }
    if (parsed.error) throw new ModelError(parsed.error);
    if (parsed.message?.content) yield parsed.message.content;
    if (parsed.done) {
      slot.promptTokens = parsed.prompt_eval_count ?? null;
      slot.reden = parsed.done_reason ?? 'stop';
      return;
    }
  }
  throw new IncompleteAnswerError('stream ended before done');
}
