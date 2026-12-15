import { fetch as undiciFetch, getGlobalDispatcher } from 'undici';
import { describeFetchError } from './neterror.js';

/**
 * The two protocols we speak. `ollama` is Ollama's own API (`/api/chat`,
 * NDJSON); `openai` is the OpenAI-compatible API that vLLM, llama.cpp and TGI
 * serve (`/v1/chat/completions`, SSE).
 */
export type Protocol = 'ollama' | 'openai';

export class IncompleteAnswerError extends Error {
  readonly code = 'error.incomplete';
  constructor(reason: string) { super(`The answer is incomplete (${reason}). Please try again or ask a shorter question.`); }
}

/**
 * A reasoning model spent the whole `chat.maxTokens` budget thinking and wrote
 * no answer at all. Measured with Qwen3.6 on llama.cpp in page mode: 1475
 * reasoning deltas, 57 s of an empty page, `finish_reason: length`, zero
 * characters of content. The generic "ask a shorter question" is wrong advice
 * there — the question was not the problem — so this names the knobs instead.
 * No `code`, like a `ModelError`: the next step is for whoever runs the app.
 */
export class ReasoningBudgetError extends IncompleteAnswerError {
  constructor(maxTokens: number) {
    super('length');
    this.message = `The model spent all ${maxTokens} tokens of "chat.maxTokens" on reasoning and wrote no answer. ` +
      'Turn reasoning off on the model server, or raise "chat.maxTokens".';
  }
}

/**
 * A model that reasoned, then ended normally (`finish_reason: stop`) without
 * a single character of answer. The page used to say "No answer received."
 * and nothing more. Usually the server's reasoning parser put the whole reply
 * into `reasoning_content` (a template that never closes its think block), or
 * the model really stopped after thinking; either way the knob is the server's
 * reasoning setting, not the question.
 */
export class ReasoningOnlyError extends IncompleteAnswerError {
  constructor(reasoningChars: number) {
    super('stop');
    this.message = `The model wrote ${reasoningChars} characters of reasoning and then stopped without an answer. ` +
      'Turn reasoning off on the model server, or check that its reasoning parser and chat template close the reasoning block.';
  }
}

/**
 * What a finished stream amounts to: `null` for an answer, otherwise the
 * error that says why there is none. Reasoning without content gets its own
 * explanation for both endings: `length` (the budget went to thinking) and
 * `stop` (the model or the parser never got to the answer).
 */
export function finishError(
  slot: { reason: string | null; contentChars?: number; reasoningChars?: number },
  maxTokens: number,
): IncompleteAnswerError | null {
  const reasoningOnly = !slot.contentChars && (slot.reasoningChars ?? 0) > 0;
  if (isCompleteFinish(slot.reason)) return reasoningOnly ? new ReasoningOnlyError(slot.reasoningChars!) : null;
  if (slot.reason === 'length' && reasoningOnly) return new ReasoningBudgetError(maxTokens);
  return new IncompleteAnswerError(slot.reason ?? 'missing completion');
}

export class ModelError extends Error {
  /**
   * The HTTP status if the server gave one, otherwise `null` (connection error
   * or timeout). The indexer decides on this whether a retry makes sense: a 5xx
   * is often a model reload, a 4xx means the model is gone.
   */
  readonly status: number | null;
  /**
   * A deadline ran out, as opposed to a refused connection. A timeout on a
   * chat stream while the server still answers is a slow model (CPU, long
   * prompt), not an outage; `outageVerdict` in request.ts decides on this, so it
   * must not disappear into the generic `status === null`.
   */
  readonly timedOut: boolean;
  /**
   * What the server itself said, unwrapped and without our own framing. The
   * message carries the host (`http://ai-system:8000/v1/… gave HTTP 400: …`),
   * so a pattern matched against the message also matched the address: every
   * 400 from a host with "system" in its name looked like a template that
   * refuses the system role. Match server wording against this field only.
   */
  readonly detail: string | undefined;
  /**
   * Which kind of call failed, where the request knew it. A timed-out embed
   * request must be checked against the embed host, not the chat host; see
   * `ModelConnection.noteFailure`.
   */
  readonly call: CallKind | undefined;

