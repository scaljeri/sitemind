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
import type { ChatMessage, LineTurn, StreamPace, StreamSlot } from './model.js';
import {
  ModelError, ModelOutputError, IncompleteAnswerError, FIRST_TOKEN_TIMEOUT_MS, get, inBandError, readLines, postBytes,
  postDiscard, postStream, readJson,
} from './model.js';
import { embeddingsFromBytes } from './embed-parse.js';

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
  return embeddingsFromBytes('openai', await embedBytes(host, model, input, signal, turn), input.length);
}

/** The raw response of `embed`; `embeddingsFromBytes` makes vectors of it, on this thread or in the extraction pool. */
export function embedBytes(host: string, model: string, input: string[], signal?: AbortSignal, turn?: LineTurn): Promise<Uint8Array> {
  return postBytes(host, '/v1/embeddings', { model, input }, 'openai', { signal, turn });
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
  /**
   * Send `chat_template_kwargs: { enable_thinking: false }`. The OpenAI-shaped
   * counterpart of Ollama's `think: false`; see `thinkingOffPerEndpoint` in
   * provider.ts for why it is on by default and how it switches itself off.
   */
  thinkingOff?: boolean;
}

interface StreamChunk {
  choices?: { delta?: { content?: string; reasoning_content?: string }; finish_reason?: string | null }[];
  usage?: { prompt_tokens?: number } | null;
  error?: { message?: string; code?: unknown; status?: unknown } | string;
}

/**
 * Is this the answer of a server that ignored `stream: true`? Only a JSON
 * content type says so; SSE, a missing header or anything else is read as a
 * stream the way it always was, because a proxy may relabel the stream and
 * refusing it would break an answer that works.
 */
export function ignoredStream(contentType: string | null): boolean {
  const type = (contentType ?? '').split(';')[0]!.trim().toLowerCase();
  return type === 'application/json' || type.endsWith('+json');
}

/**
 * The error for a plain JSON answer to a streaming request. Every line of it
 * used to be skipped as "not `data:`", and the visitor read "incomplete… ask a
 * shorter question" — about a server that had answered, or refused, in one go.
 */
export function nonStreamError(body: string): ModelError {
  try {
    const parsed = JSON.parse(body) as { error?: unknown };
    if (parsed && typeof parsed === 'object' && parsed.error) return inBandError(parsed.error, 'openai');
  } catch { /* not JSON after all; the body itself is the evidence */ }
  return new ModelOutputError(
    `The model server answered a streaming request with plain JSON instead of an event stream: ${body.slice(0, 200)}`,
    'Is there a proxy in between that buffers or rewrites responses, or does this server not support "stream": true?',
  );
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
  const pace: StreamPace = { firstTokenBy: Date.now() + firstTokenMs };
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
      ...(opt.thinkingOff ? { chat_template_kwargs: { enable_thinking: false } } : {}),
    },
    'openai',
    signal,
    // Streaming: see `postStream` in model.ts.
    firstTokenMs,
  );
  if (!res.body) throw new ModelError('The model server returned no streaming body.');
  if (ignoredStream(res.headers.get('content-type'))) {
    let body = '';
    for await (const line of readLines(res.body, signal, pace)) {
      body += `${line}\n`;
      if (body.length > 65_536) break;
    }
    throw nonStreamError(body.trim());
  }

  const think = inlineThinkFilter();
  // vLLM sends the headers and a role-only delta right away and only then
  // evaluates the prompt: the idle clock may only start at real output.
  for await (const line of readLines(res.body, signal, pace)) {
    const trimmed = line.trim();
    // SSE also knows empty lines (record separation) and comments (`: keepalive`).
    if (!trimmed || trimmed.startsWith(':')) continue;
    if (!trimmed.startsWith('data:')) continue;
    // Only data lines count as progress for the idle limit; see `StreamPace`.
    pace.lastDataAt = Date.now();
    const payload = trimmed.slice(5).trim();
    if (payload === '[DONE]') {
      if (!slot.reason) throw new IncompleteAnswerError('missing finish_reason');
      const rest = think.flush(slot);
      if (rest) {
        slot.contentChars = (slot.contentChars ?? 0) + rest.length;
        yield rest;
      }
      return;
    }

    let parsed: StreamChunk;
    try {
      parsed = JSON.parse(payload) as StreamChunk;
    } catch {
      // The server answered, with something unusable: not an outage.
      throw new ModelOutputError(`Unexpected answer from the model server: ${payload.slice(0, 200)}`);
    }
    // An error event carries its own code (a 429 mid-stream is "busy", not
    // "gone"); see `inBandStatus`.
    if (parsed.error) throw inBandError(parsed.error, 'openai');
    // `usage` comes in its own closing piece *without* choices; `finish_reason`
    // precisely on the last piece *with* choices. Remember both, do not return:
    // only `[DONE]` closes the stream.
    if (parsed.usage?.prompt_tokens) slot.promptTokens = parsed.usage.prompt_tokens;
    const choice = parsed.choices?.[0];
    if (choice?.finish_reason) slot.reason = choice.finish_reason;
    if (choice?.delta?.content || choice?.delta?.reasoning_content || choice?.finish_reason) pace.firstTokenBy = 0;
    // Reasoning is never shown, but counted: it is what tells "the budget went
    // to thinking" apart from "the answer was long" (`ReasoningBudgetError`).
    const reasoning = choice?.delta?.reasoning_content;
    if (reasoning) slot.reasoningChars = (slot.reasoningChars ?? 0) + reasoning.length;
    const raw = choice?.delta?.content;
    const token = raw ? think.push(raw, slot) : '';
    if (token) {
      slot.contentChars = (slot.contentChars ?? 0) + token.length;
      yield token;
    }
  }
  throw new IncompleteAnswerError('stream ended before [DONE]');
}

