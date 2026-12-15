/**
 * What a request means, independent of Fastify.
 *
 * All of this used to sit in the closure of `createApp`, and that left no way
 * at all to test a single decision: every test had to start a whole app, open a
 * store and run a search worker. The most expensive cases below — which error
 * may and may not reach the browser, when an upload gets a 429, when a source
 * filter means "everything" — were therefore pinned down nowhere.
 *
 * Everything here is pure: input in, result out, no `req`, no `reply`, no
 * store. The Fastify side in `app.ts` has become wiring because of it.
 */
import { timingSafeEqual } from 'node:crypto';
import { ExtractionError } from './extract.js';
import { QueueFullError } from './work-queue.js';
import { IDLE_TIMEOUT_MS, IncompleteAnswerError, LocalModelError, ModelError, ModelOutputError, ReasoningBudgetError, ReasoningOnlyError } from './model.js';
import { ContextBudgetError, isAnswerLanguage } from './answer.js';
import type { Source } from './config.js';
import { StoreWriterError, storageFailureReason } from './storage-error.js';
import { CLOSE_BUDGET_MS } from './shutdown.js';

/** A question of megabytes has no business going unfiltered into the embedding and the prompt. */
export const MAX_QUESTION_CHARS = 1000;

/**
 * How long we wait for an SSE consumer that does not read. Without this limit
 * one such consumer keeps an answer slot occupied until the OS gives up on the
 * TCP connection, and that takes hours.
 */
export const SSE_WRITE_TIMEOUT_MS = 30_000;

/**
 * A message meant for the visitor.
 *
 * The text is **English**, because the API is English — see the language
 * boundary in `CLAUDE.md`. But the visitor reads the site in their own
 * language, and an English error line under a Spanish interface is exactly the
 * kind of half translation the rest of this project guards against. That is why
 * every message carries a `code`: the UI looks it up in `i18n.js` and falls
 * back to the English text if it does not know it. That keeps the API readable
 * on its own and the site multilingual.
 *
 * `values` fills the placeholders of the translated variant; without it a
 * translation could not name the number of characters. (The name stays as it
 * is: it is a JSON field the frontend reads.)
 */
export class AppError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly values: Record<string, string | number> = {},
  ) {
    super(message);
  }
}

/**
 * Truncating what is too long was something the app did silently: a question of
 * 1500 characters was answered as the first 1000, and the visitor only saw an
 * answer to half a question. Now too long is an error, and it says how much fits.
 */
export class QuestionTooLong extends AppError {
  constructor(length: number, max = MAX_QUESTION_CHARS) {
    super('error.toolong', `Your question is ${length} characters; ${max} is the maximum.`, { n: length, max });
  }
}

/** Fastify turns a duplicate `?q=` into an array; then the first one counts. */
function first(raw: unknown): unknown {
  return Array.isArray(raw) ? raw[0] : raw;
}

/**
 * The question from `?q=`. Counting happens on code points and not on
 * `.length`, otherwise an emoji counts for two and the limit is a different one
 * per language.
 */
export function readQuestion(raw: unknown, max = MAX_QUESTION_CHARS): string {
  const value = first(raw);
  if (typeof value !== 'string') return '';
  const characters = [...value.trim()];
  if (characters.length > max) throw new QuestionTooLong(characters.length, max);
  return characters.join('');
}

/**
 * The source choice from `?sources=a,b`. If it is absent it means everything —
 * and that is deliberately not the same as an empty list. An id that does not
 * (or no longer does) exist we drop instead of returning zero results for it:
 * sources come and go, shared links stay.
 */
export { readSourceFilter } from './authz.js';

/**
 * The language the answer has to be written in, from `?lang=`. An unknown code
 * we ignore instead of passing it on: that would put foreign text into the
 * system prompt, and that text comes from outside.
 */
export function readLanguage(raw: unknown): string | undefined {
  const value = first(raw);
  return isAnswerLanguage(value) ? value : undefined;
}

/** The token from an `Authorization` header, or `null` if it does not look like one. */
export function bearerToken(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const match = /^Bearer\s+(.+)$/i.exec(raw.trim());
  return match ? match[1]!.trim() : null;
}

/**
 * Compares in constant time. Without this the response time gives away how many
 * characters of the token are correct.
 *
 * One implementation for the write token and the MCP token alike: those were
 * written out separately, and two copies of one line drift apart.
 */
