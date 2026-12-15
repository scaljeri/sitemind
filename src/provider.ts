/**
 * The only place that knows *which* model server does what. The rest of the app
 * calls `embed()` and `chatStream()` and does not notice whether Ollama or an
 * OpenAI-compatible server (vLLM) sits behind it.
 *
 * Two endpoints, because they are two kinds of work: `chat` writes answers and
 * may live somewhere on a GPU machine, `embed` makes the vectors and usually
 * sits locally. They may run on different hosts with different protocols.
 */
import type { AppConfig, ChatEndpoint, EmbedEndpoint } from './config.js';
import type { ChatMessage, Protocol, StreamSlot } from './model.js';
import { HostLine, ModelError, ModelOutputError, isCompleteFinish, unreachableHint, warnAboutContext } from './model.js';
import * as ollama from './ollama.js';
import * as openai from './openai.js';
import { WorkQueue } from './work-queue.js';
import { runJob } from './extract-pool.js';
import { embeddingsFromBytes } from './embed-parse.js';
import { finishError } from './model.js';

export type { ChatMessage } from './model.js';
export { ModelError } from './model.js';

/**
 * Discovered protocols and model names stay valid for the lifetime of a
 * process — a running server does not switch APIs and vLLM does not switch
 * models. Discovering again on every question would cost two extra requests per
 * answer.
 */
const protocolCache = new Map<string, Protocol>();

/**
 * Ollama serves an OpenAI-compatible layer on `/v1` *as well*. That is why we
 * test `/api/version` first: if we guess wrong there, we lose `keep_alive` and
 * the capabilities that determine `think: false` — without anything ever
 * breaking, so without anybody noticing.
 */
export async function detectProtocol(host: string): Promise<Protocol> {
  return (await detectServer(host)).protocol;
}

/**
 * Detection plus the Ollama version it read on the way. `connect()` used to ask
 * `/api/version` a second time right after detection had just read it. On a
 * cache hit no request goes out and `version` is `null`: the version can change
 * with a server upgrade, the protocol cannot.
 */
export async function detectServer(host: string): Promise<{ protocol: Protocol; version: string | null }> {
  const cached = protocolCache.get(host);
  if (cached) return { protocol: cached, version: null };

  const reasons: string[] = [];
  try {
    const version = await ollama.version(host);
    protocolCache.set(host, 'ollama');
    return { protocol: 'ollama', version };
  } catch (err) {
    // Only an *answer* that is not Ollama's lets us go on to `/v1/models`:
    // a 4xx, or a 200 without a version. Ollama serves `/v1/models` as well,
    // so after a timeout or a refused connection (a busy or starting Ollama)
    // that path said "openai", and the guess was cached for the life of the
    // process. A 5xx is an Ollama — or a gateway in front of one — in
    // trouble, not proof that this is something else. Nothing is cached
    // here; `waitForServer` asks again.
    if (!answeredAsNotOllama(err)) {
      throw new ModelError(
        `No model server answered at ${host}: /api/version: ${(err as Error).message} ` +
          '(/v1/models is only tried once /api/version gives an answer).',
        unreachableHint(null),
        null,
        err instanceof ModelError && err.timedOut,
      );
    }
    reasons.push(`/api/version: ${(err as Error).message}`);
  }
  try {
    await openai.listModels(host);
    protocolCache.set(host, 'openai');
    return { protocol: 'openai', version: null };
  } catch (err) {
    reasons.push(`/v1/models: ${(err as Error).message}`);
  }
  // Name both attempts: "cannot connect" without saying what was tried leaves
  // you guessing whether the address, the port or the protocol is wrong.
  throw new ModelError(
    `No recognizable model server is listening at ${host}. Tried — ${reasons.join(' | ')}`,
    unreachableHint(null),
  );
}

/** Did `/api/version` give an HTTP answer that says "this is not Ollama"? */
function answeredAsNotOllama(err: unknown): boolean {
  if (err instanceof ModelOutputError) return true;
  return err instanceof ModelError && err.status !== null && err.status >= 400 && err.status < 500;
}

