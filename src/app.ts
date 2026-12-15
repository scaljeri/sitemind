import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { declaredSources, HELP_SOURCE_ID, type AppConfig } from './config.js';
import { Store } from './store.js';
import { indexFingerprint } from './ingest.js';
import { SearchWorker } from './search-worker-client.js';
import { WorkQueue } from './work-queue.js';
import type { FastifyPluginAsync } from 'fastify';
import { ModelConnection } from './connection.js';
import { ftsWarning, instanceOptions, logLevelFromEnv, SECURITY_HEADERS } from './request.js';
import { errorHelpers, type AppContext } from './routes/context.js';
import { machineRoutes } from './routes/machine.js';
import { statusRoutes } from './routes/status.js';
import { askRoutes } from './routes/ask.js';
import { warmExtractPool } from './extract-pool.js';
import { registerAuthentication } from './auth.js';
import type { AuthConfig } from './auth-config.js';

import { HELP_DIR, startHelpIndexing } from './help.js';
import { helpRoutes } from './routes/help.js';

const here = dirname(fileURLToPath(import.meta.url));

/**
 * `SECURITY_HEADERS` on every response of the instance it is registered on.
 *
 * A plugin shared by both instances rather than a hook written out per
 * instance: the machine port had none at all. `skip-override` is what
 * `fastify-plugin` sets — without it Fastify encapsulates the plugin and the
 * hook would only cover routes registered inside it, which is none.
 */
export const securityHeaders: FastifyPluginAsync = Object.assign(
  async (instance: Parameters<FastifyPluginAsync>[0]) => {
    instance.addHook('onSend', async (_req, reply, payload) => {
      reply.headers(SECURITY_HEADERS);
      return payload;
    });
  },
  { [Symbol.for('skip-override')]: true },
);

export async function createApp(
  cfg: AppConfig,
  accessToken: string | null = null,
  /**
   * The read token for `/mcp`. Deliberately a *different* token than
   * `accessToken`: that one is the write key, and a client that only searches
   * should not have one it could also upload with. Not set means `/mcp` does
   * not exist — off, not open, the same pattern as the upload routes.
   */
  mcpToken: string | null = null,
  /**
   * Does the machine side (`/api/upload/*` and `/mcp`) run on its own port? Then
   * it gets its own Fastify instance, which `server.ts` makes listen, and the
   * main port only carries the site. Not set means everything on one port, and
   * that is the simplest setup as long as an ingress already routes on path.
   */
  machinePort: number | null = null,
  auth: AuthConfig | null = null,
  /** Test knobs: the help directory, and the store's lock wait (5 s by default). */
  options: { helpDir?: string; busyTimeoutMs?: number } = {},
) {
  const cleanup: (() => void | Promise<unknown>)[] = [];
  try {
    return await buildApp(cfg, accessToken, mcpToken, machinePort, auth, cleanup, options.helpDir ?? HELP_DIR,
      options.busyTimeoutMs);
  } catch (err) {
    // A rejected startup never reaches the server's normal shutdown path.
    for (const close of cleanup.reverse()) {
      try { await close(); } catch (failure) { console.warn('Startup cleanup failed:', failure); }
    }
    throw err;
  }
}