export function tokenMatches(provided: string | null, expected: string | null): boolean {
  if (!expected || provided === null) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  // `timingSafeEqual` requires equal lengths; that comparison itself only leaks
  // the length, and the length is not a secret.
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Short: is this request authorized with this token? */
export function authorized(authorization: unknown, expected: string | null): boolean {
  return tokenMatches(bearerToken(authorization), expected);
}

/**
 * The routed path of a request, without its query string.
 *
 * Never compare against `req.url` for this: that one carries the query string,
 * while Fastify still routes the request. `POST /mcp?x=1` therefore compared
 * unequal to `/mcp` and walked straight past the token check, leaving the whole
 * index readable without credentials.
 */
export function routePath(req: { routeOptions?: { url?: string } }): string {
  return req.routeOptions?.url ?? '';
}

/** Is this one of the machine-facing upload routes? */
export function uploadRoute(req: { routeOptions?: { url?: string } }): boolean {
  return routePath(req).startsWith('/api/upload');
}

/**
 * What a `content-length` announces, for the admission counter.
 *
 * A lying value is no objection — `bodyLimit` stays the hard limit per request.
 * An *absent* one is, though: `transfer-encoding: chunked` announces nothing,
 * so returning zero admitted an unbounded number of full-size bodies at once
 * and defeated the very counter this feeds. A body of unknown size therefore
 * costs the worst case. Callers that know there is no body at all must not ask.
 */
export function announcedBytes(raw: unknown, whenUnknown = 0): number {
  const n = Number(raw ?? NaN);
  return Number.isFinite(n) && n > 0 ? n : whenUnknown;
}

/**
 * May this request come in?
 *
 * The queue limits the work, not the payload: a 429 only landed after Fastify
 * had buffered and parsed the whole body. With four concurrent uploads plus
 * sixteen waiting, twenty requests of `maxUploadBytes` could sit in the app at
 * the same time.
 *
 * `inflight > 0` is the escape hatch: a single request that is already too big
 * on its own must not get stranded here, because then the app would never
 * accept anything again. `bodyLimit` rejects that request, not this counter.
 */
export function mayAdmit(inflight: number, bytes: number, max: number): boolean {
  return !(inflight + bytes > max && inflight > 0);
}

/** One SSE message on the wire. */
export function sseFrame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

/** A heartbeat: a comment, not a message, so no `event:`. */
export function sseComment(text: string): string {
  return `: ${text}\n\n`;
}

export interface ClientError {
  message: string;
  code?: string;
  values?: Record<string, string | number>;
  /** True or false: this was unexpected and belongs in the server log. */
  intern: boolean;
}

/**
 * What an error is allowed to tell the visitor.
 *
 * Everything we do not recognize becomes one fixed sentence. The text of a
 * `TypeError` or of SQLite names paths, table names and sometimes a piece of a
 * query, and that is exactly the kind of detail you do not hand to the
 * internet. The alternative — showing the message after all — is only useful to
 * whoever runs the app, and they read the log.
 *
 * A `ModelError` has no code: those messages name hosts and commands
 * ("start `ollama serve`") and are for whoever runs the app, not for whoever
 * visits it. Translating them would make the next step unrecognizable.
 */
export function describeError(err: unknown): ClientError {
  if (err instanceof ExtractionError) return { message: err.message, intern: false };
  // Before `IncompleteAnswerError`, which it extends: its next step names
  // config keys, and the translated generic sentence would hide them.
  if (err instanceof ReasoningBudgetError || err instanceof ReasoningOnlyError) return { message: err.message, intern: false };
  if (err instanceof QueueFullError || err instanceof IncompleteAnswerError || err instanceof ContextBudgetError) {
    return { message: err.message, code: err.code, intern: false };
  }
  if (err instanceof ModelError) {
    return { message: err.hint ? `${err.message} — ${err.hint}` : err.message, intern: false };
  }
  if (err instanceof AppError) {
    return { message: err.message, code: err.code, values: err.values, intern: false };
  }
  // A full disk, a lock held past the busy timeout, a dead writer: no bug,
  // and each has a next step for whoever pushes. No `code`, like a
  // `ModelError`: the text is for whoever runs the app. The SQLite ones still
  // go to the log (`intern`), with the real error; the writer logs its own.
  const storage = storageFailureReason(err);
  if (storage) return { message: storage, intern: !(err instanceof StoreWriterError) };
  return {
    message: 'Something went wrong internally. The details are in the app\'s server log.',
    code: 'error.internal',
    intern: true,
  };
}

/**
 * Does this error count as an outage of the model server?
 *
 * Four times no. An error from a request that began before the current
 * connection proves nothing: a question that ran into its deadline after 120 s
 * while the reconnect at t=15 s had already succeeded would otherwise still put
 * the app offline for everyone — on the grounds of an error that was 105
 * seconds old. If the status is already not-ok, there is nothing to report. If
 * it is not a `ModelError`, it does not come from the model server. And if that
 * server answered with a 4xx, then it is running and the request is at fault.
 *
 * A `ModelOutputError` is the fifth no: the server answered with a body that
 * does not fit (a vector count or a dimension that is off). It carries no
 * status, and that made it look exactly like a refused connection — one item
 * with a dimension mismatch put the app offline for every visitor. A
 * `LocalModelError` is the sixth: the answer was lost on our side.
 */
export function countsAsOutage(
  err: unknown,
  generation: number,
  currentGeneration: number,
  statusIsOk: boolean,
): err is ModelError {
  if (generation !== currentGeneration) return false;
  if (!statusIsOk || !(err instanceof ModelError)) return false;
  if (err instanceof ModelOutputError || err instanceof LocalModelError) return false;
  return err.status === null || err.status >= 500;
}

/**
 * How recently the model server must have delivered a token for a timeout
 * elsewhere to count as "slow", not "gone". The idle limit of a stream: a
 * server that produced something within it is demonstrably running.
 */
export const RECENT_PROGRESS_MS = IDLE_TIMEOUT_MS;

/**
 * What an error means for the online status: `outage` marks the app offline,
 * `none` leaves it alone, `check` asks the caller to see whether the server
 * still answers (a cheap GET) before deciding with `outageAfterCheck`.
 *
 * A timeout is not proof of an outage. On a CPU a long prompt takes minutes to
 * its first token, and while that answer ran into its budget another visitor's
 * answer was streaming fine — yet the null status put the app offline for
 * everybody. So a timeout only counts once the server has shown no progress
 * recently *and* does not answer a probe either. A refused connection or a 5xx
 * stays an outage straight away.
 */
export type OutageVerdict = 'outage' | 'none' | 'check';
export function outageVerdict(
  err: unknown,
  generation: number,
  currentGeneration: number,
  statusIsOk: boolean,
  msSinceProgress: number | null,
): OutageVerdict {
  if (!countsAsOutage(err, generation, currentGeneration, statusIsOk)) return 'none';
  if (!err.timedOut) return 'outage';
  if (msSinceProgress !== null && msSinceProgress < RECENT_PROGRESS_MS) return 'none';
  return 'check';
}

/**
 * The second half of a `check`: only if the server does not answer, and the
 * connection it failed on is still the current one and still counted as ok.
 * The generation is compared again because the probe takes time, during which a
 * reconnect may already have happened.
 */
export function outageAfterCheck(
  serverAnswers: boolean,
  generation: number,
  currentGeneration: number,
  statusIsOk: boolean,
): boolean {
  return !serverAnswers && generation === currentGeneration && statusIsOk;
}

/** Age of the index in human language; minutes are precise enough here. */
export function ageLabel(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} hr` : `${Math.round(hours / 24)} days`;
}

/**
 * "The index is empty" is a dead end. This text names the source you push to
 * first and the command that does it.
 */
export function emptyIndexHint(
  sources: readonly Source[],
  pagesPerSource: (id: string) => number,
  hasToken: boolean,
): string {
  const empty = sources.filter((s) => pagesPerSource(s.id) === 0).map((s) => s.id);
  const source = empty[0] ?? sources[0]?.id ?? '<source>';
  return (
    'There is nothing in the index yet. The app does not fetch any content itself; content is offered ' +
    'through POST /api/upload/<source>. ' +
    (empty.length ? `Still empty: ${empty.join(', ')}. ` : '') +
    `For example: node scripts/upload.js --source ${source} ./export` +
    (hasToken ? '' : ' — and set SITEMIND_ACCESS_TOKEN first, otherwise those routes do not exist.')
  );
}

/**
 * Without FTS5 the search function is missing its keyword half. That is
 * survivable, but the user deserves to know whý exact terms work less well.
 */
export function ftsWarning(hasFts: boolean, nodeVersion: string): string | null {
  if (hasFts) return null;
  return (
    `  ⚠️  This Node (${nodeVersion}) has no FTS5 in its built-in SQLite.\n` +
    '      Search therefore runs vector-only: paraphrases work, exact terms\n' +
    '      (error codes, API names) carry less weight.\n' +
    '      A newer Node solves this; check with:\n' +
    `      node -e "new (require('node:sqlite').DatabaseSync)(':memory:').exec('CREATE VIRTUAL TABLE t USING fts5(x)')"\n`
  );
}

/**
 * A port number from the environment. Empty is "not set"; nonsense is an error
 * and not a fallback to the default — silently putting everything on one port
 * while you asked for a second one is exactly the kind of half protection you
 * only find out about once somebody has already found it.
 */
export function readPort(raw: string | undefined, name: string): number | null {
  if (raw === undefined || raw.trim() === '') return null;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${name} must be a port number (1-65535), not "${raw}".`);
  }
  return port;
}