/**
 * The models this server offers, with capabilities where the protocol has
 * them (OpenAI has none). One fetch per host per connect: resolving chat and
 * embed on the same Ollama used to cost three `/api/tags` requests — one for
 * the model check, one for the thinking capability, one for embed — and Ollama
 * reads the manifest of every installed model for each of them.
 */
type ModelList = ollama.OllamaModel[];
type ModelMemo = Map<string, Promise<ModelList>>;

function availableModels(host: string, protocol: Protocol, memo: ModelMemo = new Map()): Promise<ModelList> {
  const key = `${protocol} ${host}`;
  let pending = memo.get(key);
  if (!pending) {
    pending = protocol === 'ollama'
      ? ollama.listModels(host)
      : openai.listModels(host).then((ids) => ids.map((name) => ({ name, capabilities: [] })));
    memo.set(key, pending);
  }
  return pending;
}

/** Ollama calls a model without a tag `latest`; compare the two spellings as one. */
function withTag(name: string): string {
  return name.includes(':') ? name : `${name}:latest`;
}

/**
 * The entry for this model in `/api/tags`, for its capabilities.
 *
 * Exact first. Comparing only the family (`qwen3` of `qwen3:32b`) made the
 * first variant in the list decide for all of them: with `qwen3:8b` (no
 * thinking) listed before the configured `qwen3:32b-thinking`, the thinking
 * model got no `think: false` and delivered only reasoning. The family match
 * remains the fallback for a model the list names differently.
 */
export function findModel<T extends { name: string }>(models: readonly T[], wanted: string): T | undefined {
  const exact = models.find((m) => withTag(m.name) === withTag(wanted));
  if (exact) return exact;
  const family = wanted.split(':')[0];
  return models.find((m) => m.name.split(':')[0] === family);
}

/**
 * An empty model name = figure it out yourself. With vLLM that is unambiguous
 * (one server, one model); with Ollama there are usually several and "the
 * first" is a guess. We *do* make that guess — that is what the user asked for
 * — but never silently: the chosen name and the list it was chosen from go into
 * the terminal. A wrongly guessed embed model produces usable-looking vectors
 * that mean nothing, after all, and that costs a full reindex.
 */
function pickModel(
  host: string,
  protocol: Protocol,
  models: readonly string[],
  purpose: 'chat' | 'embed',
  log: (line: string) => void,
): string {
  if (!models.length) {
    throw new ModelError(
      `${host} serves no model at all, so there is nothing to choose for "${purpose}".`,
      protocol === 'ollama'
        ? 'Fetch one with `ollama pull <model>`.'
        : 'Start the server with a --model, or check whether this is the right host.',
    );
  }
  const chosen = models[0]!;
  if (models.length > 1) {
    log(`${purpose}: chose "${chosen}" out of ${models.length} models (${models.join(', ')}).`);
    log(`   If you mean a different model, set it explicitly in "${purpose}.model".`);
  } else {
    log(`${purpose}: discovered "${chosen}" at ${host}.`);
  }
  return chosen;
}

/**
 * Is this Ollama model in the list?
 *
 * Without a tag any variant is allowed; *with* a tag that tag really has to be
 * there — otherwise `qwen2.5:32b` approves the requested `qwen2.5:7b` and the
 * error only surfaces as a 404 on the first question. A name without a tag in
 * the list is called `latest`, because that is how Ollama serves it.
 */
export function modelAvailable(available: readonly string[], wanted: string): boolean {
  const [wantName, wantTag] = wanted.split(':');
  return available.some((name) => {
    const [haveName, haveTag = 'latest'] = name.split(':');
    if (haveName !== wantName) return false;
    return wantTag === undefined || wantTag === haveTag;
  });
}

/** Does the requested model exist on this server? Saves a 404 on the first question. */
function checkModel(
  host: string,
  protocol: Protocol,
  available: readonly string[],
  model: string,
  purpose: 'chat' | 'embed',
): void {
  if (protocol === 'openai') {
    // vLLM serves under the name it was started with (`--served-model-name`),
    // and that is often a whole path. So an exact match, but with the list
    // included.
    if (!available.includes(model)) {
      throw new ModelError(
        `${host} does not serve "${model}" (${purpose}). Available: ${available.join(', ') || 'nothing'}.`,
        `Leave "${purpose}.model" empty to have it discovered.`,
      );
    }
    return;
  }
  if (!modelAvailable(available, model)) {
    throw new ModelError(
      `Missing Ollama model for ${purpose}: ${model}`,
      `Fetch it with: ollama pull ${model}`,
    );
  }
}

