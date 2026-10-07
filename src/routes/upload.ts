import type { FastifyInstance, FastifyReply } from 'fastify';
import { ingestItem, withItemLock } from '../ingest.js';
import { readItems, type UploadError } from '../upload.js';
import { resolveEmbedModel } from '../provider.js';
import { errorReply, mayHeartbeat, uploadRoute, uploadSummary } from '../request.js';
import { clientAbort } from '../sse.js';
import { UPLOAD_DRAIN_MS, drainWithin } from '../shutdown.js';
import { QueueFullError } from '../work-queue.js';
import { normalizeItemId } from '../item-id.js';
import type { AppContext } from './context.js';

/** The media type a client asks for to get the streamed upload outcome. */
export const NDJSON = 'application/x-ndjson';

/**
 * How often a streamed upload says it is still alive. Well below the 300 s
 * that Node's fetch waits between body chunks, and below the uploader's
 * default idle limit of 120 s.
 */
export const UPLOAD_HEARTBEAT_MS = 15_000;

/**
 * Whether the client wants the outcome as a stream of lines.
 *
 * Negotiated, not switched: an older uploader or somebody's own script sends
 * no `accept` (or `application/json`) and keeps getting one JSON document.
 * Only an explicit `application/x-ndjson` gets the stream.
 */
export function wantsNdjson(accept: string | undefined): boolean {
  return (accept ?? '').split(',').some((part) => part.split(';')[0]!.trim().toLowerCase() === NDJSON);
}

/**
 * A validation failure as it goes back to the client — with its position.
 *
 * The route used to keep only `url` and `id`, and a failure is most often one
 * *without* an id (that is one of the things that can be wrong), so an API
 * client had nothing to find the item by. `index` is the position in the
 * request's array.
 */
export function validationOutcome(f: UploadError) {
  return { index: f.index, ...(f.id !== undefined ? { id: f.id } : {}), ...(f.url !== undefined ? { url: f.url } : {}),
    status: 'failed' as const, reason: f.reason };
}

/**
 * How long a client should wait after a 429, in whole seconds.
 *
 * It was always 1, and the uploader took that literally: three retries in
 * about three seconds, then the whole batch failed — while the queue ahead of
 * it held sixteen requests of minutes each on a CPU embedder. The estimate is
 * the time until a slot frees up for a request at the back of the queue: the
 * waiting requests spread over the slots, plus the one running, at the average
 * duration seen so far. Clamped, because an average is a guess and a client
 * must not be sent away for an hour on the strength of one slow page.
 */
export function retryAfterSeconds(queued: number, slots: number, averageMs: number | null): number {
  if (averageMs === null || !Number.isFinite(averageMs) || averageMs <= 0) return 1;
  const seconds = Math.ceil((averageMs / 1000) * (queued / Math.max(1, slots) + 1));
  return Math.min(120, Math.max(1, seconds));
}

/** The running average duration of upload requests, for `Retry-After`. */
export function busyEstimator(queued: number, slots: number) {
  let average: number | null = null;
  return {
    /** A request that did work finished after `ms`. */
    observe(ms: number) { average = average === null ? ms : average * 0.8 + ms * 0.2; },
    retryAfter: () => retryAfterSeconds(queued, slots, average),
  };
}
export type BusyEstimator = ReturnType<typeof busyEstimator>;

/**
 * Whether the queue turned the request away at once.
 *
 * `WorkQueue.run` rejects a full queue with an already-rejected promise. The
 * streamed route has to know that *before* it sends its 200 and headers: after
 * that, a 429 is no longer possible. The race is against `setImmediate`, not an
 * already-resolved promise: any `.then` puts the rejection a microtask behind,
 * and a resolved promise always won that race.
 */
async function rejectedAtOnce(p: Promise<unknown>): Promise<unknown | null> {
  const pending = Symbol('pending');
  const first = await Promise.race([p.then(() => pending, (err: unknown) => ({ err })),
    new Promise<symbol>((resolve) => setImmediate(() => resolve(pending)))]);
  return first === pending ? null : (first as { err: unknown }).err;
}