/** The startup line of the second port: which routes actually live there? */
export function machineBanner(
  host: string,
  port: number,
  hasUploadToken: boolean,
  hasMcpToken: boolean,
): string {
  const what = [hasUploadToken ? '/api/upload' : null, hasMcpToken ? '/mcp' : null].filter(Boolean);
  return what.length
    ? `  machine-facing side (${what.join(', ')}) → ${displayUrl(host, port)}`
    : `  machine-facing side → ${displayUrl(host, port)} (empty: no SITEMIND_ACCESS_TOKEN and no SITEMIND_MCP_TOKEN)`;
}

/**
 * The address to print, not the address to bind. A wildcard such as `0.0.0.0`
 * means "every interface", and a browser cannot open it (Safari refuses it
 * outright), so the banner shows `localhost` instead.
 */
export function displayUrl(host: string, port: number): string {
  const wildcard = ['', '0.0.0.0', '::', '[::]', '::0'].includes(host.trim());
  const shown = wildcard ? 'localhost' : host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `http://${shown}:${port}`;
}

/**
 * May closing the response socket abort the work behind it?
 *
 * No as soon as the response has been written in full: then closing is the
 * normal ending. Yes if something was still on its way — then the visitor hung
 * up, and there is no point in embedding, indexing or occupying a queue slot.
 */
