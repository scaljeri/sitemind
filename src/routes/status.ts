import type { FastifyPluginAsync } from 'fastify';
import type { Store } from '../store.js';
import { DEFAULT_MODE } from '../answer.js';
import { requestRoles } from '../auth.js';
import { modelInfo } from '../provider.js';
import { authorized, livenessVerdict } from '../request.js';
import type { AppContext } from './context.js';

/** Config, statistics, status and the manual reconnect: the site's own reads. */
export function statusRoutes(ctx: AppContext): FastifyPluginAsync {
  const { cfg, store, searchWorker, connection, authEnabled, sourceRoles } = ctx;

  const scoped = (req: object) => {
    const roles = requestRoles(req);
    return roles ? store.visibleStats({ roles, overrides: sourceRoles }) : null;
  };
  const visibleIndex = (req: object) => scoped(req)?.index ?? store.stats();

  return async (app) => {
    app.get('/api/config', async (req) => ({
      title: cfg.title,
      subtitle: cfg.subtitle,
      // From declarations, including empty config and API sources. If
      // this list came from `pages`, exactly the source you push to first would be
      // missing — and then you could not choose it in the UI either.
      sources: visibleIndex(req).sources,
      // The UI may show that searching happens without vectors; otherwise a thin
      // answer looks like a model problem while it is the search half that is missing.
      ...modelInfo(cfg),
      defaultMode: DEFAULT_MODE,
      authEnabled,
    }));

    // The global report may be briefly stale. A scoped report instead uses
    // the store's snapshot-keyed counts so a registration change wins at once.
    let statsCache: { at: number; value: Awaited<ReturnType<Store['detailedStats']>> } | null = null;
    app.get('/api/stats', async (req) => {
      const visible = scoped(req);
      if (visible) return { ...visible, ...modelInfo(cfg) };
      if (!statsCache || Date.now() - statsCache.at > 5_000) {
        statsCache = { at: Date.now(), value: store.detailedStats() };
      }
      return {
        index: store.stats(),
        sources: statsCache.value,
        ...modelInfo(cfg),
      };
    });

    app.get('/api/status', async (req) => ({
      index: visibleIndex(req),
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
      // Fixed reasons only: this path is public even behind the Keycloak login
      // (`isPublicPath`), and `writer.stopped` carries the writer's crash text —
      // a SQLite message with paths in it. The details stay in `/api/status`,
      // which the login does cover, and in the log.
      const { ok } = store.writerHealth();
      const { live, reasons } = livenessVerdict(searchWorker.health(), { ok, stopped: null });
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