/**
 * Waits until the server answers. Handy when the app and the model server start
 * at the same time (npm script, launchd, docker-compose): the connection still
 * fails for the first few seconds.
 */
/** What the config says, normalized to something `unreachableHint` knows. */
function protocolChoice(protocol: string): Protocol | 'auto' {
  return protocol === 'ollama' || protocol === 'openai' ? protocol : 'auto';
}

/** The same waiting lines for chat and embed; only the word differs. */
function waitLogger(log: (line: string) => void, what: string, host: string) {
  return (attempt: number, waited: number) => {
    if (attempt === 1) log(`Waiting for the ${what} at ${host}…`);
    else if (waited % 5000 < 1100) log(`  …still waiting (${Math.round(waited / 1000)}s)`);
  };
}

/** The hint for "nothing was listening", with the protocol from the config added. */
function unreachableHintFor(cfg: AppConfig, purpose: 'chat' | 'embed'): string | undefined {
  const choice = protocolChoice(purpose === 'chat' ? cfg.chat.protocol : (cfg.embed?.protocol ?? 'auto'));
  return unreachableHint(choice === 'auto' ? null : choice);
}

async function waitForServer(
  host: string,
  timeoutMs: number,
  /**
   * What the config says. With `auto` we genuinely do not know and the hint
   * stays general; if it says `openai`, then "start `ollama serve`" is nonsense
   * and it sends the administrator to a program he is not running and a
   * document that is not about his setup. That hint also goes through
   * untranslated to *every* visitor.
   */
  chosen: Protocol | 'auto',
  onRetry?: (attempt: number, waitedMs: number) => void,
): Promise<{ protocol: Protocol; version: string | null }> {
  // A protocol set in the config is not detected: against an Ollama with
  // `"protocol": "openai"` detection said "ollama" (it serves both), the log
  // said "Connected to Ollama" while every request went to `/v1`, and every
  // attempt cost an `/api/version` for nothing. Only its own endpoint is asked.
  const askOnce = chosen === 'auto'
    ? () => detectServer(host)
    : chosen === 'ollama'
      ? async () => ({ protocol: 'ollama' as const, version: await ollama.version(host) })
      : async () => { await openai.listModels(host); return { protocol: 'openai' as const, version: null }; };
  const deadline = Date.now() + timeoutMs;
  const started = Date.now();
  let attempt = 0;
  let last: ModelError | null = null;

  while (Date.now() <= deadline) {
    attempt += 1;
    try {
      return await askOnce();
    } catch (err) {
      last = err as ModelError;
      if (Date.now() >= deadline) break;
      onRetry?.(attempt, Date.now() - started);
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  throw last ?? new ModelError(`${host} did not respond within ${timeoutMs} ms.`,
    unreachableHint(chosen === 'auto' ? null : chosen));
}

/**
 * Looks up the protocol and (if needed) the model name, and writes them back
 * into the config. After that `cfg.chat.model` can be read in sync everywhere —
 * the indexer hangs that name under `pages.embed_model`, and that has to be one
 * fixed value.
 */
const resolved = new WeakSet<object>();
const resolving = new WeakMap<object, Promise<Protocol>>();

async function resolveEndpoint(
  endpoint: ChatEndpoint | EmbedEndpoint,
  purpose: 'chat' | 'embed',
  log: (line: string) => void,
  /** Shares one model list per host across the endpoints of one connect. */
  memo: ModelMemo = new Map(),
): Promise<Protocol> {
  if (resolved.has(endpoint)) return endpoint.protocol as Protocol;

  if (endpoint.protocol === 'auto') {
    endpoint.protocol = await detectProtocol(endpoint.host);
    log(`${purpose}: ${endpoint.protocol === 'ollama' ? 'Ollama' : 'OpenAI-compatible'} at ${endpoint.host}.`);
  }
  const protocol = endpoint.protocol as Protocol;
  const models = await availableModels(endpoint.host, protocol, memo);
  const names = models.map((m) => m.name);
  if (!endpoint.model.trim()) {
    endpoint.model = pickModel(endpoint.host, protocol, names, purpose, log);
  } else {
    checkModel(endpoint.host, protocol, names, endpoint.model, purpose);
  }
  // Establish the capability right away, from the same list. `chatStream` did
  // that with its own `/api/tags` request that *also* remembered its failure;
  // that information is already available here and is guaranteed to have been
  // fetched before the first question. If the list cannot be fetched,
  // `resolveEndpoint()` fails and `chatStream` does not get through anyway —
  // so there is no silent fallback to `false`.
  if (purpose === 'chat' && protocol === 'ollama') {
    const found = findModel(models, endpoint.model);
    // An `/api/tags` without capabilities (older Ollama) is "unknown", not
    // "cannot think": `/api/show` knows. Once per endpoint, like the rest of
    // this function; a failure fails the resolve, so it is retried rather
    // than silently remembered as `false`.
    const capabilities = found?.capabilities
      ?? (found ? await ollama.showCapabilities(endpoint.host, found.name) : []);
    thinkingPerEndpoint.set(endpoint as ChatEndpoint, capabilities.includes('thinking'));
  }
  // Once per endpoint. Without this, every question and every embed batch costs
  // two extra requests to the model server to establish something that does not
  // change for as long as the process runs.
  resolved.add(endpoint);
  return protocol;
}

/**
 * `connect()` does this at startup with proper terminal lines. But the indexer
 * and search must work *without* it too — the tests run the indexer directly —
 * so here it falls back to discovering on the spot. It does not happen
 * silently: a guessed model is exactly the kind of choice you want to see.
 */
async function ensureEndpoint(
  endpoint: ChatEndpoint | EmbedEndpoint,
  purpose: 'chat' | 'embed',
): Promise<Protocol> {
  const pending = resolving.get(endpoint);
  if (pending) return pending;
  const work = resolveEndpoint(endpoint, purpose, (line) => {
    // No `resolved.has()` guard: that is only set *after* all the log lines, so
    // it never suppressed anything. The memoization above already makes sure
    // this runs once per endpoint.
    console.warn(`  ℹ️  ${line}`);
  }).finally(() => resolving.delete(endpoint));
  resolving.set(endpoint, work);
  return work;
}

/* ---------------- embeddings ---------------- */

/** Does this installation run with vectors, or on keywords only? */
export function hasEmbedProvider(cfg: AppConfig): boolean {
  return cfg.embed !== null;
}

/**
 * The model name under which vectors are written away. `null` if there is no
 * embed endpoint; the indexer and search hang on this.
 */
export function embedModelName(cfg: AppConfig): string | null {
  return cfg.embed ? cfg.embed.model : null;
}

export async function resolveEmbedModel(cfg: AppConfig): Promise<string> {
  if (!cfg.embed) return '';
  await ensureEndpoint(cfg.embed, 'embed');
  return cfg.embed.model;
}

/**
 * Per embed endpoint object, not per config object: `mcp.ts` searches with a
 * copy of the config (`{ ...cfg, search }`) for its own `topK`, and keyed on
 * the copy its question embeddings got a queue of their own — past the
 * document batches' slots and past their priority. A copy shares `cfg.embed`.
 */
const embedQueues = new WeakMap<object, WorkQueue>();
/** Per host, not per config: two configs on one server share its queue there. */
const embedLines = new Map<string, HostLine>();
function embedLine(host: string): HostLine {
  let line = embedLines.get(host);
  if (!line) { line = new HostLine(); embedLines.set(host, line); }
  return line;
}

export async function embed(cfg: AppConfig, input: string[], signal?: AbortSignal, priority = 0): Promise<Float32Array[]> {
  signal?.throwIfAborted();
  if (!input.length) return [];
  const ep = cfg.embed;
  if (!ep) {
    throw new ModelError(
      'There is no embed endpoint configured, so no vectors can be made.',
      'Put an "embed" section in the config, or accept that search runs on keywords only.',
    );
  }
  const protocol = await ensureEndpoint(ep, 'embed');
  let queue = embedQueues.get(ep);
  if (!queue) {
    queue = new WorkQueue(cfg.server.embedConcurrency, cfg.server.maxQueuedRequests);
    embedQueues.set(ep, queue);
  }
  const bytes = await queue.run(async () => {
    // The deadline measures whether the host makes progress, not how long
    // this request queued behind our others there; see `HostLine`.
    const turn = embedLine(ep.host).enter();
    let answered = false;
    try {
      const body = await (protocol === 'ollama'
        ? ollama.embedBytes(ep.host, ep.model, input, ep.keepAlive, signal, turn)
        : openai.embedBytes(ep.host, ep.model, input, signal, turn));
      answered = true;
      return body;
    } catch (err) {
      answered = err instanceof ModelOutputError || (err instanceof ModelError && err.status !== null);
      throw err;
    } finally {
      turn.leave(answered);
    }
  }, signal, priority);
  // Parsed after the slot is free, so the server can start on the next batch
  // meanwhile. Document batches may go to the extraction pool (`runJob`
  // decides), where they jump the extraction jobs; a question stays on this
  // thread — it is one vector. See `embed-parse.ts`.
  const job = { kind: 'embeddings' as const, format: protocol, bytes, count: input.length };
  return priority > 0 ? runJob(job, signal) : embeddingsFromBytes(protocol, bytes, input.length);
}

/* ---------------- chatting ---------------- */

/**
 * Whether the chat model can think. Sending `think: false` blindly is not
 * possible: a model *without* that capability answers with HTTP 400.
 *
 * It is determined in `resolveEndpoint()`, from the same `/api/tags` response
 * that is fetched there anyway. It used to sit here as its own memoized
 * request, and that memoized the *failure* too: one slow `/api/tags` (Ollama
 * reads the manifests of every installed model for it, and `get()` gives up
 * after 5 s) set this to `false` permanently for the rest of the process. A
 * thinking model then delivered only reasoning and no `content` on *every*
 * question.
 */
const thinkingPerEndpoint = new WeakMap<ChatEndpoint, boolean>();

/**
 * Gemma-like chat templates do not know a system role and refuse the whole
 * request with HTTP 400 from the Jinja template. From the outside that is not
 * recognizable by anything other than that 400, so: try once, and on a 400 fold
 * the system text into the first user turn and do it again. The 400 falls
 * before the first token, so at that moment nothing has been streamed yet.
 *
 * Per endpoint, like `thinkingPerEndpoint`. It was one process-wide flag, so a
 * single 400 from one model also folded the system prompt for every other
 * config in the process — a second app instance, a test, a reconfigured
 * endpoint.
 */
const foldSystemPerEndpoint = new WeakMap<ChatEndpoint, boolean>();

/**
 * Whether to send `chat_template_kwargs: { enable_thinking: false }`.
 *
 * Ollama gets `think: false`; the OpenAI side had nothing, so a Qwen3-style
 * model on vLLM or llama.cpp with reasoning on by default thought first and
 * answered later. Measured on llama.cpp with Qwen3.6 in page mode: 1475
 * reasoning deltas, 57 s of an empty page, then `finish_reason: length` and no
 * answer at all. With `reasoning_format: none` it was worse — the template
 * opens `<think>` inside the prompt, so the reasoning streamed onto the page
 * as if it were the answer, and no filter can tell that apart in time.
 *
 * The kwarg is what vLLM and llama.cpp pass to the Jinja template, and a
 * template that does not know `enable_thinking` ignores it. A server that
 * refuses unknown fields (OpenAI itself: "Unrecognized request argument")
 * answers with a 4xx before the first token; then it is dropped for this
 * endpoint and the question goes out again without it. Absent = still on.
 */
const thinkingOffPerEndpoint = new WeakMap<ChatEndpoint, boolean>();

export function looksLikeKwargsError(err: unknown): boolean {
  if (!(err instanceof ModelError) || (err.status !== 400 && err.status !== 422)) return false;
  // The server's own words only: an HTTP error from `open()` always carries
  // `detail`, while the message also carries the host.
  const said = err.detail ?? err.message;
  // The field has to be named. A bare "unrecognized" or "not permitted" also
  // matched "unrecognized model" or a refused `max_tokens`: the question was
  // asked twice for nothing, and the endpoint lost `thinkingOff` for good
  // with a warning that blamed the kwarg. OpenAI ("Unrecognized request
  // argument supplied: chat_template_kwargs") and vLLM's pydantic
  // (`extra_forbidden`, "Extra inputs are not permitted", with the field in
  // `loc`) both name it.
  if (!/chat_template_kwargs|enable_thinking/i.test(said)) return false;
  return /unrecognized|unknown|unexpected|unsupported|not (supported|permitted|allowed)|extra[ _](inputs|fields|forbidden)|invalid/i
    .test(said);
}

/**
 * Does this 400 say the template refuses a system role? Matched against the
 * server's own words (`detail`), never the message: that starts with the host,
 * and `/system/` against `http://ai-system:8000/…` folded the system prompt for
 * good on any 400 — a too-large `max_tokens`, a bad model name — and asked
 * again for nothing. "system" also has to sit next to role or template
 * wording: "System role not supported" (Gemma), "system message is not
 * allowed", "roles must alternate" without "system" stays unfolded.
 */
export function looksLikeSystemRoleError(err: unknown): boolean {
  if (!(err instanceof ModelError) || err.status !== 400) return false;
  // An HTTP error from `open()` always carries `detail`; the message adds the host.
  const said = err.detail ?? err.message;
  return /\bsystem\b\W{0,3}(?:\w+\W{1,3}){0,3}?(?:role|message|prompt|turn|template)s?\b|\b(?:role|template)s?\b\W{1,3}(?:\w+\W{1,3}){0,3}?["'`]?system\b/i
    .test(said);
}

export async function* chatStream(
  cfg: AppConfig,
  messages: ChatMessage[],
  signal?: AbortSignal,
): AsyncGenerator<string> {
  const ep = cfg.chat;
  const protocol = await ensureEndpoint(ep, 'chat');
  const slot: StreamSlot = { promptTokens: null, reason: null };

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
          thinking: thinkingPerEndpoint.get(ep) ?? false,
          firstTokenMs: ep.firstTokenTimeoutMs,
        },
        messages,
        slot,
        signal,
      );
    } else {
      // Each retry below happens on a 4xx, which falls before the first token:
      // nothing has been streamed yet. Each one flips a flag for good, so this
      // runs at most three times.
      for (;;) {
        const options = {
          host: ep.host,
          model: ep.model,
          temperature: ep.temperature,
          maxTokens: ep.maxTokens,
          foldSystem: ep.foldSystemPrompt || (foldSystemPerEndpoint.get(ep) ?? false),
          firstTokenMs: ep.firstTokenTimeoutMs,
          thinkingOff: thinkingOffPerEndpoint.get(ep) ?? true,
        };
        try {
          yield* openai.chatStream(options, messages, slot, signal);
          break;
        } catch (err) {
          if ((slot.contentChars ?? 0) > 0) throw err;
          if (options.thinkingOff && looksLikeKwargsError(err)) {
            thinkingOffPerEndpoint.set(ep, false);
            console.warn(
              `  ⚠️  ${ep.host} refuses "chat_template_kwargs"; from now on reasoning is not switched off per ` +
                'request. If the model reasons, switch it off on the server.',
            );
          } else if (!options.foldSystem && looksLikeSystemRoleError(err)) {
            foldSystemPerEndpoint.set(ep, true);
            console.warn(
              `  ⚠️  ${ep.model} refuses a separate system role; from now on the system text goes along in the ` +
                'first user turn. Set "chat.foldSystemPrompt": true to skip this attempt.',
            );
          } else {
            throw err;
          }
        }
      }
    }
  } finally {
    warnAboutContext(slot, ep.numCtx, protocol);
  }
  const failed = finishError(slot, ep.maxTokens);
  if (failed) throw failed;
}

