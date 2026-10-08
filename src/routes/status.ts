import type { FastifyPluginAsync } from 'fastify';
import type { Store } from '../store.js';
import { DEFAULT_MODE } from '../answer.js';
import { modelInfo } from '../provider.js';
import { authorized, livenessVerdict } from '../request.js';
import type { AppContext } from './context.js';
import { authSummary, scopeIndexStats, scopeSourceRows } from '../auth.js';
import { principalOf, sessionOf, visibleFor } from './auth.js';

/** Config, statistics, status and the manual reconnect: the site's own reads. */
export function statusRoutes(ctx: AppContext): FastifyPluginAsync {
  const { cfg, store, searchWorker, connection } = ctx;
  let statsCache: { at: number; value: Awaited<ReturnType<Store['detailedStats']>> } | null = null;
  /**
   * `detailedStats()`, cached. The statistics page asks with 5 s; the status
   * poll only for a visitor who cannot see every source (the chunk total
   * must then add up to the visible sources alone), and accepts 30 s — it
   * is polled every 15 s by every open tab, and this is the scan over the
   * chunks that `stats()` deliberately avoids. Under provider `none` the
   * poll never calls it.
   */
  const detailed = (maxAgeMs: number) => {
    if (!statsCache || Date.now() - statsCache.at > maxAgeMs) {
      statsCache = { at: Date.now(), value: store.detailedStats() };
    }
    return statsCache.value;
  };

  return async (app) => {
    app.get('/api/config', async (req) => {
      const visible = visibleFor(cfg, ctx.auth, req);
      const session = sessionOf(ctx.auth, req);
      return {
        title: cfg.title,
        subtitle: cfg.subtitle,
        // From the config, so including a source that has nothing in it yet. If
        // this list came from `pages`, exactly the source you push to first would be
        // missing — and then you could not choose it in the UI either. Only the
        // visible ones: the picker must not name a source the visitor may not see.
        sources: scopeIndexStats(store.stats(), visible, () => []).sources,
        // The UI may show that searching happens without vectors; otherwise a thin
        // answer looks like a model problem while it is the search half that is missing.
        ...modelInfo(cfg),
        defaultMode: DEFAULT_MODE,
        // Login state for the header. The CSRF value of `POST /auth/logout`
        // rides along: this response is same-origin only (no CORS), so a page
        // elsewhere cannot read it.
        auth: { ...authSummary(cfg.auth.provider, principalOf(ctx.auth, req), cfg.sources, visible), csrf: session?.csrf ?? null },
      };
    });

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
    app.get('/api/stats', async (req) => {
      const rows = detailed(5_000);
      const visible = visibleFor(cfg, ctx.auth, req);
      return {
        index: scopeIndexStats(store.stats(), visible, () => rows),
        sources: scopeSourceRows(rows, visible),
        ...modelInfo(cfg),
      };
    });

    app.get('/api/status', async (req) => ({
      index: scopeIndexStats(store.stats(), visibleFor(cfg, ctx.auth, req), () => detailed(30_000)),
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
