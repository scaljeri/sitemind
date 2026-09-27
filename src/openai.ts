/**
 * The OpenAI-compatible API, the way vLLM, llama.cpp and TGI serve it:
 * `/v1/chat/completions` with SSE, `/v1/embeddings`, `/v1/models`.
 *
 * Three things that are different from Ollama and that are easy to overlook:
 * the stream is SSE (`data: {…}` with a `[DONE]` closing line) instead of
 * NDJSON, the token sits in `choices[0].delta.content` instead of
 * `message.content`, and there is no `keep_alive` or context window per request
 * — the model is always loaded and `--max-model-len` is fixed when the server
 * starts.
 */
import type { ChatMessage, LineTurn, StreamSlot } from './model.js';
import { ModelError, ModelOutputError, IncompleteAnswerError, FIRST_TOKEN_TIMEOUT_MS, get, readLines, normalize, postDiscard, postJson, postStream, readJson } from './model.js';

/** The models this server serves. With vLLM that is exactly one. */
export async function listModels(host: string): Promise<string[]> {
  const data = (await readJson(await get(host, '/v1/models', 'openai'))) as {
    data?: { id?: string }[];
  };
  return (data.data ?? []).map((m) => m.id).filter((id): id is string => !!id);
}

export async function embed(
  host: string,
  model: string,
  input: string[],
  signal?: AbortSignal,
  turn?: LineTurn,
): Promise<Float32Array[]> {
  const data = (await postJson(host, '/v1/embeddings', { model, input }, 'openai', { signal, turn })) as {
    data?: { embedding?: number[]; index?: number }[];
  };
  const rows = data.data ?? [];
  if (rows.length !== input.length) {
    throw new ModelOutputError(
      `The model server gave ${rows.length} embeddings for ${input.length} texts.`,
      'Does this server actually serve an embedding model? A server that was started for generation has no /v1/embeddings.',
    );
  }
  // The OpenAI shape is allowed to return them in arbitrary order; `index` is
  // leading. Trusting the order silently couples the wrong vector to the wrong
  // chunk, and that is invisible from the outside.
  const vectors: Float32Array[] = new Array(input.length);
  rows.forEach((row, i) => {
    const at = row.index ?? i;
    if (!Number.isInteger(at) || at < 0 || at >= input.length || vectors[at] || !row.embedding?.length || !row.embedding.every(Number.isFinite)) {
      throw new ModelOutputError(`Embedding ${at} came back without a valid, unique vector.`);
    }
    vectors[at] = normalize(Float32Array.from(row.embedding));
  });
  // The same check as on the Ollama side. It was missing here, while the embed
  // batcher bundles texts across item boundaries: a batch with deviating
  // dimensions can then end up spread over two documents and look consistent
  // per document, after which the check in `indexPage` sees nothing.
  if (vectors.some((v) => v.length !== vectors[0]!.length)) {
    throw new ModelOutputError('The model server gave vectors with different dimensions within one batch.');
  }
  return vectors;
}

/** The smallest possible chat call: proves that chatting works. */
export async function chatProbe(host: string, model: string, timeoutMs = FIRST_TOKEN_TIMEOUT_MS): Promise<void> {
  await postDiscard(
    host,
    '/v1/chat/completions',
    { model, messages: [{ role: 'user', content: 'ok' }], max_tokens: 1, stream: false },
    'openai',
    undefined,
    timeoutMs,
  );
}

export interface OpenAiChatOptions {
  host: string;
  model: string;
  temperature: number;
  maxTokens: number;
  /**
   * Gemma-like chat templates do not know a system role and then give HTTP 400
   * from the template. If this is on, we fold the system text into the first
   * user turn instead of sending it as its own message.
   */
  foldSystem: boolean;
  /** Budget up to the first token; see `FIRST_TOKEN_TIMEOUT_MS`. */
  firstTokenMs?: number;
}

interface StreamChunk {
  choices?: { delta?: { content?: string; reasoning_content?: string }; finish_reason?: string | null }[];
  usage?: { prompt_tokens?: number } | null;
  error?: { message?: string } | string;
}

/**
 * Fold the system role into the first user turn. Without this every template
 * that does not know system refuses the whole request, and the message comes
 * out of the Jinja template — nothing about that is readable from the outside.
 */
export function foldSystemIntoUser(messages: ChatMessage[]): ChatMessage[] {
  const system = messages.filter((m) => m.role === 'system').map((m) => m.content);
  if (!system.length) return messages;
  const rest = messages.filter((m) => m.role !== 'system');
  const first = rest.findIndex((m) => m.role === 'user');
  const text = system.join('\n\n');
  if (first === -1) return [{ role: 'user', content: text }, ...rest];
  return rest.map((m, i) => (i === first ? { ...m, content: `${text}\n\n${m.content}` } : m));
}

/** Streams the tokens from `/v1/chat/completions`; the last piece fills `slot`. */
export async function* chatStream(
  opt: OpenAiChatOptions,
  messages: ChatMessage[],
  slot: StreamSlot,
  signal?: AbortSignal,
): AsyncGenerator<string> {
  const firstTokenMs = opt.firstTokenMs ?? FIRST_TOKEN_TIMEOUT_MS;
  const pace = { firstTokenBy: Date.now() + firstTokenMs };
  const res = await postStream(
    opt.host,
    '/v1/chat/completions',
    {
      model: opt.model,
      messages: opt.foldSystem ? foldSystemIntoUser(messages) : messages,
      stream: true,
      temperature: opt.temperature,
      // Without an upper bound a model that gives no EOS keeps talking until
      // the context window is full.
      max_tokens: opt.maxTokens,
      // Without this no `usage` comes along in a stream, and then the
      // truncation warning that exists with Ollama is silently gone here.
      stream_options: { include_usage: true },
    },
    'openai',
    signal,
    // Streaming: see `postStream` in model.ts.
    firstTokenMs,
  );
  if (!res.body) throw new ModelError('The model server returned no streaming body.');

  // vLLM sends the headers and a role-only delta right away and only then
  // evaluates the prompt: the idle clock may only start at real output.
  for await (const line of readLines(res.body, signal, pace)) {
    const trimmed = line.trim();
    // SSE also knows empty lines (record separation) and comments (`: keepalive`).
    if (!trimmed || trimmed.startsWith(':')) continue;
    if (!trimmed.startsWith('data:')) continue;
    const payload = trimmed.slice(5).trim();
    if (payload === '[DONE]') {
      if (!slot.reason) throw new IncompleteAnswerError('missing finish_reason');
      return;
    }

    let parsed: StreamChunk;
    try {
      parsed = JSON.parse(payload) as StreamChunk;
    } catch {
      throw new ModelError(`Unexpected answer from the model server: ${payload.slice(0, 200)}`);
    }
    if (parsed.error) {
      throw new ModelError(
        typeof parsed.error === 'string' ? parsed.error : (parsed.error.message ?? 'unknown error'),
      );
    }
    // `usage` comes in its own closing piece *without* choices; `finish_reason`
    // precisely on the last piece *with* choices. Remember both, do not return:
    // only `[DONE]` closes the stream.
    if (parsed.usage?.prompt_tokens) slot.promptTokens = parsed.usage.prompt_tokens;
    const choice = parsed.choices?.[0];
    if (choice?.finish_reason) slot.reason = choice.finish_reason;
    if (choice?.delta?.content || choice?.delta?.reasoning_content || choice?.finish_reason) pace.firstTokenBy = 0;
    const token = choice?.delta?.content;
    if (token) yield token;
  }
  throw new IncompleteAnswerError('stream ended before [DONE]');
}