async function buildApp(cfg: AppConfig, accessToken: string | null, mcpToken: string | null,
  machinePort: number | null, auth: AuthConfig | null, cleanup: (() => void | Promise<unknown>)[], helpDir: string,
  busyTimeoutMs: number | undefined) {
  // First, before the store opens: a bad SITEMIND_DEBUG must not leave it open.
  const logLevel = logLevelFromEnv(process.env);
  // Without a vector cache budget: this store does no `loadVectors`, that is
  // the work of the search worker. If it were here, it would look as if the app
  // reserves `vectorCacheMiB` twice — and that is exactly the miscalculation
  // you do not want to make when setting a memory limit.
  // With an upload token the upload path's writes run on a writer thread of
  // their own; see `store-writer.ts`. The startup writes below still go
  // through this connection, before that thread starts.
  const store = new Store(cfg.dbPath, { busyTimeoutMs, ...(accessToken ? { writer: 'thread' as const } : {}) });
  cleanup.push(() => store.close());
  // Again on every startup, before the first request: a title you adjust in the
  // config should take effect immediately.
  store.checkHelpSource();
  store.setSources(declaredSources(cfg));
  // Changed chunk settings or extractor: clear the hashes so pages re-chunk.
  store.applyIndexFingerprint(indexFingerprint(cfg.chunk));

  // Sources removed from config, unless API-registered, are pruned here. This is the
  // only place that wipes a whole source, so it says *what* is gone — a count
  // alone is indistinguishable from a source you just removed yourself.
  for (const { source, pages } of store.pruneSourcesExcept(new Set(declaredSources(cfg).map((s) => s.id)), cfg.sourcesOmitted)) {
    console.warn(
      source === HELP_SOURCE_ID ? `  Help is off ("help": false); removed its ${pages} page(s).` :
      `  ⚠️  Source "${source}" is no longer in sources[]; removed ${pages} page(s).`,
    );
  }
  // After the startup writes, so the writer's baseline for foreign writes
  // already includes them.
  store.warmWriter();

  /**
   * Without a token the upload routes do not exist. Off, not open: every other
   * endpoint of this app reads, this is the first one that writes — and it
   * writes in the index that all visitors read. Whoever may push decides what
   * the model will later cite with a source reference.
   *
   * No empty default value: then "forgot to set it" is indistinguishable from
   * "deliberately off".
   */
  const ACCESS_TOKEN = accessToken?.trim() || null;
  const searchWorker = new SearchWorker(cfg);
  cleanup.push(() => searchWorker.close());
  const questions = new WorkQueue(cfg.server.questionConcurrency, cfg.server.maxQueuedRequests);
  /**
   * The streaming answers, apart from `questions`. That queue is the shared
   * *search* queue (site, `/api/search`, MCP); an answer used to hold its slot
   * for the whole generation, so two answers of a few minutes each made every
   * search and every MCP call wait minutes for a retrieval of milliseconds.
   */
  const answers = new WorkQueue(cfg.server.questionConcurrency, cfg.server.maxQueuedRequests);
  // Requests and items are bounded; withItemLock serializes the same identity.
  const uploads = new WorkQueue(cfg.server.uploadConcurrency, cfg.server.maxQueuedRequests);

  // The same options and the same headers for both instances; see
  // `instanceOptions` for what went wrong when the machine port had a copy.
  const app = Fastify(instanceOptions(logLevel));
  cleanup.push(() => app.close());
  await app.register(securityHeaders);
  await registerAuthentication(app, auth, `${cfg.dbPath}.sessions`);

  await app.register(fastifyStatic, { root: join(here, '..', 'public') });

  const errors = errorHelpers(app.log);
  const connection = new ModelConnection(cfg, store, Boolean(ACCESS_TOKEN), { describe: errors.describe });
  const ctx: AppContext = {
    cfg, store, searchWorker, questions, answers, uploads, connection,
    authEnabled: auth !== null,
    sourceRoles: auth?.sourceRoles ?? {},
    accessToken: ACCESS_TOKEN,
    mcpToken: mcpToken?.trim() || null,
    ...errors,
  };

  await app.register(statusRoutes(ctx));

  /**
   * One extra Fastify instance if the machine side gets its own port. It shares
   * the store and the search worker in-process: no second SQLite connection, no
   * second worker, no network hop.
   */
  const machine = machinePort === null ? null : Fastify(instanceOptions(logLevel));
  if (machine) cleanup.push(() => machine.close());
  if (machine) await machine.register(securityHeaders);
  await (machine ?? app).register(machineRoutes(ctx));

  await app.register(askRoutes(ctx));

  if (cfg.help) await app.register(helpRoutes(helpDir));

  /**
   * The help is indexed after `listen`, by `server.ts`, never awaited: a
   * model that takes minutes to load must not hold the site back. Stopped
   * first on close, so no help write is in flight when the store closes.
   */
  let help: ReturnType<typeof startHelpIndexing> | null = null;
  const startHelp = (opts: Parameters<typeof startHelpIndexing>[1] = {}) => {
    if (!cfg.help) return null;
    help ??= startHelpIndexing({ cfg, store, dir: helpDir }, opts);
    return help;
  };

  warnIfNoFts(store.hasFts);
  // The extraction pool belongs to the process, not this app. Warm it only
  // once all of this app's fallible registrations have succeeded.
  if (ACCESS_TOKEN) warmExtractPool();
  app.addHook('onClose', async () => {
    await help?.stop();
    connection.close();
    try { await searchWorker.close(); } finally { store.close(); }
  });
  return {
    app, machine, machinePort,
    startHelp,
    connectModels: (opts?: { quiet?: boolean }) => connection.connect(opts),
    store,
  };
}

/**
 * Without FTS5 the search function misses its keyword half. That is
 * survivable, but the user should know *why* exact terms work less well.
 */
function warnIfNoFts(hasFts: boolean): void {
  const message = ftsWarning(hasFts, process.version);
  if (message) console.warn(message);
}
