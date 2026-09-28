/**
 * Ollama's own API: `/api/chat` with NDJSON, `/api/embed`, `/api/tags`. Only
 * the protocol lives here; who uses which model and which server is addressed
 * for it is decided by `provider.ts`.
 */
import type { ChatMessage, LineTurn, StreamSlot } from './model.js';
import { ModelError, ModelOutputError, IncompleteAnswerError, FIRST_TOKEN_TIMEOUT_MS, get, readLines, normalize, postDiscard, postJson, postStream, readJson } from './model.js';

export interface OllamaModel {
  name: string;
  /** `thinking`, `vision`, … — see `thinkingPerEndpoint` in provider.ts. */
  capabilities: string[];
}

/**
 * Version number of the running server; fails if nothing is listening.
 *
 * The `version` field really has to be in there. Protocol detection hangs on
 * this, and a gateway or proxy that answers every path with 200 was recognized
 * as Ollama that way — after which the app started sending `keep_alive` and
 * `num_ctx` to a server that does nothing with them. Measured in the smoke
 * test: "Connected to Ollama unknown", and then a 404 on a model that did
 * exist.
 */
export async function version(host: string): Promise<string> {
  const data = (await readJson(await get(host, '/api/version', 'ollama'))) as { version?: unknown };
  if (typeof data.version !== 'string' || !data.version.trim()) {
    throw new ModelError(
      `${host}/api/version answered without a version number; this is not Ollama.`,
      'Is there a proxy or gateway here that answers every path with 200? Then set "protocol" explicitly in the config.',
    );
  }
  return data.version;
}

/**
 * `/api/tags` also gives each model's capabilities. We used to throw those
 * away, and because of that nothing knew that the chat model is a thinking
 * model — with a page that stays empty for minutes as the result. Measured with
 * a 26B thinking model: 2665 characters of reasoning, 0 characters of
 * `content`, first token after 92 seconds.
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
  turn?: LineTurn,
): Promise<Float32Array[]> {
  const data = (await postJson(host, '/api/embed', { model, input, keep_alive: keepAlive }, 'ollama',
    { signal, turn })) as {
    embeddings?: number[][];
  };
  const vectors = data.embeddings ?? [];
  if (vectors.length !== input.length) {
    throw new ModelOutputError(`Ollama gave ${vectors.length} embeddings for ${input.length} texts.`);
  }
  if (vectors.some((v) => !v.length || !v.every(Number.isFinite) || v.length !== vectors[0]!.length)) {
    throw new ModelOutputError('Ollama gave invalid embedding vectors.');
  }
  return vectors.map((v) => normalize(Float32Array.from(v)));
}

/**
 * The options that decide *how* Ollama loads the model. Every chat call —
 * probe, preload and the real answer — has to send the same ones: Ollama
 * reloads the runner as soon as they differ. The probe used to leave out
 * `num_ctx`, so the model was loaded with the default window at startup and
 * again with ours at the first real question, and again on every reconnect.
 */
export function loadOptions(numCtx: number): { num_ctx: number } {
  return { num_ctx: numCtx };
}

/** The smallest possible chat call; loads the model warm if `warm` is on. */
export async function chatProbe(
  host: string,
  model: string,
  keepAlive: string | number,
  numCtx: number,
  timeoutMs = FIRST_TOKEN_TIMEOUT_MS,
): Promise<void> {
  await postDiscard(
    host,
    '/api/chat',
    {
      model,
      messages: [{ role: 'user', content: 'ok' }],
      stream: false,
      options: { ...loadOptions(numCtx), num_predict: 1 },
      keep_alive: keepAlive,
    },
    'ollama',
    undefined,
    timeoutMs,
  );
}

/**
 * Loads the model without generating anything: Ollama answers an empty
 * `messages` with `done_reason: "load"` once the runner is up.
 */
export async function preload(
  host: string,
  model: string,
  keepAlive: string | number,
  numCtx: number,
  timeoutMs = FIRST_TOKEN_TIMEOUT_MS,
): Promise<void> {
  await postDiscard(
    host,
    '/api/chat',
    { model, messages: [], stream: false, options: loadOptions(numCtx), keep_alive: keepAlive },
    'ollama',
    undefined,
    timeoutMs,
  );
}

export interface OllamaChatOptions {
  host: string;
  model: string;
  temperature: number;
  numCtx: number;
  maxTokens: number;
  keepAlive: string | number;
  /**
   * Sending `think: false` blindly is not possible: a model *without* that
   * capability answers with HTTP 400. `provider.ts` looks it up once per
   * process.
   */
  thinking: boolean;
  /** Budget up to the first token; see `FIRST_TOKEN_TIMEOUT_MS`. */
  firstTokenMs?: number;
}

interface ChatChunk {
  message?: { content?: string };
  done?: boolean;
  done_reason?: string;
  prompt_eval_count?: number;
  error?: string;
}

/** Streams the tokens from `/api/chat`; the last piece fills `slot`. */
export async function* chatStream(
  opt: OllamaChatOptions,
  messages: ChatMessage[],
  slot: StreamSlot,
  signal?: AbortSignal,
): AsyncGenerator<string> {
  const firstTokenMs = opt.firstTokenMs ?? FIRST_TOKEN_TIMEOUT_MS;
  const pace = { firstTokenBy: Date.now() + firstTokenMs };
  const res = await postStream(
    opt.host,
    '/api/chat',
    {
      model: opt.model,
      messages,
      stream: true,
      keep_alive: opt.keepAlive,
      ...(opt.thinking ? { think: false } : {}),
      options: {
        temperature: opt.temperature,
        ...loadOptions(opt.numCtx),
        // Without an upper bound a model that gives no EOS keeps generating
        // until the context window is full: at 10 tok/s that is thirteen
        // minutes per question, with an Ollama slot occupied.
        num_predict: opt.maxTokens,
      },
    },
    'ollama',
    signal,
    // Ollama sends its headers with the first token, so the first-token budget
    // covers them; after that `readLines` guards the silence.
    firstTokenMs,
  );
  if (!res.body) throw new ModelError('Ollama returned no streaming body.');

  for await (const line of readLines(res.body, signal, pace)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: ChatChunk;
    try {
      parsed = JSON.parse(trimmed) as ChatChunk;
    } catch {
      throw new ModelError(`Unexpected answer from Ollama: ${trimmed.slice(0, 200)}`);
    }
    if (parsed.error) throw new ModelError(parsed.error);
    // Every NDJSON line is a generated piece (content or reasoning): from here
    // on silence is measured with `IDLE_TIMEOUT_MS`.
    pace.firstTokenBy = 0;
    if (parsed.message?.content) yield parsed.message.content;
    if (parsed.done) {
      slot.promptTokens = parsed.prompt_eval_count ?? null;
      slot.reason = parsed.done_reason ?? 'stop';
      return;
    }
  }
  throw new IncompleteAnswerError('stream ended before done');
}