  constructor(
    message: string,
    readonly hint?: string,
    status: number | null = null,
    timedOut = false,
    extra: { detail?: string; call?: CallKind } = {},
  ) {
    super(message);
    this.name = 'ModelError';
    this.status = status;
    this.timedOut = timedOut;
    this.detail = extra.detail;
    this.call = extra.call;
  }
}

/**
 * The status of an error a server reported *inside* a 200 response — an SSE
 * `error` event, an Ollama `{"error": …}` line, a 200 JSON error body. vLLM and
 * llama.cpp put the HTTP-like code in `error.code` (sometimes `status`), and
 * that code decides retry and outage: a 429 mid-stream used to become a
 * status-`null` error, the shape of a refused connection, and put the app
 * offline for everybody. Without a usable code it is a server-side failure
 * (500): the server is there, it just could not finish.
 */
export function inBandStatus(error: unknown): number {
  if (error && typeof error === 'object') {
    for (const key of ['code', 'status'] as const) {
      const raw = (error as Record<string, unknown>)[key];
      const n = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d{3}$/.test(raw) ? Number(raw) : NaN;
      if (Number.isInteger(n) && n >= 400 && n <= 599) return n;
    }
  }
  return 500;
}

/** The `ModelError` for an error a server reported inside a 200 response; see `inBandStatus`. */
export function inBandError(error: unknown, protocol: Protocol, call: CallKind = 'chat'): ModelError {
  const text = typeof error === 'string'
    ? error
    : (error && typeof error === 'object' && typeof (error as { message?: unknown }).message === 'string'
      ? (error as { message: string }).message
      : JSON.stringify(error)) || 'unknown error';
  const status = inBandStatus(error);
  return new ModelError(text, hintForStatus(status, protocol, call), status, false, { detail: text, call });
}

/**
 * The model server answered, but the answer cannot be used: the wrong number
 * of vectors, vectors of differing length, or a dimension that no longer
 * matches the index. A subclass of `ModelError` so that it still reaches the
 * uploader with its message, but *not* an outage — `countsAsOutage` in
 * request.ts says no to it. Its status used to be `null`, the shape of a refused
 * connection, so one item with a mismatch put the app offline for every visitor
 * and started a reconnect loop that could not fix anything: the server was up,
 * the content or the config was wrong. Not retried and not split either; the
 * same input gives the same answer.
 */
export class ModelOutputError extends ModelError {
  constructor(message: string, hint?: string) {
    super(message, hint, null);
    this.name = 'ModelOutputError';
  }
}

/**
 * A failure on our side of the wire: the server answered, but its answer was
 * lost here (an extraction worker that died while parsing it). Status `null`,
 * so the batcher retries it like a dropped connection — but it says nothing
 * about the model server, so it never counts as an outage.
 */
export class LocalModelError extends ModelError {
  constructor(message: string) {
    super(message, undefined, null);
    this.name = 'LocalModelError';
  }
}

/** What a request is for; the hint on an HTTP error differs per kind. */
export type CallKind = 'chat' | 'embed';

/**
 * How long we wait on the model server before we call it an outage. Without
 * this limit a request hung until undici's default of 300 s: measured, a
 * hanging server only came back after 396 s, and then as a bare `TypeError:
 * terminated` that was recognized as a model error nowhere.
 */
export const REQUEST_TIMEOUT_MS = 120_000;
/** Silence between two pieces of an answer before we give up. */
export const IDLE_TIMEOUT_MS = 60_000;
/**
 * How long a chat stream may take to its first token: model load, queueing in
 * the model server and prompt evaluation together. Ollama sends no headers
 * before the first token, so with `REQUEST_TIMEOUT_MS` as the header deadline a
 * long prompt on a CPU (>120 s) failed as a null-status timeout, and that put
 * the app offline for everyone. `chat.firstTokenTimeoutMs` overrides it.
 */
