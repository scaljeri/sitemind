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
import { ModelError, unreachableHint, warnAboutContext } from './model.js';
import * as ollama from './ollama.js';
import * as openai from './openai.js';
import { WorkQueue } from './work-queue.js';
import { IncompleteAnswerError } from './model.js';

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
  const cached = protocolCache.get(host);
  if (cached) return cached;

  const reasons: string[] = [];
  try {
    await ollama.version(host);
    protocolCache.set(host, 'ollama');
    return 'ollama';
  } catch (err) {
    reasons.push(`/api/version: ${(err as Error).message}`);
  }
  try {
    await openai.listModels(host);
    protocolCache.set(host, 'openai');
    return 'openai';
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

/** The models this server offers, in the shape the protocol gives them. */
async function availableModels(host: string, protocol: Protocol): Promise<string[]> {
  return protocol === 'ollama'
    ? (await ollama.listModels(host)).map((m) => m.name)
    : openai.listModels(host);
}

/**
 * An empty model name = figure it out yourself. With vLLM that is unambiguous
 * (one server, one model); with Ollama there are usually several and "the
 * first" is a guess. We *do* make that guess — that is what the user asked for
 * — but never silently: the chosen name and the list it was chosen from go into
 * the terminal. A wrongly guessed embed model produces usable-looking vectors
 * that mean nothing, after all, and that costs a full reindex.
 */
async function pickModel(
  host: string,
  protocol: Protocol,
  purpose: 'chat' | 'embed',
  log: (line: string) => void,
): Promise<string> {
  const models = await availableModels(host, protocol);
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
async function checkModel(
  host: string,
  protocol: Protocol,
  model: string,
  purpose: 'chat' | 'embed',
): Promise<void> {
  const available = await availableModels(host, protocol);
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
): Promise<Protocol> {
  if (resolved.has(endpoint)) return endpoint.protocol as Protocol;

  if (endpoint.protocol === 'auto') {
    endpoint.protocol = await detectProtocol(endpoint.host);
    log(`${purpose}: ${endpoint.protocol === 'ollama' ? 'Ollama' : 'OpenAI-compatible'} at ${endpoint.host}.`);
  }
  const protocol = endpoint.protocol as Protocol;
  if (!endpoint.model.trim()) {
    endpoint.model = await pickModel(endpoint.host, protocol, purpose, log);
  } else {
    await checkModel(endpoint.host, protocol, endpoint.model, purpose);
  }
  // Establish the capability right away, from the same source. `chatStream` did
  // that with its own `/api/tags` request that *also* remembered its failure;
  // that information is already available here and is guaranteed to have been
  // fetched before the first question. If `resolveEndpoint()` fails, then
  // `chatStream` will not get through anyway — which means the silent fallback
  // to `false` no longer exists.
  if (purpose === 'chat' && protocol === 'ollama') {
    try {
      const models = await ollama.listModels(endpoint.host);
      const found = models.find(
        (m) => m.name === endpoint.model || m.name.split(':')[0] === endpoint.model.split(':')[0],
      );
      thinkingPerEndpoint.set(endpoint as ChatEndpoint, found?.capabilities.includes('thinking') ?? false);
    } catch {
      // Better to send nothing along than to risk an HTTP 400.
      thinkingPerEndpoint.set(endpoint as ChatEndpoint, false);
    }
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

const embedQueues = new WeakMap<AppConfig, WorkQueue>();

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
  let queue = embedQueues.get(cfg);
  if (!queue) {
    queue = new WorkQueue(cfg.server.embedConcurrency, cfg.server.maxQueuedRequests);
    embedQueues.set(cfg, queue);
  }
  return queue.run(() => protocol === 'ollama'
    ? ollama.embed(ep.host, ep.model, input, ep.keepAlive, signal)
    : openai.embed(ep.host, ep.model, input, signal), signal, priority);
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
 */
let foldSystem = false;

export function looksLikeSystemRoleError(err: unknown): boolean {
  if (!(err instanceof ModelError) || err.status !== 400) return false;
  return /system/i.test(err.message);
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
        },
        messages,
        slot,
        signal,
      );
    } else {
      const options = {
        host: ep.host,
        model: ep.model,
        temperature: ep.temperature,
        maxTokens: ep.maxTokens,
        foldSystem: ep.foldSystemPrompt || foldSystem,
      };
      try {
        yield* openai.chatStream(options, messages, slot, signal);
      } catch (err) {
        if (!options.foldSystem && looksLikeSystemRoleError(err)) {
          foldSystem = true;
          console.warn(
            `  ⚠️  ${ep.model} refuses a separate system role; from now on the system text goes along in the ` +
              'first user turn. Set "chat.foldSystemPrompt": true to skip this attempt.',
          );
          yield* openai.chatStream({ ...options, foldSystem: true }, messages, slot, signal);
        } else {
          throw err;
        }
      }
    }
  } finally {
    warnAboutContext(slot, ep.numCtx, protocol);
  }
  if (slot.reason !== 'stop') throw new IncompleteAnswerError(slot.reason ?? 'missing completion');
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
    const protocol = await waitForServer(cfg.chat.host, cfg.chat.startupTimeoutMs, protocolChoice(cfg.chat.protocol), (attempt, waited) => {
      waitLogger(log, 'model server', cfg.chat.host)(attempt, waited);
    });
    const version = protocol === 'ollama' ? await ollama.version(cfg.chat.host) : null;
    log(
      protocol === 'ollama'
        ? `Connected to Ollama ${version} at ${cfg.chat.host}`
        : `Connected to an OpenAI-compatible server at ${cfg.chat.host}`,
    );

    await resolveEndpoint(cfg.chat, 'chat', log);
    if (cfg.embed) {
      await resolveEndpoint(cfg.embed, 'embed', log);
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

async function probe(ep: ChatEndpoint, model: string): Promise<void> {
  if (ep.protocol === 'ollama') await ollama.chatProbe(ep.host, model, ep.keepAlive);
  else await openai.chatProbe(ep.host, model);
}
