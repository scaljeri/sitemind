import type { FastifyPluginAsync } from 'fastify';
import type { Store } from '../store.js';
import { DEFAULT_MODE } from '../answer.js';
import { modelInfo } from '../provider.js';
import { authorized, livenessVerdict } from '../request.js';
import type { AppContext } from './context.js';

/** Config, statistics, status and the manual reconnect: the site's own reads. */
export function statusRoutes(ctx: AppContext): FastifyPluginAsync {
  const { cfg, store, searchWorker, connection } = ctx;
  return async (app) => {
    app.get('/api/config', async () => ({
      title: cfg.title,
      subtitle: cfg.subtitle,
      // From the config, so including a source that has nothing in it yet. If
      // this list came from `pages`, exactly the source you push to first would be
      // missing — and then you could not choose it in the UI either.
      sources: store.stats().sources,
      // The UI may show that searching happens without vectors; otherwise a thin
      // answer looks like a model problem while it is the search half that is missing.
      ...modelInfo(cfg),
      defaultMode: DEFAULT_MODE,
    }));

    /**
     * What is in the index, per source. Its own endpoint and not an extension of
     * `/api/status`: that one is polled every 15 seconds and this count runs over
     * the chunks. Someone who opens the page pays for that; an open tab does not.
     */
    /**
     * On the main-thread store, not via the search worker.
     *
     * That worker handles messages strictly serially, and `detailedStats()` is a
     * LEFT JOIN with GROUP BY over all chunks — hundreds of milliseconds on
     * 800,000 rows. While it ran, *every* question stood still, and with enough
     * concurrent stats requests questions got starved. The reason to do it in the
     * worker (one connection per database) did not apply: `app.ts` has its own
     * store.
     *
     * Plus a short cache: the numbers only move on an upload, and an open stats
     * page with refresh should not cost a scan every time.
     */
    let statsCache: { at: number; value: Awaited<ReturnType<Store['detailedStats']>> } | null = null;
    app.get('/api/stats', async () => {
      if (!statsCache || Date.now() - statsCache.at > 5_000) {
        statsCache = { at: Date.now(), value: store.detailedStats() };
      }
      return {
        index: store.stats(),
        sources: statsCache.value,
        ...modelInfo(cfg),
      };
    });

    app.get('/api/status', async () => ({
      index: store.stats(),
      ollama: connection.status,
      // Search can be broken while the index and the model are fine: the worker
      // runs separately and can OOM. Without this field the status bar stayed
      // green on an app that no longer answered a single question.
      search: searchWorker.health(),
      // The same for the writer thread: after five crashes in a row it refuses
      // every write, and without this field the status said all was well while
      // every upload failed.
      writer: store.writerHealth(),
    }));

    /**
     * For a liveness probe, which reads only the status code: 503 once the
     * search worker or the writer has stopped for good, since only a restart
     * brings them back. Never for the model server; see `livenessVerdict`.
     */
    app.get('/api/health', async (_req, reply) => {
      const { live, reasons } = livenessVerdict(searchWorker.health(), store.writerHealth());
      return reply.code(live ? 200 : 503).send({ ok: live, reasons });
    });

    /**
     * Reconnect manually, for example after `ollama serve` has been started after
     * all. Behind the write token: it cancels the backoff, fires probes and a
     * warmup embed at the model server, and reports the host and both model names
     * back. Everything else on this port only reads the index.
     *
     * The token in `onRequest`, like the machine routes: checked in the handler,
     * an anonymous client got its body buffered and parsed first — a broken one
     * answered 400 instead of 401.
     */
    app.post('/api/ollama/reconnect', {
      onRequest: async (req, reply) => {
        if (!authorized(req.headers.authorization, ctx.accessToken)) {
          return reply.code(401).send({ error: 'Invalid token.' });
        }
      },
    }, async () => connection.reconnectNow());
  };
}