export const FIRST_TOKEN_TIMEOUT_MS = 600_000;

/**
 * Finish reasons that mean "the model ended on its own". `stop` is the OpenAI
 * and Ollama spelling; TGI says `eos_token` or `stop_sequence`, and
 * Anthropic-shaped gateways `end_turn`. Only `stop` used to count, which made
 * every answer from those servers an `error.incomplete`. `length` and a
 * missing reason stay incomplete.
 */
const COMPLETE_REASONS = new Set(['stop', 'eos_token', 'stop_sequence', 'end_turn']);
export function isCompleteFinish(reason: string | null | undefined): boolean {
  return typeof reason === 'string' && COMPLETE_REASONS.has(reason);
}

/**
 * Combines the visitor's signal with our own deadline.
 *
 * `detach()` exists because a fetch signal keeps hanging on the body stream
 * after the headers. Measured: a healthy stream that sends a line every 100 ms
 * is truncated by a deadline of 500 ms after 4 of the 20 pieces, with a
 * `TimeoutError`. For a chat answer that is fatal — a full answer of 1500
 * tokens at ~8 tokens/s takes well over three minutes, so the deadline of 120 s
 * cuts the answer itself in half. And because that error carries no status,
 * `ModelConnection.noteFailure` marks the app as offline for every visitor. For a stream
 * the deadline therefore applies up to the headers; after that `IDLE_TIMEOUT_MS`
 * takes over (silence is the real failure signal).
 */
export function withDeadline(signal: AbortSignal | undefined, ms: number, turn?: LineTurn): {
  signal: AbortSignal;
  detach: () => void;
} {
  const deadline = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      unwatch?.();
      deadline.abort(new DOMException(`Timeout after ${ms} ms`, 'TimeoutError'));
    }, ms);
    timer.unref?.();
  };
  // Every answer the host gives to one of our other requests restarts this
  // clock, a bounded number of times; see `HostLine`.
  let restarts = 0;
  const unwatch = turn?.watch(() => {
    if (deadline.signal.aborted || restarts >= turn.peakOthers()) return;
    restarts++;
    arm();
  });
  arm();
  return {
    signal: signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal,
    detach: () => { clearTimeout(timer); unwatch?.(); },
  };
}

/** One request's place on a `HostLine`. */
export interface LineTurn {
  /** Calls `onProgress` whenever the host answers another request; returns the unsubscribe. */
  watch(onProgress: () => void): () => void;
  /** The most other requests that were on the line together with this one. */
  peakOthers(): number;
  /** `answered`: the host gave an HTTP answer, so it made progress. */
  leave(answered: boolean): void;
}

/**
 * Our own in-flight requests to one host, so that a deadline measures whether
 * the *host* still makes progress rather than how long this request waited.
 *
 * A CPU Ollama embeds one request at a time; a second request waits inside
 * Ollama until the first is done. With the clock running from the moment it
 * was sent, that wait counted towards its 120 s: measured with bge-m3 on a Pi
 * 5, the second slot's batch passed the deadline without having started, was
 * split, and every half was computed again.
 *
 * So each answer the host gives to one of our requests restarts the clock of
 * the others. "Start the clock when the requests sent earlier are done" is not
 * enough: two requests sent in the same tick reach the server in either order
 * (a reused keep-alive socket beats a new connection), and the one that was
 * "first" then timed out behind the other. The restarts are bounded by the
 * most other requests that shared the line with it, so on a parallel server
 * (a GPU) a request that hangs while the others keep finishing still fails,
 * after at most that many deadlines — and the line is never longer than
 * `server.embedConcurrency`. On a parallel server nothing else changes: a
 * deadline is a failure detector, not a pace.
 */