/**
 * May a question start loading the chat model? Only on Ollama, which unloads a
 * model after `keepAlive`; an OpenAI-compatible server keeps its model loaded
 * and has no load-only request.
 */
export function shouldPreload(ep: ChatEndpoint): boolean {
  return ep.preload && ep.protocol === 'ollama';
}

const preloading = new WeakMap<ChatEndpoint, Promise<void>>();

/**
 * Fire and forget: loads the chat model while the question is still being
 * searched, with the same `keep_alive` and `num_ctx` as the answer (otherwise
 * Ollama reloads it anyway). One at a time per endpoint. Errors are swallowed
 * and never touch the online status: this is an optimization, and the answer
 * itself will report a real problem.
 */
export function preloadChat(cfg: AppConfig): Promise<void> {
  const ep = cfg.chat;
  if (!shouldPreload(ep)) return Promise.resolve();
  const pending = preloading.get(ep);
  if (pending) return pending;
  const work = ollama.preload(ep.host, ep.model, ep.keepAlive, ep.numCtx, ep.firstTokenTimeoutMs)
    .catch(() => {})
    .finally(() => preloading.delete(ep));
  preloading.set(ep, work);
  return work;
}

/**
 * Does the chat (or embed) server answer at all right now? A cheap GET, for
 * deciding whether a timed-out request means an outage or only a slow model.
 * Per kind of call: a timed-out embed request asked the *chat* host, so an
 * embed host on another machine that hung never put the app offline while
 * chat was healthy. Never rejects.
 */
