import type { FastifyPluginAsync } from 'fastify';
import { announcedBytes, authorized, machineGuard, mayAdmit, routePath } from '../request.js';
import type { AppContext } from './context.js';
import { busyEstimator, recordAdmission, registerUploadRoutes, sharedRelease } from './upload.js';
import { registerMcpRoute } from './mcp.js';

/**
 * Everything that requires a token and is called by a script or an agent.
 *
 * As a plugin, so that the port split is a setting and not a structure:
 * without `machinePort` it hangs on the main app, with it it gets its own
 * listener. A NetworkPolicy or firewall targets a port and not a path, so
 * that second port is what you need when the shielding has to happen at
 * network level.
 *
 * Everything below registers on `scope`, never on the app: Fastify
 * encapsulates this plugin, and that is what keeps these routes off the
 * website port when the machine port is set.
 */
export function machineRoutes(ctx: AppContext): FastifyPluginAsync {
  const { cfg } = ctx;
  return async (scope) => {
    /**
     * The queue bounds the *work*, not the payload.
     *
     * `uploads.run()` only gives a 429 *after* Fastify has buffered and parsed
     * the whole body. With `uploadConcurrency: 4` plus `maxQueuedRequests: 16`
     * there can therefore be twenty requests inside the app at once, each up to
     * `maxUploadBytes` — and that is exactly the limit you raise for long pages.
     * The raw body plus the parsed object graph is then quickly a gigabyte, next
     * to the vector cache. The process goes OOM instead of neatly giving a 429.
     *
     * This hook counts the announced bytes before reading. `content-length` can
     * be missing or lie; that is no objection, because `bodyLimit` remains the
     * hard limit per request. This only bounds how much may be inside at once.
     *
     * `/mcp` counts too: it takes bodies of the same size, and leaving it out
     * made it the one door past this counter.
     */
    const MAX_INFLIGHT_BYTES = cfg.server.maxUploadBytes * (cfg.server.uploadConcurrency + 1);
    let inflightBytes = 0;
    const tokens = { upload: ctx.accessToken, mcp: ctx.mcpToken };
    /** One estimate for both 429s on this side; see `retryAfterSeconds`. */
    const busy = busyEstimator(() => ctx.uploads.queued, cfg.server.uploadConcurrency);

    /**
     * Authentication belongs in `onRequest`, ahead of everything else — for
     * both tokens.
     *
     * Fastify's order is `onRequest` → body parsing → `preHandler`. With the
     * token checked in `preHandler`, an anonymous client could make the server
     * buffer and `JSON.parse` a whole `maxUploadBytes` body, and could charge
     * the admission counter below without ever presenting a token — four idle
     * sockets were enough to give every real upload a 429. The `/mcp` guard
     * still sat in `preHandler` after the upload guard had moved: a broken body
     * without a token got a 400 from the parser instead of a 401.
     *
     * On the *routed* path, never on `req.url`: that one carries the query
     * string, so `POST /mcp?x=1` compared unequal and walked straight past the
     * token while Fastify still routed it to the handler. A route that does not
     * exist (no token, so not registered) has no routed path and falls through
     * to the 404.
     */
    scope.addHook('onRequest', async (req, reply) => {
      const guard = machineGuard(routePath(req));
      if (!guard) return;
      if (!authorized(req.headers.authorization, tokens[guard])) {
        return reply.code(401).send({ error: 'Invalid token.' });
      }
      if (req.method !== 'POST') return;
      const bytes = announcedBytes(req.headers['content-length'], cfg.server.maxUploadBytes);
      if (!mayAdmit(inflightBytes, bytes, MAX_INFLIGHT_BYTES)) {
        reply.header('retry-after', String(busy.retryAfter()));
        return reply.code(429).send({
          message: 'The server is busy. Please try again shortly.',
          code: 'error.busy',
        });
      }
      inflightBytes += bytes;
      // Released when the response's socket closes — that also fires on an
      // aborted or failed request, so the counter does not run away — *and*
      // the upload route's job has settled: items a departed client started
      // still hold the parsed body. See `sharedRelease`.
      const admission = sharedRelease(() => { inflightBytes -= bytes; });
      reply.raw.once('close', admission.hold());
      recordAdmission(req.raw, admission);
    });

    /** Only the upload POST routes and `/mcp` take a body of `maxUploadBytes`; see `instanceOptions`. */
    const withBody = { bodyLimit: cfg.server.maxUploadBytes };

    if (ctx.accessToken) registerUploadRoutes(scope, ctx, withBody, busy);
    if (ctx.mcpToken) registerMcpRoute(scope, ctx, withBody);
  };
}