/**
 * A server without a reasoning parser (llama.cpp `--reasoning-format none`,
 * vLLM without `--reasoning-parser`) puts the reasoning in `content`. When it
 * opens with a `<think>` tag, this holds everything back up to the closing
 * `</think>` and counts it as reasoning instead; what comes after is the
 * answer. Content that does not start with `<think>` passes untouched from the
 * first character on — the check only ever looks at the opening of the stream.
 *
 * What this cannot catch is a template that puts the opening `<think>` in the
 * *prompt* (Qwen3 does): then the stream starts with bare reasoning text and
 * only the closing tag is visible, when it is too late. Measured on llama.cpp
 * with `reasoning_format: none`: the reasoning went onto the page verbatim.
 * That case is prevented upstream, by `thinkingOff`.
 */
export function inlineThinkFilter(): {
  push(text: string, slot: Pick<StreamSlot, 'reasoningChars'>): string;
  /**
   * What is still held back at the end of the stream and is answer after all.
   * Inside an unclosed `<think>` the held tail is reasoning, and is counted.
   */
  flush(slot: Pick<StreamSlot, 'reasoningChars'>): string;
} {
  const OPEN = '<think>';
  const CLOSE = '</think>';
  // `trim`: just past `</think>`, where the blank lines before the answer go.
  let state: 'start' | 'inside' | 'trim' | 'pass' = 'start';
  let held = '';
  return {
    push(text, slot) {
      if (state === 'pass') return text;
      if (state === 'trim') {
        const out = text.replace(/^\s+/, '');
        if (out) state = 'pass';
        return out;
      }
      held += text;
      if (state === 'start') {
        const lead = held.trimStart();
        // Not enough yet to tell whether this is the tag.
        if (lead.length < OPEN.length && OPEN.startsWith(lead)) return '';
        if (!lead.startsWith(OPEN)) {
          state = 'pass';
          const out = held;
          held = '';
          return out;
        }
        state = 'inside';
        held = lead.slice(OPEN.length);
      }
      const end = held.indexOf(CLOSE);
      if (end === -1) {
        // Keep a tail that could be the start of `</think>`; count the rest.
        const keep = Math.min(held.length, CLOSE.length - 1);
        slot.reasoningChars = (slot.reasoningChars ?? 0) + held.length - keep;
        held = held.slice(held.length - keep);
        return '';
      }
      slot.reasoningChars = (slot.reasoningChars ?? 0) + end;
      const out = held.slice(end + CLOSE.length).replace(/^\s+/, '');
      state = out ? 'pass' : 'trim';
      held = '';
      return out;
    },
    flush(slot) {
      // Only a stream that ended while it still looked like it might open with
      // `<think>` has held back answer text; inside the tag it is reasoning —
      // and counted: `<think>abc` plus `def` held all six characters back as
      // a possible `</think>`, counted none, and a `length` ending became the
      // generic "ask a shorter question" instead of `ReasoningBudgetError`.
      const out = state === 'start' ? held : '';
      if (state === 'inside') slot.reasoningChars = (slot.reasoningChars ?? 0) + held.length;
      held = '';
      return out;
    },
  };
}
