import type { FastifyInstance } from 'fastify';
import { ingestItem, withItemLock } from '../ingest.js';
import { readItems } from '../upload.js';
import { resolveEmbedModel } from '../provider.js';
import { uploadRoute, uploadSummary } from '../request.js';
import { clientAbort } from '../sse.js';
import type { AppContext } from './context.js';

/**
 * The upload routes, registered on the `scope` of `machineRoutes` — only when
 * there is a write token. That scope carries the token check and the admission
 * counter in its `onRequest` hook.
 */
export function registerUploadRoutes(
  scope: FastifyInstance,
  ctx: AppContext,
  withBody: { bodyLimit: number },
): void {
  const { cfg, store, uploads, connection, describe, sendError } = ctx;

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
  scope.get('/api/upload', async (req, reply) => {
    return { sources: store.stats().sources,
      // `embedConcurrency` included: more concurrent uploads than embed slots
      // yield no throughput, only waiting time within the deadline of the
      // client. The script takes this as a ceiling as long as you specify nothing yourself.
      upload: { fingerprintVersion: 1, maxBytes: cfg.server.maxUploadBytes, maxItems: 1000,
        embedConcurrency: cfg.server.embedConcurrency } };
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
        const known = store.pageState({ source, externalId: c.id });
        return { id: c.id, needed: !known || known.hash === null || known.inputHash !== c.hash || known.embedModel !== model ||
          known.url !== c.url || known.sourceUpdated !== c.lastUpdated };
      }) }), abort.signal);
    } catch (err) {
      if (abort.signal.aborted) { reply.hijack(); return; }
      return sendError(reply, err);
    }
  });

  scope.post('/api/upload/:source', withBody, async (req, reply) => {

    const { source } = req.params as { source: string };
    const force = (req.query as { force?: string }).force === '1';
    if (Array.isArray(req.body) && req.body.length > 1000) return reply.code(413).send({ error: 'At most 1000 items per request.' });
    const { items, errors: failures } = readItems(req.body);
    // `new` and `updated` are separate from each other because the answer to
    // "what happened to my upload?" otherwise halves: on a repeated run you
    // want to see *what* changed, not only *that* something changed.
    const results: {
      url?: string;
      id?: string;
      status: 'new' | 'updated' | 'skipped' | 'failed';
      chunks?: number;
      reason?: string;
      /** Only set if `format` was missing and thus guessed; see `detectFormat`. */
      detectedFormat?: string;
    }[] = failures.map((f) => ({ url: f.url, id: f.id, status: 'failed', reason: f.reason }));

    const abort = clientAbort(req, reply);
    const started = performance.now();
    let processingStarted = started;
    const generation = connection.generation;
    try {
      await uploads.run(async () => {
        processingStarted = performance.now();
        let next = 0;
        // `allSettled`, not `all`: the first abort used to reject here while up
        // to seven sibling item workers were still embedding and committing.
        // The queue slot was released on the spot, new requests were admitted,
        // and `uploadConcurrency` was silently exceeded during exactly the
        // retry storm the limit exists for.
        const settled = await Promise.allSettled(Array.from({ length: Math.min(items.length, cfg.server.uploadItemConcurrency) }, async () => {
          while (next < items.length) {
            const item = items[next++]!;
            abort.signal.throwIfAborted();
            try {
              const outcome = await ingestItem(item, source, cfg, store, force, abort.signal);
              results.push({ url: item.url, id: item.id, ...outcome,
                ...(item.detectedFormat ? { detectedFormat: item.format } : {}) });
            } catch (err) {
              if (abort.signal.aborted) throw err;
              connection.noteFailure(err, generation);
              results.push({ url: item.url, id: item.id, status: 'failed', reason: describe(err).message });
            }
          }
        }));
        const failed = settled.find((r) => r.status === 'rejected');
        if (failed) throw (failed as PromiseRejectedResult).reason;
      }, abort.signal);
    } catch (err) {
      if (abort.signal.aborted) { reply.hijack(); return; }
      return sendError(reply, err);
    }

    return uploadSummary(results, { started, processingStarted, now: performance.now() });
  });

  scope.delete('/api/upload/:source/:id', async (req, reply) => {
    const { source, id } = req.params as { source: string; id: string };
    const abort = clientAbort(req, reply);
    try {
      return await uploads.run(() => withItemLock(store, source, id, async () => ({ id, source,
        status: store.removePage({ source, externalId: id }) ? 'deleted' : 'not_found' }), abort.signal), abort.signal);
    } catch (err) {
      if (abort.signal.aborted) { reply.hijack(); return; }
      return sendError(reply, err);
    }
  });
}