export class HostLine {
  private turns = new Set<{ peak: number; listeners: Set<() => void> }>();

  enter(): LineTurn {
    const others = this.turns.size;
    for (const t of this.turns) t.peak = Math.max(t.peak, others);
    const turn = { peak: others, listeners: new Set<() => void>() };
    this.turns.add(turn);
    return {
      watch: (fn) => { turn.listeners.add(fn); return () => turn.listeners.delete(fn); },
      peakOthers: () => turn.peak,
      leave: (answered) => {
        if (!this.turns.delete(turn)) return;
        if (!answered) return;
        for (const t of this.turns) for (const fn of t.listeners) fn();
      },
    };
  }
}

/**
 * A timeout of *our* deadline is an outage; an abort by the visitor is not.
 * That difference decides whether the app marks the model server as offline, so
 * it must not get lost in one generic catch.
 */
function isClientAbort(signal: AbortSignal | undefined): boolean {
  // Our own fetch deadline can give an AbortError while reading out as well.
  // Only the original consumer signal proves a cancellation.
  return signal?.aborted === true;
}

function isTimeout(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const cause = err.cause instanceof Error ? err.cause : err;
  const code = (cause as NodeJS.ErrnoException).code;
  return err.name === 'TimeoutError' || code === 'UND_ERR_HEADERS_TIMEOUT' ||
    code === 'UND_ERR_BODY_TIMEOUT' || code === 'UND_ERR_CONNECT_TIMEOUT';
}

/** A connection, deadline or JSON body can fail after the HTTP headers too. */
export async function readJson(response: Response, signal?: AbortSignal): Promise<unknown> {
  try {
    signal?.throwIfAborted();
    return await response.json();
  } catch (err) {
    if (isClientAbort(signal)) throw signal!.reason;
    throw new ModelError(`Could not read the model response: ${describeFetchError(err as Error)}`, undefined, null, isTimeout(err));
  }
}

/** Ollama wraps its message in JSON; that bare string reads a lot better. */
export function unwrapError(detail: string): string {
  try {
    const parsed = JSON.parse(detail) as { error?: string | { message?: string } };
    if (typeof parsed.error === 'string') return parsed.error;
    // vLLM follows the OpenAI shape: {"error": {"message": "...", "type": "..."}}.
    if (parsed.error?.message) return parsed.error.message;
    return detail;
  } catch {
    return detail;
  }
}


/**
 * Every status has its own next step; "try again" helps nobody. The next step
 * differs per protocol: with Ollama you fetch a model with `ollama pull`, with
 * vLLM the model is fixed when the server starts and a 404 is therefore a wrong
 * name in the config.
 */
export function hintForStatus(status: number, protocol: Protocol, call: CallKind = 'chat'): string | undefined {
  if (call === 'embed' && [400, 413, 422].includes(status)) return embedInputHint(status, protocol);
  if (status === 404) {
    return protocol === 'ollama'
      ? 'Fetch the model with `ollama pull <model>`, or check the name.'
      : 'This server does not serve that model. Leave "model" empty to have it discovered, or look with `curl <host>/v1/models`.';
  }
  if (status === 400) {
    return protocol === 'ollama'
      ? 'Ollama did not understand the request; check "keepAlive" and "numCtx" in the config.'
      : 'The server rejected the request. With Gemma-like chat templates this is often caused by the system role; see README.';
  }
  if (status >= 500) return 'Not enough memory or a crashed model process; look in the server log.';
  return undefined;
}

/**
 * An embed request that is refused is about its input, not about a chat
 * template: it used to carry the chat hint about Gemma's system role, which
 * sends you looking in the wrong half of the config. The usual cause is a text
 * longer than the embedding model's window, or a batch larger than the server
 * takes in one go.
 */