export async function serverAnswers(cfg: AppConfig, kind: 'chat' | 'embed' = 'chat'): Promise<boolean> {
  const ep = kind === 'embed' && cfg.embed ? cfg.embed : cfg.chat;
  try {
    if (ep.protocol === 'openai') await openai.listModels(ep.host);
    else if (ep.protocol === 'ollama') await ollama.version(ep.host);
    else await detectServer(ep.host);
    return true;
  } catch {
    return false;
  }
}

/** `serverAnswers` for the chat host. */
export function chatServerAnswers(cfg: AppConfig): Promise<boolean> {
  return serverAnswers(cfg, 'chat');
}

/* ---------------- startup ---------------- */

export interface ProviderStatus {
  ok: boolean;
  /** The chat host; this field is named this way because the frontend insists on it. */
  host: string;
  version: string | null;
  chatModel: string;
  chatProtocol: string;
  embedModel: string | null;
  embedProtocol: string | null;
  /** `hybrid` = vectors + keywords, `keyword` = BM25 only. */
  /** English, because this crosses the API boundary; the UI translates it. */
  searchMode: 'hybrid' | 'keyword';
  message: string;
  hint: string | null;
}

/**
 * The model info that three routes show. It used to be written out four times —
 * in `status()` below, in `/api/config`, in `/api/stats` and in the initial
 * object of `app.ts` — and a new field then had to be added in four places,
 * with a typecheck that only sees that if the field is mandatory.
 */