export function abortOnClose(writableFinished: boolean): boolean {
  return !writableFinished;
}

/**
 * What has to happen to a slow SSE consumer after `write()` returned false.
 *
 * Waiting for `drain` with only the close signal meant: waiting until the OS
 * gives up on the TCP connection. A consumer that does not read (a sleeping
 * mobile tab, a proxy that hangs, TCP zero-window) kept one of the two answer
 * slots occupied for hours that way, and the heartbeat did not even notice
 * because it skips the write as soon as `writableNeedDrain` is set. A client
 * that does not read cannot be told apart from a dead connection, so treat it
 * as one.
 */
export type SseAction = 'continue' | 'wait';
export function sseAfterWrite(written: boolean): SseAction {
  return written ? 'continue' : 'wait';
}

/**
 * Merges the tokens of one tick into one SSE frame.
 *
 * Every token was its own `token` event: a frame of ~40 bytes of overhead
 * around a token of four, JSON-encoded, chunk-framed and parsed again by the
 * browser — two hundred times for a burst that one read of the model stream
 * delivered at once. Tokens pushed within one tick now leave as one frame on
 * the next. (Corking the socket instead does not help: Node already batches
 * the writes of one tick into one `writev`, and a corked chunked response
 * measured 205 socket writes for 200 tokens against 3 without.)
 *
 * Backpressure stays intact: while a frame waits for `drain`, `push` waits
 * too, so the model stream is not read any faster than the visitor reads,
 * and the 30 s drain deadline of the writer still ends a consumer that does
 * not read. A failed write rejects the next `push` or `flush` instead of
 * becoming an unhandled rejection, which would end the process.
 */