function embedInputHint(status: number, protocol: Protocol): string {
  if (status === 413) return 'The embed request was too large for this server; lower "server.embedBatchBytes" or "server.embedBatchSize".';
  return protocol === 'ollama'
    ? 'Ollama refused the embed input. Check that "embed.model" is an embedding model; a text longer than the model\'s window is the other usual cause — lower "chunk.targetChars".'
    : 'The embedding server refused the input, usually because a text is longer than the embedding model\'s window. Lower "chunk.targetChars", or raise the window at the server (vLLM: --max-model-len; llama.cpp: --ubatch-size).';
}

const OLLAMA_NOT_STARTED =
  'Start the server with `ollama serve` and try again.';

/** The hint for "nothing was listening": only with Ollama is starting it the next step. */
export function unreachableHint(protocol: Protocol | null): string {
  return protocol === 'openai'
    ? 'Is the model server running at this address, and is it reachable from here (firewall, VPN, container network)?'
    : OLLAMA_NOT_STARTED;
}

/**
 * Sends the request and waits for the headers, under `timeoutMs`. The caller
 * owns the returned deadline and must `detach()` it once it is done with the
 * body: a JSON call used to leave its timer plus an `AbortSignal.any` behind
 * for the full 120 s — thousands of them during a bulk upload.
 */
interface CallOptions {
  signal?: AbortSignal;
  timeoutMs: number;
  call: CallKind;
  /** This request's place among our requests to the host; see `HostLine`. */
  turn?: LineTurn;
}

async function open(
  host: string,
  path: string,
  body: unknown,
  protocol: Protocol,
  { signal, timeoutMs, call, turn }: CallOptions,
): Promise<{ res: Response; deadline: ReturnType<typeof withDeadline> }> {
  const deadline = withDeadline(signal, timeoutMs, turn);
  let res: Response;
  try {
    const url = new URL(path, host);
    const init = {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: deadline.signal,
    };
    // Keep the existing pool, but don't let Undici's 300 s ceilings preempt
    // either phase of readLines (first token, then idle time between tokens).
    res = call === 'chat' ? await undiciFetch(url, {
      ...init,
      dispatcher: getGlobalDispatcher().compose(dispatch => (opts, handler) =>
        dispatch({ ...opts, headersTimeout: timeoutMs, bodyTimeout: Math.max(timeoutMs, IDLE_TIMEOUT_MS) }, handler)),
    }) : await fetch(url, init);
  } catch (err) {
    deadline.detach();
    // An aborted request is not a model outage — the visitor clicked away.
    // Wrapping it as a ModelError would mark the whole app as "offline".
    if (isClientAbort(signal)) throw err;
    if (isTimeout(err)) {
      throw new ModelError(
        deadline.signal.aborted ? `${host} did not answer within ${timeoutMs / 1000}s on ${path}.` :
          `Timed out waiting for ${host}${path}: ${describeFetchError(err as Error)}`,
        'Is the model still loading, or is the machine swapping? Look in the server log.',
        null,
        true,
        { call },
      );
    }
    // `fetch failed` on its own says nothing: DNS, TLS and a closed port look
    // identical while they ask for something completely different.
    throw new ModelError(
      `Cannot reach the model server at ${host}: ${describeFetchError(err as Error)}`,
      unreachableHint(protocol),
      null,
      false,
      { call },
    );
  }
  if (!res.ok) {
    let detail: string;
    // Read generously first, truncate only after `unwrapError()`: the other way
    // around breaks the JSON halfway and you lose the readable sentence exactly
    // for the longest errors.
    try { detail = (await res.text()).slice(0, 8192); }
    catch (err) {
      deadline.detach();
      if (isClientAbort(signal)) throw signal!.reason;
      // The HTTP status we received stays leading for retry/splitting, even if
      // the error body breaks off on the way.
      detail = `Could not read the error response: ${describeFetchError(err as Error)}`;
    }
    deadline.detach();
    const said = unwrapError(detail).slice(0, 400);
    throw new ModelError(
      `${host}${path} gave HTTP ${res.status}: ${said}`,
      hintForStatus(res.status, protocol, call),
      res.status,
      false,
      { detail: said, call },
    );
  }
  return { res, deadline };
}