export function modelInfo(cfg: AppConfig) {
  return {
    chatModel: cfg.chat.model,
    embedModel: cfg.embed?.model ?? null,
    embedProtocol: cfg.embed?.protocol ?? null,
    searchMode: (cfg.embed ? 'hybrid' : 'keyword') as 'hybrid' | 'keyword',
  };
}

/** The initial state before the first connection attempt; `app.ts` uses the same shape. */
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
 * The connection that is made at startup: waiting for the server(s),
 * establishing protocol and model, and warming up. Does not throw — the app
 * stays usable and shows the reason in the UI.
 */
export async function connect(
  cfg: AppConfig,
  log: (line: string) => void = () => {},
  opts: { skipChat?: boolean } = {},
): Promise<ProviderStatus> {
  if (opts.skipChat) return connectEmbedOnly(cfg, log);
  try {
    const detected = await waitForServer(cfg.chat.host, cfg.chat.startupTimeoutMs, protocolChoice(cfg.chat.protocol), (attempt, waited) => {
      waitLogger(log, 'model server', cfg.chat.host)(attempt, waited);
    });
    const protocol = detected.protocol;
    // Only a cached detection comes back without a version.
    const version = protocol === 'ollama' ? (detected.version ?? await ollama.version(cfg.chat.host)) : null;
    log(
      protocol === 'ollama'
        ? `Connected to Ollama ${version} at ${cfg.chat.host}`
        : `Connected to an OpenAI-compatible server at ${cfg.chat.host}`,
    );

    const models: ModelMemo = new Map();
    await resolveEndpoint(cfg.chat, 'chat', log, models);
    if (cfg.embed) {
      await resolveEndpoint(cfg.embed, 'embed', log, models);
    } else {
      // Silently leaving this out would make the difference between "hybrid"
      // and "keyword only" invisible, and that is exactly the difference the
      // app sells.
      log('No embed endpoint: search runs on keywords *only*, not on meaning.');
    }

    if (cfg.chat.warmup) {
      log(`Loading model: ${cfg.chat.model} (answering)…`);
      await probe(cfg.chat, cfg.chat.model);
      if (cfg.embed) {
        log(`Loading model: ${cfg.embed.model} (indexing)…`);
        await embed(cfg, ['warmup']);
      }
      log('The models are warm.');
    } else {
      // Without this probe, `connect()` only checks whether the server is
      // alive. A chat model that gives a 500 on *every* question (a crashed
      // runner) passed that check with flying colors, after which the app
      // flapped between "connected" and "offline" every 15 seconds and every
      // visitor in the right window saw the bare 500.
      await probe(cfg.chat, cfg.chat.model);
    }

    return status(cfg, {
      ok: true,
      version,
      message:
        protocol === 'ollama'
          ? `Connected to Ollama ${version}`
          : `Connected to ${cfg.chat.model} at ${cfg.chat.host}`,
    });
  } catch (err) {
    // Only connection and model problems are "the model server is not there".
    // A bug in our own code should not be presented as "start `ollama serve`",
    // so we simply let that one through.
    if (!(err instanceof ModelError)) throw err;
    return status(cfg, {
      ok: false,
      message: err.message,
      // The "then start it" hint only if *nothing* was really listening. If the
      // server answered with a status, then it is running and that hint is
      // misleading.
      hint: err.hint ?? (err.status === null ? unreachableHintFor(cfg, 'chat') : undefined) ?? null,
    });
  }
}