export function tokenCoalescer(
  write: (text: string) => Promise<void>,
  schedule: (fn: () => void) => void = process.nextTick,
): { push: (text: string) => Promise<void>; flush: () => Promise<void> } {
  let pending = '';
  let scheduled = false;
  let blocked: Promise<void> | null = null;
  let failure: { err: unknown } | null = null;

  const writeNow = (): Promise<void> => {
    const text = pending;
    pending = '';
    const written = write(text);
    const tracked: Promise<void> = written.then(
      () => { if (blocked === tracked) blocked = null; },
      (err) => { failure = { err }; if (blocked === tracked) blocked = null; },
    );
    blocked = tracked;
    return written;
  };

  const push = async (text: string): Promise<void> => {
    while (blocked) await blocked;
    if (failure) throw failure.err;
    pending += text;
    if (scheduled) return;
    scheduled = true;
    schedule(() => {
      // An explicit `flush` may already have taken these.
      if (!scheduled) return;
      scheduled = false;
      if (pending && !failure) void writeNow().catch(() => {});
    });
  };

  const flush = async (): Promise<void> => {
    scheduled = false;
    while (blocked) await blocked;
    if (failure) throw failure.err;
    if (pending) await writeNow();
  };

  return { push, flush };
}

/** A heartbeat does not go out while the previous one has not left yet. */
export function mayHeartbeat(closed: boolean, needDrain: boolean): boolean {
  return !closed && !needDrain;
}

export interface ItemOutcome { status: string }

/**
 * The summary of an upload.
 *
 * The four statuses stand apart because otherwise the answer to "what happened
 * to my upload?" is cut in half: on a repeated run you want to see what
 * changed, not only that something changed. `queueMs` is the waiting time
 * before the first item; `totalMs` the whole request.
 */
export function uploadSummary<T extends ItemOutcome>(
  results: T[],
  times: { started: number; processingStarted: number; now: number },
): { new: number; updated: number; skipped: number; failed: number; results: T[]; timings: { queueMs: number; totalMs: number } } {
  const count = (status: string) => results.filter((r) => r.status === status).length;
  return {
    new: count('new'),
    updated: count('updated'),
    skipped: count('skipped'),
    failed: count('failed'),
    results,
    timings: {
      queueMs: Math.round(times.processingStarted - times.started),
      totalMs: Math.round(times.now - times.started),
    },
  };
}

/** Which token guards a routed path, if any. */
export type MachineGuard = 'upload' | 'mcp' | null;

/**
 * Which of the two tokens a machine-facing route demands.
 *
 * One decision for both, evaluated in `onRequest`, ahead of the body. The MCP
 * guard used to sit in `preHandler`: a POST to `/mcp` with a broken body and no
 * token got a 400 from the JSON parser instead of a 401, so an anonymous client
 * could make the server buffer and parse a body of `maxUploadBytes` — and it
 * walked past the admission counter as well.
 */
export function machineGuard(path: string): MachineGuard {
  if (path === '/mcp') return 'mcp';
  if (path.startsWith('/api/upload')) return 'upload';
  return null;
}

export interface ErrorReply {
  status: number;
  headers: Record<string, string>;
  body: Omit<ClientError, 'intern'>;
  /** Unexpected: the real error belongs in the server log. */
  intern: boolean;
}

/**
 * Is this process still worth keeping, for a liveness probe?
 *
 * `/api/status` always answers 200, deliberately: a model server that is
 * briefly away must not push the pod into a restart loop, and the app
 * reconnects by itself. But a search worker or a store writer that stopped
 * for good only comes back with a new process, and a probe can only read a
 * status code. So this says no for exactly those two, and for nothing the app
 * recovers from on its own.
 */
export function livenessVerdict(search: { ok: boolean }, writer: { ok: boolean; stopped: string | null }):
  { live: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (!search.ok) reasons.push('the search worker stopped and does not restart');
  if (!writer.ok) reasons.push(writer.stopped ?? 'the store writer stopped and does not restart');
  return { live: reasons.length === 0, reasons };
}

/**
 * An error as an HTTP reply: status, headers and the body the client may see.
 *
 * This was written out four times in `app.ts` and the copies had drifted: the
 * upload routes sent `Retry-After` with their 429, DELETE and `/api/search` sent
 * theirs without it — so a well-behaved client had nothing to wait on.
 * `fallback` is what any other error becomes: 500 for our own work, 502 where
 * the model server sits behind the route.
 */
export function errorReply(err: unknown, fallback = 500): ErrorReply {
  const { intern, ...body } = describeError(err);
  if (err instanceof QueueFullError) {
    return { status: 429, headers: { 'retry-after': '1' }, body, intern };
  }
  return { status: fallback, headers: {}, body, intern };
}