/**
 * A streaming answer. `timeoutMs` is the first-token budget and covers the
 * headers, because Ollama sends none before the first token. Once they are in
 * the clock is released — otherwise it truncates the answer itself — and
 * `readLines` guards what is left of that budget, then the silence.
 */
export async function postStream(
  host: string,
  path: string,
  body: unknown,
  protocol: Protocol,
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<Response> {
  const { res, deadline } = await open(host, path, body, protocol, { signal, timeoutMs, call: 'chat' });
  deadline.detach();
  return res;
}

/** A JSON answer: the deadline covers the body as well, and is always cleared. */
export async function postJson(
  host: string,
  path: string,
  body: unknown,
  protocol: Protocol,
  opts: { signal?: AbortSignal; timeoutMs?: number; call?: CallKind; turn?: LineTurn } = {},
): Promise<unknown> {
  const { signal, timeoutMs = REQUEST_TIMEOUT_MS, call = 'embed', turn } = opts;
  const { res, deadline } = await open(host, path, body, protocol, { signal, timeoutMs, call, turn });
  try {
    return await readJson(res, signal);
  } catch (err) {
    if (deadline.signal.aborted && !isClientAbort(signal)) {
      throw new ModelError(`${host} did not finish its answer within ${timeoutMs / 1000}s on ${path}.`,
        'Is the machine swapping? Look in the server log.', null, true, { call });
    }
    throw err;
  } finally {
    deadline.detach();
  }
}

/** Default byte cap on a buffered embed response, to bound memory on a broken peer. */
export const MAX_EMBED_RESPONSE_BYTES = 64 * 1024 * 1024;
/** Default character cap on a single SSE/NDJSON stream line. */
export const MAX_STREAM_LINE_CHARS = 4 * 1024 * 1024;

/** `postJson` without the parse: the raw body, for `embed-parse.ts`. */
export async function postBytes(
  host: string,
  path: string,
  body: unknown,
  protocol: Protocol,
  opts: { signal?: AbortSignal; timeoutMs?: number; call?: CallKind; turn?: LineTurn; maxBytes?: number } = {},
): Promise<Uint8Array> {
  const { signal, timeoutMs = REQUEST_TIMEOUT_MS, call = 'embed', turn, maxBytes = MAX_EMBED_RESPONSE_BYTES } = opts;
  const { res, deadline } = await open(host, path, body, protocol, { signal, timeoutMs, call, turn });
  const reader = res.body?.getReader();
  try {
    signal?.throwIfAborted();
    if (!reader) return new Uint8Array(0);
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new ModelOutputError(`The model response on ${path} exceeded ${maxBytes} bytes.`);
      }
      chunks.push(value);
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.byteLength; }
    return out;
  } catch (err) {
    await reader?.cancel().catch(() => {});
    if (err instanceof ModelError) throw err;
    if (isClientAbort(signal)) throw signal!.reason;
    if (deadline.signal.aborted) {
      throw new ModelError(`${host} did not finish its answer within ${timeoutMs / 1000}s on ${path}.`,
        'Is the machine swapping? Look in the server log.', null, true, { call });
    }
    throw new ModelError(`Could not read the model response: ${describeFetchError(err as Error)}`, undefined, null, isTimeout(err), { call });
  } finally {
    deadline.detach();
  }
}

/**
 * A call whose body does not matter, only its status (probe, preload). The
 * body is cancelled rather than left unread: that kept the connection out of
 * the pool until the garbage collector got to it.
 */