/**
 * Indexing does not chat. If the indexing path asked for a chat connection
 * anyway, no index could be built without the answering server running — and
 * that is exactly the situation when building an image, where the chat model
 * ends up on a completely different machine later.
 */
async function connectEmbedOnly(
  cfg: AppConfig,
  log: (line: string) => void,
): Promise<ProviderStatus> {
  if (!cfg.embed) {
    return status(cfg, {
      ok: false,
      message: 'Indexing is not possible without an embed endpoint: every chunk has to get a vector.',
      hint: 'Put an "embed" section in the config.',
    });
  }
  try {
    await waitForServer(cfg.embed.host, cfg.chat.startupTimeoutMs, protocolChoice(cfg.embed.protocol), (attempt, waited) => {
      waitLogger(log, 'embed server', cfg.embed!.host)(attempt, waited);
    });
    await resolveEndpoint(cfg.embed, 'embed', log);
    log(`Embedding with ${cfg.embed.model} at ${cfg.embed.host}.`);
    await embed(cfg, ['warmup']);
    return status(cfg, { ok: true, message: `Ready to embed with ${cfg.embed.model}` });
  } catch (err) {
    if (!(err instanceof ModelError)) throw err;
    return status(cfg, {
      ok: false,
      message: err.message,
      hint: err.hint ?? (err.status === null ? unreachableHintFor(cfg, 'embed') : undefined) ?? null,
    });
  }
}

/**
 * A probe loads the model just like the first answer does, so it gets the same
 * first-token budget — and on Ollama the same `num_ctx`, or the first real
 * question reloads the model with the other window.
 */
async function probe(ep: ChatEndpoint, model: string): Promise<void> {
  if (ep.protocol === 'ollama') await ollama.chatProbe(ep.host, model, ep.keepAlive, ep.numCtx, ep.firstTokenTimeoutMs);
  else await openai.chatProbe(ep.host, model, ep.firstTokenTimeoutMs);
}
