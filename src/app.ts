import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import type { AppConfig } from './config.js';
import { Store } from './store.js';
import { ingestItem, withItemLock, indexFingerprint } from './ingest.js';
import { SearchWorker } from './search-worker-client.js';
import { WorkQueue, QueueFullError } from './work-queue.js';
import { once } from 'node:events';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { NodeStreamableHTTPServerTransport } from '@modelcontextprotocol/node';
import { createMcpServer } from './mcp.js';
import { readItems } from './upload.js';
import { search, buildCitations } from './search.js';
import { buildPrompt, emptyAnswer, parseMode, DEFAULT_MODE } from './answer.js';
import { chatStream, chatServerAnswers, connect, initialStatus, modelInfo, preloadChat, resolveEmbedModel, ModelError, type ProviderStatus } from './provider.js';

const here = dirname(fileURLToPath(import.meta.url));

import {
  AppError, SSE_WRITE_TIMEOUT_MS, announcedBytes, abortOnClose, describeError,
  ftsWarning, authorized, ageLabel, readSourceFilter, readLanguage, readQuestion, routePath, uploadRoute,
  emptyIndexHint, mayAdmit, mayHeartbeat, sseComment, sseFrame, sseAfterWrite, outageVerdict, outageAfterCheck,
  uploadSummary, tokenCoalescer,
} from './request.js';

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
) {
  // Without a vector cache budget: this store does no `loadVectors`, that is
  // the work of the search worker. If it were here, it would look as if the app
  // reserves `vectorCacheMiB` twice — and that is exactly the miscalculation
  // you do not want to make when setting a memory limit.
  const store = new Store(cfg.dbPath);
  // Again on every startup, before the first request: a title you adjust in the
  // config should take effect immediately.
  store.setSources(cfg.sources);
  // Changed chunk settings or extractor: clear the hashes so pages re-chunk.
  store.applyIndexFingerprint(indexFingerprint(cfg.chunk));

  // Sources that have disappeared from the config are removed here. This is the
  // only place that wipes a whole source, so it says *what* is gone — a count
  // alone is indistinguishable from a source you just removed yourself.
  for (const { source, pages } of store.pruneSourcesExcept(new Set(cfg.sources.map((s) => s.id)))) {
    console.warn(
      `  ⚠️  Source "${source}" is no longer in sources[]; removed ${pages} page(s).`,
    );
  }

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
  let closing = false;
  const searchWorker = new SearchWorker(cfg);
  const questions = new WorkQueue(cfg.server.questionConcurrency, cfg.server.maxQueuedRequests);
  /**
   * The streaming answers, apart from `questions`. That queue is the shared
   * *search* queue (site, `/api/search`, MCP); an answer used to hold its slot
   * for the whole generation, so two answers of a few minutes each made every
   * search and every MCP call wait minutes for a retrieval of milliseconds.
   */
  const answers = new WorkQueue(cfg.server.questionConcurrency, cfg.server.maxQueuedRequests);
  /** When the chat server last delivered a token; see `outageVerdict`. */
  let lastModelProgressAt: number | null = null;
  // Requests and items are bounded; withItemLock serializes the same identity.
  const uploads = new WorkQueue(cfg.server.uploadConcurrency, cfg.server.maxQueuedRequests);

  /** Status of the connection with the model server(s); filled at startup. */
  let ollama: ProviderStatus = initialStatus(cfg, 'Not yet connected to the model server.');

  const app = Fastify({
    // With a `SITEMIND_` prefix like every other variable of this app: a chart
    // that sets LOG_LEVEL=debug globally should not change this log level
    // unasked.
    logger: { level: process.env.SITEMIND_LOG_LEVEL ?? 'warn' },
    // See `server.maxUploadBytes` in the config: Fastify's default of 1 MB is
    // too little for a long page, and the right limit depends on your content.
    bodyLimit: cfg.server.maxUploadBytes,
    // Without this, `app.close()` keeps waiting for the hijacked SSE sockets,
    // and then Ctrl+C does not respond as long as a tab is open somewhere.
    forceCloseConnections: true,
    /**
     * Reclaim a socket that announces a body and then never sends it.
     *
     * Fastify disables Node's own request timeout, so a client that sends
     * headers with a `content-length` and then stalls holds its announced bytes
     * in the admission counter below for as long as the TCP connection lives.
     * Four such sockets were enough to lock out every real upload
     * indefinitely. The SSE routes hijack their reply before this can bite, so
     * a long-running answer is unaffected.
     */
    requestTimeout: 60_000,
    connectionTimeout: 60_000,
  });
  /**
   * A backstop behind `sanitizeHtml`.
   *
   * This app renders a language model's output, written about content from
   * somewhere else, straight into the DOM. The sanitizer is the real boundary,
   * but one allowlist regression should not become script execution. There is
   * no inline script and no external origin in this page, so the policy can be
   * this strict. `frame-ancestors` keeps the answer out of somebody else's
   * frame; `nosniff` keeps an uploaded body from being re-interpreted.
   */
  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('content-security-policy',
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; " +
      "connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
    reply.header('x-content-type-options', 'nosniff');
    reply.header('referrer-policy', 'no-referrer');
    return payload;
  });

  await app.register(fastifyStatic, { root: join(here, '..', 'public') });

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
    ollama,
    // Search can be broken while the index and the model are fine: the worker
    // runs separately and can OOM. Without this field the status bar stayed
    // green on an app that no longer answered a single question.
    search: searchWorker.health(),
  }));

  /* ---------------- receiving content ---------------- */


  const MCP_TOKEN = mcpToken?.trim() || null;

  /**
   * Everything that requires a token and is called by a script or an agent.
   *
   * As a plugin, so that the port split is a setting and not a structure:
   * without `machinePort` it hangs on the main app, with it it gets its own
   * listener. A NetworkPolicy or firewall targets a port and not a path, so
   * that second port is what you need when the shielding has to happen at
   * network level.
   */
  const machineRoutes: FastifyPluginAsync = async (scope) => {
  if (ACCESS_TOKEN) {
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
     */
    const MAX_INFLIGHT_BYTES = cfg.server.maxUploadBytes * (cfg.server.uploadConcurrency + 1);
    let inflightBytes = 0;
    /**
     * Token and source once, not per route. The guard was written out four
     * times and the source check three times, each with its own
     * `req as never` cast.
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
     * Authentication belongs in `onRequest`, ahead of everything else.
     *
     * Fastify's order is `onRequest` → body parsing → `preHandler`. With the
     * token checked in `preHandler`, an anonymous client could make the server
     * buffer and `JSON.parse` a whole `maxUploadBytes` body, and could charge
     * the admission counter below without ever presenting a token — four idle
     * sockets were enough to give every real upload a 429.
     */
    scope.addHook('onRequest', async (req, reply) => {
      if (!uploadRoute(req)) return;
      if (!authorized(req.headers.authorization, ACCESS_TOKEN)) {
        return reply.code(401).send({ error: 'Invalid token.' });
      }
      if (req.method !== 'POST') return;
      const bytes = announcedBytes(req.headers['content-length'], cfg.server.maxUploadBytes);
      if (!mayAdmit(inflightBytes, bytes, MAX_INFLIGHT_BYTES)) {
        reply.header('retry-after', '1');
        return reply.code(429).send({
          message: 'The server is busy. Please try again shortly.',
          code: 'error.busy',
        });
      }
      inflightBytes += bytes;
      // `onResponse` also fires on an aborted or failed request, so the counter
      // does not run away.
      reply.raw.once('close', () => { inflightBytes -= bytes; });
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

    scope.post('/api/upload/:source/check', async (req, reply) => {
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
        if (err instanceof QueueFullError) reply.header('retry-after', '1');
        return reply.code(err instanceof QueueFullError ? 429 : 500).send(describe(err));
      }
    });

    scope.post('/api/upload/:source', async (req, reply) => {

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
      const generation = connectionGeneration;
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
                noteOllamaFailure(err, generation);
                results.push({ url: item.url, id: item.id, status: 'failed', reason: describe(err).message });
              }
            }
          }));
          const failed = settled.find((r) => r.status === 'rejected');
          if (failed) throw (failed as PromiseRejectedResult).reason;
        }, abort.signal);
      } catch (err) {
        if (abort.signal.aborted) { reply.hijack(); return; }
        if (err instanceof QueueFullError) reply.header('retry-after', '1');
        return reply.code(err instanceof QueueFullError ? 429 : 500).send(describe(err));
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
        return reply.code(err instanceof QueueFullError ? 429 : 500).send(describe(err));
      }
    });

  }

  if (MCP_TOKEN) {
    // Stateless: a transport per request, `sessionIdGenerator: undefined`. A
    // proxy that knows nothing about sessions is enough for that, and so is a
    // restart between two calls.
    scope.addHook('preHandler', async (req, reply) => {
      // Match on the *routed* path, never on `req.url`: that one carries the
      // query string, so `POST /mcp?x=1` compared unequal here and walked
      // straight past the token while Fastify still routed it to the handler
      // below. The whole index was readable without credentials.
      if (routePath(req) !== '/mcp') return;
      // The same guard as with the write token, and therefore the same
      // function: this was written out separately here, and two copies of one
      // line drift apart.
      if (!authorized(req.headers.authorization, MCP_TOKEN)) {
        return reply.code(401).send({ error: 'Invalid token.' });
      }
    });
    scope.post('/mcp', async (req, reply) => {
      // A server *per request*, not one shared instance. `Protocol.connect`
      // stores the transport on the server it is called on, and closing one
      // transport runs `_onclose()`, which aborts every handler that instance
      // is running. With one shared server a quick `sitemind_list_sources` finishing
      // beside a slow `search` killed the search: no response was ever written
      // and the client hung until its own timeout.
      const abort = clientAbort(req, reply);
      const mcp = createMcpServer({ cfg, store, searchWorker, questions, signal: abort.signal });
      const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      reply.raw.on('close', () => void transport.close());
      await mcp.connect(transport);
      await transport.handleRequest(req.raw, reply.raw, req.body);
    });
  }
  };

  /**
   * One extra Fastify instance if the machine side gets its own port. It shares
   * the store and the search worker in-process: no second SQLite connection, no
   * second worker, no network hop.
   */
  const machine = machinePort === null ? null : Fastify({
    logger: { level: process.env.SITEMIND_LOG_LEVEL ?? 'warn' },
    bodyLimit: cfg.server.maxUploadBytes,
    forceCloseConnections: true,
  });
  await (machine ?? app).register(machineRoutes);

  /**
   * Reconnect manually, for example after `ollama serve` has been started after
   * all. Behind the write token: it cancels the backoff, fires probes and a
   * warmup embed at the model server, and reports the host and both model names
   * back. Everything else on this port only reads the index.
   */
  app.post('/api/ollama/reconnect', async (req, reply) => {
    if (!authorized(req.headers.authorization, ACCESS_TOKEN)) {
      return reply.code(401).send({ error: 'Invalid token.' });
    }
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    return connectOllama();
  });

  app.get('/api/search', async (req, reply) => {
    let q: string;
    try {
      q = question(req);
    } catch (err) {
      return reply.code(400).send(describe(err));
    }
    if (!q) return reply.code(400).send({ message: 'Parameter "q" is missing.', code: 'error.noquestion' });
    // Before the try, so that the catch sees it: an error from this request only
    // counts if the connection has not been rebuilt since.
    const generation = connectionGeneration;
    try {
      const abort = clientAbort(req, reply);
      const hits = await questions.run(() => search(q, cfg, searchWorker, sourceFilter(req), abort.signal), abort.signal);
      return {
        query: q,
        hits: buildCitations(hits),
        debug: hits.map((h) => ({ id: h.id, score: h.score, from: h.from })),
      };
    } catch (err) {
      if (req.raw.aborted || reply.raw.destroyed) { reply.hijack(); return; }
      noteOllamaFailure(err, generation);
      return reply.code(err instanceof QueueFullError ? 429 : 502).send(describe(err));
    }
  });

  /**
   * "The index is empty" is a dead end: it does not say *what* has to happen.
   * Since the app no longer fetches anything itself, that answer is short —
   * nothing has been pushed yet — but it does have to be there, and it has to
   * name the command.
   */
  const explainEmptyIndex = () =>
    emptyIndexHint(cfg.sources, (id) => store.countPages(id), Boolean(ACCESS_TOKEN));

  /**
   * The source choice from the query string: `?sources=a,b`. If it is missing it
   * means all — and that is deliberately not the same as an empty list. An id
   * that does not (any longer) exist we drop instead of returning zero results
   * for it: sources come and go, shared links stay.
   */
  const sourceFilter = (req: { query: unknown }): Set<string> | null =>
    readSourceFilter((req.query as { sources?: unknown }).sources, cfg.sources.map((s) => s.id));

  /**
   * The language the answer has to be written in, from `?lang=`. An unknown
   * code we ignore instead of passing it on: that would put strange text in the
   * system prompt, and that text comes from outside.
   */
  const answerLanguage = (req: { query: unknown }): string | undefined =>
    readLanguage((req.query as { lang?: unknown }).lang);

  const question = (req: { query: unknown }): string => readQuestion((req.query as { q?: unknown }).q);

  /** The main endpoint: sources first, then the answer token by token. */
  app.get('/api/ask', (req, reply) => {
    const mode = parseMode((req.query ?? {}) as Record<string, unknown>);
    const stream = openSse(reply);
    const abort = clientAbort(req, reply);
    // Record *which* connection this answer uses: an error that only comes back
    // after two minutes must not put a connection that has recovered in the
    // meantime back to offline.
    const generation = connectionGeneration;

    // A silent SSE stream is indistinguishable from a dead connection for an
    // intermediate proxy, and from a hang for the visitor. `/api/progress`
    // already had a heartbeat; this route did not.
    const heartbeat = setInterval(() => stream.comment('keepalive'), 15_000);

    void (async () => {
      try {
        await stream.send('mode', { mode });
        const q = question(req);
        if (!q) throw new AppError('error.noquestion', 'Ask a question first.');
        if (!ollama.ok) {
          // Without a code, so untranslated: this message names a host and
          // sometimes a command ("start `ollama serve`"). That is the next step
          // for whoever runs the app; translating it would make it unrecognizable.
          throw new AppError('', ollama.hint ? `${ollama.message} — ${ollama.hint}` : ollama.message);
        }
        // `stats()` counts every table just to answer "is there anything?".
        if (!store.hasChunks()) {
          // The extended version is for whoever runs the app and names the command;
          // that belongs in the log and not in the browser of a visitor.
          app.log.warn(explainEmptyIndex());
          throw new AppError('error.empty', 'There is nothing in the index yet.');
        }
        const lang = answerLanguage(req);
        // An Ollama model unloaded after `keepAlive` starts loading now, in
        // parallel with the search, instead of after it. Never awaited, never
        // an outage: `preloadChat` swallows its own errors.
        void preloadChat(cfg);
        // Only the search holds a slot of the shared search queue; the answer
        // waits in `answers`. See there.
        const hits = await questions.run(
          () => search(q, cfg, searchWorker, sourceFilter(req), abort.signal), abort.signal);
        if (!hits.length) {
          await stream.send('sources', []);
          await stream.send('token', { text: emptyAnswer(mode, lang) });
          await stream.send('done', { ok: true });
          return;
        }

        // Only the chunks the model actually gets are shown as a source —
        // otherwise there is a source in the list of which the model says
        // that it does not exist.
        const { messages, used } = await buildPrompt(q, hits, cfg, mode, lang);
        await stream.send('sources', buildCitations(used, { compact: true }));
        await answers.run(async () => {
          for await (const token of chatStream(cfg, messages, abort.signal)) {
            lastModelProgressAt = Date.now();
            await stream.token(token);
          }
        }, abort.signal);
        await stream.send('done', { ok: true });
      } catch (err) {
        if (!abort.signal.aborted) {
          noteOllamaFailure(err, generation);
          await stream.send('error', describe(err)).catch(() => {});
        }
      } finally {
        clearInterval(heartbeat);
        stream.end();
      }
    })();
  });

  /**
   * What the visitor gets to see: an English text plus a `code` the UI can
   * translate it with.
   *
   * Our own messages are written to be read and name the next step; those may
   * pass. Everything else that comes out of it is an internal error — a SQLite
   * message, a TypeError from a bug — and that belongs in the server log, not
   * in the browser: `server.host` is configurable and is not necessarily on
   * localhost.
   *
   * A `ModelError` has no code: those messages name hosts and commands
   * ("start `ollama serve`") and are for whoever runs the app, not for whoever
   * visits it. Translating would make the next step unrecognizable.
   */
  function describe(err: unknown): { message: string; code?: string; values?: Record<string, string | number> } {
    const { intern, ...payload } = describeError(err);
    // The log is the only place where the *real* message belongs: what is
    // returned above deliberately names no paths, table names or pieces of query.
    if (intern) app.log.error({ err }, 'unexpected error to the client');
    return payload;
  }

  /**
   * Ollama can still fall over *after* a successful connection. Without this the
   * status stays "connected" while every question fails, and it is never
   * retried.
   */
  /**
   * Increments on every successful connection. An error from a request that
   * started before that connection proves nothing about the current connection:
   * a question that ran into its deadline after 120 s while the reconnect at
   * t=15 s had already succeeded, still put the app on offline for everyone —
   * on the grounds of an error that was 105 seconds old.
   */
  let connectionGeneration = 0;

  function noteOllamaFailure(err: unknown, generation = connectionGeneration): void {
    const since = lastModelProgressAt === null ? null : Date.now() - lastModelProgressAt;
    const verdict = outageVerdict(err, generation, connectionGeneration, ollama.ok, since);
    if (verdict === 'none') return;
    const markOffline = () => {
      const e = err as ModelError;
      ollama = { ...ollama, ok: false, version: null, message: e.message, hint: e.hint ?? null };
      scheduleReconnect();
    };
    if (verdict === 'outage') return markOffline();
    // A timeout: slow or gone? `chatServerAnswers` never rejects.
    void chatServerAnswers(cfg).then((answering) => {
      if (outageAfterCheck(answering, generation, connectionGeneration, ollama.ok)) markOffline();
    });
  }

  /** The response socket also closes if the request body had already been fully received. */
  function clientAbort(req: FastifyRequest, reply: FastifyReply): AbortController {
    const abort = new AbortController();
    req.raw.once('aborted', () => abort.abort());
    reply.raw.once('close', () => { if (abortOnClose(reply.raw.writableFinished)) abort.abort(); });
    return abort;
  }

  function openSse(reply: FastifyReply) {
    reply.hijack();
    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive', 'x-accel-buffering': 'no',
    });
    const closed = new AbortController();
    reply.raw.once('close', () => closed.abort());
    const frames = {
      async send(event: string, data: unknown) {
        closed.signal.throwIfAborted();
        if (sseAfterWrite(reply.raw.write(sseFrame(event, data))) === 'wait') {
          // Waiting for `drain` with *only* the close signal meant: waiting
          // until the OS gives up on the TCP connection. A consumer that does
          // not read (a sleeping mobile tab, a proxy that hangs, TCP
          // zero-window) thereby kept one of the two answer slots occupied for
          // hours, and the heartbeat did not even notice because it skips the
          // write as soon as `writableNeedDrain` is set. A client that does not
          // read is indistinguishable from a dead connection, so treat it as one.
          try {
            await once(reply.raw, 'drain', {
              signal: AbortSignal.any([closed.signal, AbortSignal.timeout(SSE_WRITE_TIMEOUT_MS)]),
            });
          } catch (err) {
            // `destroy()` is needed: only after that does `close` fire, and only
            // *then* does `clientAbort` stop the work still hanging behind this stream.
            reply.raw.destroy();
            throw err;
          }
        }
      },
    };
    // Tokens that arrive in one tick leave as one frame; see `tokenCoalescer`.
    const tokens = tokenCoalescer((text) => frames.send('token', { text }));
    return {
      /** Any other event first flushes the tokens before it, to keep the order. */
      async send(event: string, data: unknown) {
        await tokens.flush();
        await frames.send(event, data);
      },
      token: tokens.push,
      comment(text: string) {
        if (mayHeartbeat(closed.signal.aborted, reply.raw.writableNeedDrain)) reply.raw.write(sseComment(text));
      },
      end() { if (!reply.raw.destroyed) reply.raw.end(); },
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

  /* ---------------- connection with the Ollama server ---------------- */

  const RECONNECT_INTERVAL_MS = 15_000;
  let reconnectTimer: NodeJS.Timeout | null = null;
  let connecting: Promise<ProviderStatus> | null = null;

  /**
   * Establishes the connection and only then starts indexing: without
   * embeddings there is nothing to index, and without a chat model nothing to
   * answer.
   *
   * `quiet` keeps the lines until the end and only prints them if the attempt
   * succeeds: a background retry does not need to repeat the same error message
   * every 15 seconds, but the *recovery* is news.
   */
  function connectOllama(opts: { quiet?: boolean } = {}): Promise<ProviderStatus> {
    // A manual /api/ollama/reconnect can coincide with the background attempt;
    // two concurrent warmups and log lines running through each other serve
    // nobody.
    if (connecting) return connecting;
    connecting = runConnect(opts).finally(() => {
      connecting = null;
    });
    return connecting;
  }



  async function runConnect({ quiet = false }: { quiet?: boolean }): Promise<ProviderStatus> {
    const buffer: string[] = [];
    const log = (line: string) => (quiet ? buffer.push(line) : console.log(line));
    const flush = () => buffer.splice(0).forEach((line) => console.log(line));

    try {
      ollama = await connect(cfg, (line) => log(`  ${line}`));
    } catch (err) {
      // `connect()` deliberately rethrows everything that is *not* a ModelError —
      // a bug in our own code must not be presented as "start ollama serve".
      // But that must not let it escape here either: this function is called
      // from `scheduleReconnect()` with `void`, and a rejection there is an
      // unhandledRejection that ends the whole process. Reachable with the
      // default settings: the warmup embed runs through the same WorkQueue as
      // the uploads, so during a bulk upload it gives `QueueFullError` — not a
      // ModelError.
      const message = describe(err).message;
      log(`\n  ⚠️  Connecting to the model server broke down: ${message}`);
      log(`      The site stays reachable; retrying every ${RECONNECT_INTERVAL_MS / 1000}s.\n`);
      flush();
      ollama = { ...ollama, ok: false, version: null, message, hint: null };
      if (!closing) scheduleReconnect();
      return ollama;
    }
    if (closing) return ollama;

    if (!ollama.ok) {
      log(`\n  ⚠️  ${ollama.message}${ollama.hint ? `\n      ${ollama.hint}` : ''}`);
      log(`      The site stays reachable; retrying every ${RECONNECT_INTERVAL_MS / 1000}s.\n`);
      buffer.length = 0;
      scheduleReconnect();
      return ollama;
    }
    // From here on the connection is healthy. Everything that started before
    // this point and fails later anyway no longer concerns *this* connection.
    connectionGeneration++;

    // Vectors off and FTS5 missing: then there is no way at all left to find a
    // chunk and the app answers every question with "nothing found". Each of
    // the two alone is survivable; together it is a dead product, and that must
    // not appear on screen as an ordinary empty index.
    if (!cfg.embed && !store.hasFts) {
      log(
        '\n  ⚠️  Search is completely disabled: there is no embed endpoint ("embed": null)\n' +
          `      and this Node (${process.version}) has no FTS5. Every question yields zero sources.\n` +
          '      Put an "embed" section back, or run on a Node that does have FTS5.\n',
      );
    } else if (!cfg.embed) {
      log(
        '  Search goes by keyword only: there is no embed endpoint, so no vectors.\n' +
          '      A page whose words do not occur in the question will not be found.',
      );
    }

    const stats = store.stats();
    // Nothing starts in the background here any more: the app fetches nothing.
    // Say that out loud, because a terminal that stays silent after startup is
    // indistinguishable from logging that is broken.
    const age = stats.lastIndexedAt === null ? '' : `, ${ageLabel(Date.now() - stats.lastIndexedAt)} old`;
    log(
      `  Index: ${stats.pages} page(s), ${stats.chunks} chunks${age}, ` +
        `${stats.sources.length} source(s).\n` +
        `      The app fetches nothing itself; content comes in via POST /api/upload/<source>.`,
    );
    if (!ACCESS_TOKEN) {
      log(
        `      SITEMIND_ACCESS_TOKEN is not set, so those routes do not exist — the index can\n` +
          `      only be read right now.`,
      );
    }
    for (const s of stats.sources) {
      if (s.pages === 0) log(`      Source "${s.id}" is still empty.`);
    }
    flush();
    return ollama;
  }

  function scheduleReconnect(): void {
    if (closing || reconnectTimer) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      // Second line of defense next to the try in `runConnect`: a rejection here
      // is an unhandledRejection, and Node ends the process on it.
      void connectOllama({ quiet: true }).catch((err) => {
        console.error(`  ⚠️  Background reconnect failed: ${describe(err).message}`);
      });
    }, RECONNECT_INTERVAL_MS);
    reconnectTimer.unref();
  }

  app.addHook('onClose', async () => {
    closing = true;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    await searchWorker.close();
    store.close();
  });
  warnIfNoFts(store.hasFts);
  return { app, machine, machinePort, connectModels: connectOllama, store };
}