export async function postDiscard(
  host: string,
  path: string,
  body: unknown,
  protocol: Protocol,
  signal?: AbortSignal,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<void> {
  const { res, deadline } = await open(host, path, body, protocol, { signal, timeoutMs, call: 'chat' });
  try {
    await res.body?.cancel().catch(() => {});
  } finally {
    deadline.detach();
  }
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
      // Nobody reads this body; left unread it kept the connection out of the
      // pool until the garbage collector got to it.
      await res.body?.cancel().catch(() => {});
      throw new ModelError(
        `${host}${path} gave HTTP ${res.status}`,
        protocol ? hintForStatus(res.status, protocol) : undefined,
        res.status,
      );
    }
    return res;
  } catch (err) {
    if (err instanceof ModelError) throw err;
    // Our own clock, not a refused connection: `outageVerdict` treats the two
    // differently, so the flag must not get lost here.
    if (isTimeout(err)) {
      throw new ModelError(
        `Timed out waiting for ${host}${path}: ${describeFetchError(err as Error)}`,
        'Is the model server overloaded, or is the machine swapping? Look in the server log.',
        null,
        true,
      );
    }
    throw new ModelError(
      `Cannot reach the model server at ${host}: ${describeFetchError(err as Error)}`,
      unreachableHint(protocol),
    );
  }
}

/** L2 normalizing makes cosine similarity a simple dot product. */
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

/** What a protocol implementation reports back about a finished answer. */
export interface StreamSlot {
  /** Tokens in the prompt, if the server names them. For the truncation warning. */
  promptTokens: number | null;
  /** `stop`, `length`, … — anything but a natural ending is suspect. */
  reason: string | null;
  /**
   * Characters of reasoning the server sent apart from the answer
   * (`reasoning_content`). Never shown; only there to tell "the budget went to
   * thinking" apart from "the answer was long". Optional so that a slot built
   * elsewhere does not have to know about it.
   */
  reasoningChars?: number;
  /** Characters of answer that were actually yielded. */
  contentChars?: number;
}

/**
 * Ollama truncates a prompt that is too long silently — measured: a prompt of
 * 5655 tokens in a window of 1024 became `prompt_eval_count: 514`, and the
 * system prompt was gone. Without this warning that is invisible from the
 * outside; it then looks as if the model is ignoring the instructions. vLLM
 * does not truncate but gives a 400 — there the warning therefore stays silent,
 * and that is correct.
 */
export function warnAboutContext(slot: StreamSlot, numCtx: number, protocol: Protocol): void {
  if (slot.promptTokens !== null && slot.promptTokens > 0 && slot.promptTokens >= numCtx - 512) {
    // Both the diagnosis and the next step differ per protocol. One text for
    // both was wrong twice with vLLM: it does not truncate but refuses with
    // HTTP 400, and `chat.numCtx` does nothing to the window there — that is
    // `--max-model-len`. On top of that it fired there on every question,
    // because `numCtx` with OpenAI is only an assumption about that server.
    console.warn(
      protocol === 'ollama'
        ? `  ⚠️  The prompt filled ${slot.promptTokens} of ${numCtx} tokens. Lower "search.topK" or ` +
          'raise "chat.numCtx" — above this Ollama truncates the prompt and the system prompt disappears.'
        : `  ⚠️  The prompt was ${slot.promptTokens} tokens while "chat.numCtx" is set to ${numCtx}. ` +
          'This server does not truncate but refuses with HTTP 400; set "chat.numCtx" equal to --max-model-len.',
    );
  }
  if (slot.reason && !isCompleteFinish(slot.reason)) {
    console.warn(`  ⚠️  The answer stopped on "${slot.reason}", not on a natural ending.`);
  }
}

/**
 * Reads a stream line by line with its own deadline per piece. A stream that
 * falls silent after one piece hung until undici's default of 300 seconds — and
 * then came out as a bare `TypeError: terminated`, which was recognized as a
 * model error nowhere.
 */
/**
 * Splits a buffer into complete lines plus whatever is not finished yet.
 *
 * This is the shared framing layer of NDJSON (Ollama) and SSE (OpenAI). A line
 * that falls across two network pieces is the normal course of events, not an
 * edge case: without keeping the remainder every second `data:` line misses its
 * beginning.
 */