/**
 * The security headers on every response, of both instances.
 *
 * A backstop behind `sanitizeHtml`: this app renders a language model's output,
 * written about content from somewhere else, straight into the DOM. The
 * sanitizer is the real boundary, but one allowlist regression should not
 * become script execution. There is no inline script and no external origin in
 * this page, so the policy can be this strict. `frame-ancestors` keeps the
 * answer out of somebody else's frame; `nosniff` keeps an uploaded body from
 * being re-interpreted.
 */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'content-security-policy':
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; " +
    "connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
};

/**
 * The options of *every* Fastify instance this app builds.
 *
 * One object for both, because the machine port used to be built from a copy
 * of its own that had fallen behind: no `requestTimeout`, no
 * `connectionTimeout`, and therefore exactly the stalled-body lockout the main
 * port had been fixed for — on the port that carries the uploads.
 *
 * No instance-wide `bodyLimit`: Fastify's 1 MB default stays for everything
 * that does not expect a large body, and only the upload POST routes and `/mcp`
 * get `maxUploadBytes`, per route. An instance-wide 8 MB let any anonymous
 * client make the public port buffer 8 MB on its way to a 404.
 */
/**
 * The log level from the environment. `SITEMIND_LOG_LEVEL` says it exactly;
 * `SITEMIND_DEBUG=true` is the switch for "show me what it is doing", which
 * also turns on the step-by-step lines of a question (search, prompt, first
 * token). An explicit level wins, so `SITEMIND_DEBUG=true` with
 * `SITEMIND_LOG_LEVEL=trace` keeps trace. Anything other than true/false/1/0
 * is an error: `SITEMIND_DEBUG=yes` silently doing nothing is the very
 * "nothing seems to happen" this flag exists for.
 */
export function logLevelFromEnv(env: Record<string, string | undefined>): string | undefined {
  const level = env.SITEMIND_LOG_LEVEL?.trim() || undefined;
  const raw = env.SITEMIND_DEBUG?.trim().toLowerCase();
  if (raw === undefined || raw === '' || raw === 'false' || raw === '0') return level;
  if (raw !== 'true' && raw !== '1') {
    throw new Error(`SITEMIND_DEBUG must be true or false, not ${JSON.stringify(env.SITEMIND_DEBUG)}.`);
  }
  return level ?? 'debug';
}

export function instanceOptions(logLevel: string | undefined) {
  return {
    // With a `SITEMIND_` prefix like every other variable of this app: a chart
    // that sets LOG_LEVEL=debug globally should not change this log level unasked.
    logger: { level: logLevel ?? 'warn', serializers: {
      // The raw URL carries the question, and on an OIDC callback the authorization code.
      req: (req: { method: string; routeOptions?: { url?: string } }) =>
        ({ method: req.method, route: req.routeOptions?.url }),
    } },
    // Without this, `app.close()` keeps waiting for the hijacked SSE sockets,
    // and then Ctrl+C does not respond as long as a tab is open somewhere.
    forceCloseConnections: true,
    /**
     * Reclaim a socket that announces a body and then never sends it.
     *
     * Fastify disables Node's own request timeout, so a client that sends
     * headers with a `content-length` and then stalls holds its announced bytes
     * in the admission counter for as long as the TCP connection lives. Four
     * such sockets were enough to lock out every real upload indefinitely. The
     * SSE routes hijack their reply before this can bite, so a long-running
     * answer is unaffected.
     */
    requestTimeout: 60_000,
    /**
     * Off on purpose. Fastify turns this into Node's *socket inactivity*
     * timeout, and that clock also runs while a handler is working and has
     * written nothing yet. Measured against a CPU embedder: every upload that
     * took longer than 60 s to embed got an empty reply at exactly 60 s. The
     * uploader saw "fetch failed", the closed socket aborted the work behind it,
     * and a page of 86 chunks could never be indexed — every rerun hit the same
     * wall. A stalled body is `requestTimeout`'s job, idle keep-alive sockets
     * are `keepAliveTimeout`'s; this one only ever cut off legitimate work.
     */
    connectionTimeout: 0,
    /**
     * Also the deadline of `close()`: past it, avvio fails the close with
     * "Plugin did not start in time" and runs the `onClose` hooks anyway, so
     * the store closed under items still writing and the process exited 1.
     * The default of 10 s was shorter than the writer's own close budget
     * alone; see `CLOSE_BUDGET_MS`.
     */
    pluginTimeout: CLOSE_BUDGET_MS,
  } as const;
}