/**
 * The upload routes, registered on the `scope` of `machineRoutes` — only when
 * there is a write token. That scope carries the token check and the admission
 * counter in its `onRequest` hook.
 */
export function registerUploadRoutes(
  scope: FastifyInstance,
  ctx: AppContext,
  withBody: { bodyLimit: number },
  busy: BusyEstimator = busyEstimator(ctx.cfg.server.maxQueuedRequests, ctx.cfg.server.uploadConcurrency),
): void {
  const { cfg, store, uploads, connection, describe, sendError } = ctx;

  /**
   * Stops item work, but only at shutdown. A client that hangs up does *not*
   * abort an item that has started: see the POST route.
   */
  const shutdown = new AbortController();
  /** Upload work that is still running, so shutdown can wait for it. */
  const running = new Set<Promise<unknown>>();
  /**
   * `preClose` and not `onClose`: it runs before the sockets are force-closed
   * and before the store's `onClose` hook. Items that outlive their client
   * would otherwise write into a store that is already closed.
   */
  scope.addHook('preClose', async () => {
    shutdown.abort(new Error('the app is shutting down'));
    // Bounded: an item inside the writer's commit does not abort, and a lock
    // held by another process or a stalled SD card kept it there past
    // Fastify's close deadline — "Plugin did not start in time", exit 1.
    // Past the bound the store closes under what is left, and says so.
    const still = await drainWithin([...running], UPLOAD_DRAIN_MS);
    if (still) {
      console.warn(`  ⚠️  ${still} upload request(s) still writing after ${UPLOAD_DRAIN_MS / 1000} s of shutdown; ` +
        'closing the store under them. Items that had not committed are not stored; the next push sends them again.');
    }
  });
  const track = <T>(p: Promise<T>): Promise<T> => {
    running.add(p);
    void p.finally(() => running.delete(p)).catch(() => {});
    return p;
  };

  /** A 429 carries an estimate instead of the fixed 1 second of `errorReply`. */
  const sendUploadError = (reply: FastifyReply, err: unknown) => {
    if (!(err instanceof QueueFullError)) return sendError(reply, err);
    const { status, headers, body } = errorReply(err);
    return reply.code(status).headers({ ...headers, 'retry-after': String(busy.retryAfter()) }).send(body);
  };

  /**
   * The source once, not per route: the check was written out three times,
   * each with its own `req as never` cast.
   */
  scope.addHook('preHandler', async (req, reply) => {
    if (!uploadRoute(req)) return;
    const { source } = (req.params ?? {}) as { source?: string };
    if (source !== undefined && !cfg.sources.some((s) => s.id === source)) {
      // With the known ids included: "unknown source" alone makes you hunt for
      // a typo without showing what you can choose from.
      return reply.code(404).send({
        error: `Unknown source "${source}". Add it to sources[] in the config.`,
        sources: cfg.sources.map((s) => s.id),
      });
    }
  });

  /**
   * Validates the token *and* delivers the source list, in one call. That is
   * why it is its own endpoint and not `/api/config`: this way the provider
   * notices a wrong token before he has filled in everything, instead of at
   * the first item.
   */
  scope.get('/api/upload', async () => {
    return { sources: store.stats().sources,
      // `embedConcurrency` included: more concurrent uploads than embed slots
      // yield no throughput, only waiting time within the deadline of the
      // client. The script takes this as a ceiling as long as you specify nothing yourself.
      // Every slot, not `documentSlots`: documents hold all of them unless
      // questions are coming in.
      // `stream`: this app answers `accept: application/x-ndjson`.
      upload: { fingerprintVersion: 1, maxBytes: cfg.server.maxUploadBytes, maxItems: 1000,
        embedConcurrency: cfg.server.embedConcurrency, stream: true } };
  });

  scope.post('/api/upload/:source/check', withBody, async (req, reply) => {
    const { source } = req.params as { source: string };
    if (!Array.isArray(req.body) || req.body.length > 1000) return reply.code(400).send({ error: 'Expected at most 1000 fingerprints.' });
    const checks = req.body as { id: string; url: string; hash: string; lastUpdated: number | null }[];
    if (checks.some((c) => !c || typeof c.id !== 'string' || !c.id.trim() || typeof c.url !== 'string' ||
      typeof c.hash !== 'string' || !/^[a-f0-9]{64}$/.test(c.hash) ||
      (c.lastUpdated !== null && (typeof c.lastUpdated !== 'number' || !Number.isFinite(c.lastUpdated))))) {
      return reply.code(400).send({ error: 'Invalid fingerprint.' });
    }
    const model = await resolveEmbedModel(cfg);
    const abort = clientAbort(req, reply);
    try {
      // Through the same queue as the uploads themselves. This route does up
      // to a thousand blocking `pageState()` lookups on the main thread, and
      // it is the path the uploader takes right after a batch times out — so
      // several of them can arrive at once and stall the event loop, which the
      // client reads as another timeout.
      return await uploads.run(async () => ({ results: checks.map((c) => {
        // Looked up by the id the upload stored it under; answered with the id
        // as the client sent it, so the client can match the answer.
        const known = store.pageState({ source, externalId: normalizeItemId(c.id) });
        // `exists` lets a client that lost the upload's answer still say
        // whether a stored item was new or an update.
        return { id: c.id, exists: Boolean(known), needed: !known || known.hash === null || known.inputHash !== c.hash ||
          known.embedModel !== model || known.url !== c.url || known.sourceUpdated !== c.lastUpdated };
      }) }), abort.signal);
    } catch (err) {
      if (abort.signal.aborted) { reply.hijack(); return; }
      return sendUploadError(reply, err);
    }
  });

  /**
   * One request, many items, and on a CPU embedder that can take an hour.
   *
   * With `accept: application/x-ndjson` the answer is a stream: headers at
   * once, one line per finished item (`{"type":"item",…}`), a
   * `{"type":"keepalive"}` every 15 s and a closing `{"type":"summary",…}`.
   * Node's fetch gives up on response headers after 300 s and nothing can
   * change that without a dependency; a batch that embedded longer failed as a
   * network error and was sent again whole — measured: the same batch four
   * times. Without that header the answer stays one JSON document.
   *
   * When the client goes away, the items that have *started* run to the end
   * and are committed; no new item of the request starts. The rule used to be
   * "abort everything", and then an item that takes longer than the client's
   * deadline could never be stored however often it was sent, and every
   * embedding already done for a batch was thrown away. Only shutdown aborts
   * a started item.
   */
  scope.post('/api/upload/:source', withBody, async (req, reply) => {
    const { source } = req.params as { source: string };
    const force = (req.query as { force?: string }).force === '1';
    if (Array.isArray(req.body) && req.body.length > 1000) return reply.code(413).send({ error: 'At most 1000 items per request.' });
    const { items, errors: failures } = readItems(req.body);
    // `new` and `updated` are separate from each other because the answer to
    // "what happened to my upload?" otherwise halves: on a repeated run you
    // want to see *what* changed, not only *that* something changed.
    type Outcome = {
      index?: number;
      url?: string;
      id?: string;
      status: 'new' | 'updated' | 'skipped' | 'failed';
      chunks?: number;
      reason?: string;
      /** Only set if `format` was missing and thus guessed; see `detectFormat`. */
      detectedFormat?: string;
    };
    const results: Outcome[] = failures.map(validationOutcome);
    const streaming = wantsNdjson(req.headers.accept);
    let emit = (_outcome: Outcome) => {};
    const finished = (outcome: Outcome) => { results.push(outcome); emit(outcome); };

    // `stop` ends the request's *intake*: the client left or the app closes.
    const stop = clientAbort(req, reply);
    const onShutdown = () => stop.abort(shutdown.signal.reason);
    if (shutdown.signal.aborted) onShutdown();
    else shutdown.signal.addEventListener('abort', onShutdown, { once: true });
    const started = performance.now();
    let processingStarted = started;
    const generation = connection.generation;
    const job = track(uploads.run(async () => {
      processingStarted = performance.now();
      let next = 0;
      // No worker rejects: every item ends in an outcome, so the queue slot is
      // held until the last started item has committed and `uploadConcurrency`
      // stays a real bound.
      await Promise.all(Array.from({ length: Math.min(items.length, cfg.server.uploadItemConcurrency) }, async () => {
        while (next < items.length && !stop.signal.aborted) {
          const item = items[next++]!;
          try {
            const outcome = await ingestItem(item, source, cfg, store, force, shutdown.signal);
            finished({ url: item.url, id: item.id, ...outcome,
              ...(item.detectedFormat ? { detectedFormat: item.format } : {}) });
          } catch (err) {
            if (shutdown.signal.aborted) {
              finished({ url: item.url, id: item.id, status: 'failed', reason: 'the app shut down before this item was stored' });
              continue;
            }
            connection.noteFailure(err, generation);
            finished({ url: item.url, id: item.id, status: 'failed', reason: describe(err).message });
          }
        }
      }));
      busy.observe(performance.now() - processingStarted);
    }, stop.signal));
    // Not chained onto `job`: every extra hop hides a queue's instant
    // rejection from `rejectedAtOnce` for one more tick.
    void job.finally(() => shutdown.signal.removeEventListener('abort', onShutdown)).catch(() => {});

    if (!streaming) {
      try { await job; } catch (err) {
        if (stop.signal.aborted) { reply.hijack(); return; }
        return sendUploadError(reply, err);
      }
      if (stop.signal.aborted) { reply.hijack(); return; }
      return uploadSummary(results, { started, processingStarted, now: performance.now() });
    }

    // A full queue is still a real 429 — that is only possible before the 200.
    const early = await rejectedAtOnce(job);
    if (early) {
      if (stop.signal.aborted) { reply.hijack(); return; }
      return sendUploadError(reply, early);
    }
    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, { 'content-type': NDJSON, 'cache-control': 'no-cache, no-transform', 'x-accel-buffering': 'no' });
    const line = (value: object) => { if (!raw.destroyed && !raw.writableEnded) raw.write(JSON.stringify(value) + '\n'); };
    for (const outcome of results) line({ type: 'item', ...outcome });
    emit = (outcome) => line({ type: 'item', ...outcome });
    const heartbeat = setInterval(() => {
      if (mayHeartbeat(raw.destroyed, raw.writableNeedDrain)) line({ type: 'keepalive' });
    }, UPLOAD_HEARTBEAT_MS);
    try {
      await job;
      const { results: _all, ...summary } = uploadSummary(results, { started, processingStarted, now: performance.now() });
      line({ type: 'summary', ...summary });
    } catch (err) {
      // After the headers an error can only be a line. Items without a line of
      // their own did not get stored by this request; the client says so.
      if (!stop.signal.aborted || shutdown.signal.aborted) line({ type: 'error', ...describe(err) });
    } finally {
      clearInterval(heartbeat);
      if (!raw.destroyed) raw.end();
    }
  });

  scope.delete('/api/upload/:source/:id', async (req, reply) => {
    const { source } = req.params as { source: string };
    // Trimmed like the upload does, or `" pad "` could never be deleted.
    const id = normalizeItemId((req.params as { id: string }).id);
    const abort = clientAbort(req, reply);
    try {
      return await uploads.run(() => withItemLock(store, source, id, async () => ({ id, source,
        status: await store.removePageAsync({ source, externalId: id }) ? 'deleted' : 'not_found' }), abort.signal), abort.signal);
    } catch (err) {
      if (abort.signal.aborted) { reply.hijack(); return; }
      return sendUploadError(reply, err);
    }
  });
}