export function splitLines(buffer: string): { lines: string[]; rest: string } {
  const lines = buffer.split('\n');
  const rest = lines.pop() ?? '';
  return { lines, rest };
}

/**
 * The first-token clock of one stream: an absolute time, set to 0 by the
 * protocol parser as soon as real content arrives. Until then a read may wait
 * for what is left of the budget instead of `IDLE_TIMEOUT_MS`. "A line
 * arrived" is not enough: vLLM sends its headers and a role-only delta at once
 * and only then evaluates the prompt, and an SSE keepalive is a line too.
 */
export interface StreamPace {
  firstTokenBy: number;
  /**
   * When the parser last saw a data line. After the first token the idle limit
   * runs from here and not from the last network read: an SSE `: keepalive`
   * comment is a read too, and a server that sent only keepalives after its
   * first token restarted the clock forever and never timed out.
   */
  lastDataAt?: number;
}

/** How long the next read may take; see `StreamPace`. */
export function readTimeout(pace: StreamPace | undefined, now: number): { ms: number; firstToken: boolean } {
  if (pace && pace.firstTokenBy > 0) {
    return { ms: Math.max(1, pace.firstTokenBy - now), firstToken: true };
  }
  if (pace?.lastDataAt !== undefined) {
    return { ms: Math.max(1, pace.lastDataAt + IDLE_TIMEOUT_MS - now), firstToken: false };
  }
  return { ms: IDLE_TIMEOUT_MS, firstToken: false };
}

export async function* readLines(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal | undefined,
  pace?: StreamPace,
  maxLineChars = MAX_STREAM_LINE_CHARS,
): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const readWithDeadline = async (): Promise<{ done?: boolean; value?: Uint8Array }> => {
    let timer: NodeJS.Timeout | undefined;
    const { ms, firstToken } = readTimeout(pace, Date.now());
    try {
      return await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () =>
              reject(
                firstToken
                  ? new ModelError(
                    'The model server produced no first token within the first-token budget; the answer was given up.',
                    'Is the model loading, or evaluating a very long prompt on a CPU? Raise "chat.firstTokenTimeoutMs" or lower "search.topK".',
                    null,
                    true,
                  )
                  : new ModelError(
                    `The model server sent no answer for ${IDLE_TIMEOUT_MS / 1000}s; the answer was cut off.`,
                    'Is the model still running? Look in the server log.',
                    null,
                    true,
                  ),
              ),
            ms,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };

  try {
    while (true) {
      let piece: { done?: boolean; value?: Uint8Array };
      try {
        piece = await readWithDeadline();
      } catch (err) {
        // Only an abort by the visitor may pass through unchanged; everything
        // else is an outage and must be recognizable as such.
        if (err instanceof ModelError || isClientAbort(signal)) throw err;
        throw new ModelError(`The stream from the model server broke off: ${describeFetchError(err as Error)}`, undefined, null, isTimeout(err));
      }
      const { done, value } = piece;
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const { lines, rest } = splitLines(buffer);
      if (rest.length > maxLineChars) {
        throw new ModelOutputError(`A line in the model stream exceeded ${maxLineChars} characters.`);
      }
      buffer = rest;
      for (const line of lines) {
        if (line.length > maxLineChars) {
          throw new ModelOutputError(`A line in the model stream exceeded ${maxLineChars} characters.`);
        }
        yield line;
      }
    }
    // If the stream ends without a closing newline, the last line is still in
    // the buffer; the decoder's flush pulls a half multibyte character out of
    // it.
    const tail = buffer + decoder.decode();
    if (tail.length > maxLineChars) {
      throw new ModelOutputError(`A line in the model stream exceeded ${maxLineChars} characters.`);
    }
    if (tail.trim()) yield tail;
  } finally {
    // On an early return (client gone) or a throw as well: without cancel the
    // connection keeps hanging with a half-read body.
    await reader.cancel().catch(() => {});
  }
}
