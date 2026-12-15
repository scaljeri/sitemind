import { withHelpSource } from '../config.js';
import type { FastifyPluginAsync } from 'fastify';
import { search, buildCitations } from '../search.js';
import { buildPrompt, emptyAnswer, parseMode } from '../answer.js';
import { requestRoles } from '../auth.js';
import { resolveSourceFilter } from '../authz.js';
import { chatStream, preloadChat } from '../provider.js';
import { AppError, emptyIndexHint, readLanguage, readQuestion } from '../request.js';
import { clientAbort, openSse } from '../sse.js';
import type { AppContext } from './context.js';

/** The two question routes: `/api/search` (passages) and `/api/ask` (the answer). */
/** `sseWriteTimeoutMs` exists for tests; the app uses the default. */
export function askRoutes(ctx: AppContext, options: { sseWriteTimeoutMs?: number } = {}): FastifyPluginAsync {
  const { cfg, store, searchWorker, questions, answers, connection, describe, sendError } = ctx;

  /**
   * "The index is empty" is a dead end: it does not say *what* has to happen.
   * Since the app no longer fetches anything itself, that answer is short —
   * nothing has been pushed yet — but it does have to be there, and it has to
   * name the command.
   */
  const explainEmptyIndex = () =>
    emptyIndexHint(store.sources(), (id) => store.countPages(id), Boolean(ctx.accessToken));

  /**
   * The source choice from the query string: `?sources=a,b`. If it is missing it
   * means all — and that is deliberately not the same as an empty list. An id
   * that does not (any longer) exist we drop instead of returning zero results
   * for it: sources come and go, shared links stay.
   */
  const sourceFilter = (req: { query: unknown }) => {
    const roles = requestRoles(req);
    const filter = resolveSourceFilter((req.query as { sources?: unknown }).sources, store.sources(), roles, ctx.sourceRoles);
    return { filter: withHelpSource(filter, cfg.help), access: roles ? { roles, overrides: ctx.sourceRoles } : undefined };
  };

  /**
   * The language the answer has to be written in, from `?lang=`. An unknown
   * code we ignore instead of passing it on: that would put strange text in the
   * system prompt, and that text comes from outside.
   */
  const answerLanguage = (req: { query: unknown }): string | undefined =>
    readLanguage((req.query as { lang?: unknown }).lang);

  const question = (req: { query: unknown }): string => readQuestion((req.query as { q?: unknown }).q);

  return async (app) => {
    app.get('/api/search', async (req, reply) => {
      let q: string;
      try {
        q = question(req);
      } catch (err) {
        return sendError(reply, err, 400);
      }
      if (!q) return reply.code(400).send({ message: 'Parameter "q" is missing.', code: 'error.noquestion' });
      // Before the try, so that the catch sees it: an error from this request only
      // counts if the connection has not been rebuilt since.
      const generation = connection.generation;
      try {
        const abort = clientAbort(req, reply);
        const started = performance.now();
        const { filter, access } = sourceFilter(req);
        const hits = filter !== null && filter.size === 0
          ? []
          : await questions.run(() => search(q, cfg, searchWorker, filter, abort.signal, undefined, access), abort.signal);
        req.log.debug({ hits: hits.length, ms: elapsed(started) }, 'search: done');
        return {
          query: q,
          hits: buildCitations(hits),
          debug: hits.map((h) => ({ id: h.id, score: h.score, from: h.from })),
        };
      } catch (err) {
        if (req.raw.aborted || reply.raw.destroyed) { reply.hijack(); return; }
        connection.noteFailure(err, generation);
        return sendError(reply, err, 502);
      }
    });

    /** The main endpoint: sources first, then the answer token by token. */
    app.get('/api/ask', (req, reply) => {
      const mode = parseMode((req.query ?? {}) as Record<string, unknown>);
      const stream = openSse(reply, options.sseWriteTimeoutMs);
      const abort = clientAbort(req, reply);
      // Record *which* connection this answer uses: an error that only comes back
      // after two minutes must not put a connection that has recovered in the
      // meantime back to offline.
      const generation = connection.generation;

      // A silent SSE stream is indistinguishable from a dead connection for an
      // intermediate proxy, and from a hang for the visitor. `/api/progress`
      // already had a heartbeat; this route did not.
      const stopHeartbeat = stream.heartbeat();

      void (async () => {
        try {
          await stream.send('mode', { mode });
          const q = question(req);
          if (!q) throw new AppError('error.noquestion', 'Ask a question first.');
          req.log.debug({ questionChars: q.length, mode, lang: answerLanguage(req) ?? null }, 'ask: received');
          const status = connection.status;
          if (!status.ok) {
            req.log.debug({ status: status.message }, 'ask: refused, the model connection is not ready');
            // Without a code, so untranslated: this message names a host and
            // sometimes a command ("start `ollama serve`"). That is the next step
            // for whoever runs the app; translating it would make it unrecognizable.
            throw new AppError('', status.hint ? `${status.message} — ${status.hint}` : status.message);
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
          const { filter, access } = sourceFilter(req);
          let step = performance.now();
          req.log.debug({ queued: questions.queued }, 'ask: waiting for a search slot');
          const hits = filter !== null && filter.size === 0
            ? []
            : await questions.run(() => {
              req.log.debug({ queueMs: elapsed(step), embeddingEnabled: Boolean(cfg.embed) }, 'ask: preparing question vector');
              step = performance.now();
              return search(q, cfg, searchWorker, filter, abort.signal, () => {
                req.log.debug({ embeddingMs: elapsed(step) }, 'ask: searching the index');
                step = performance.now();
              }, access);
            }, abort.signal);
          req.log.debug({ hits: hits.length, indexMs: elapsed(step) }, 'ask: search done');
          if (!hits.length) {
            await stream.send('sources', []);
            await stream.send('token', { text: emptyAnswer(mode, lang, cfg.answerLanguage) });
            await stream.send('done', { ok: true });
            return;
          }

          // Only the chunks the model actually gets are shown as a source —
          // otherwise there is a source in the list of which the model says
          // that it does not exist.
          const { messages, used } = await buildPrompt(q, hits, cfg, mode, lang);
          req.log.debug({
            passages: used.length,
            promptChars: messages.reduce((sum, m) => sum + m.content.length, 0),
          }, 'ask: prompt built');
          await stream.send('sources', buildCitations(used, { compact: true }));
          step = performance.now();
          req.log.debug({ queued: answers.queued }, 'ask: waiting for an answer slot');
          let tokens = 0;
          await answers.run(async () => {
            req.log.debug({ model: cfg.chat.model, host: cfg.chat.host, waitedMs: elapsed(step) },
              'ask: asking the model (a cold model loads first; that can take minutes)');
            step = performance.now();
            for await (const token of chatStream(cfg, messages, abort.signal)) {
              if (tokens++ === 0) req.log.debug({ ms: elapsed(step) }, 'ask: first token');
              connection.noteProgress();
              await stream.token(token);
            }
          }, abort.signal);
          req.log.debug({ tokens, ms: elapsed(step) }, 'ask: answer done');
          await stream.send('done', { ok: true });
        } catch (err) {
          // `destroyed` as well, as in `/api/search`: after the SSE write
          // timeout `openSse` destroys the socket, but `close` — and with it
          // `clientAbort` — only fires on a later tick, so the AbortError of
          // that timeout landed here as an "unexpected error" at error level.
          if (abort.signal.aborted || reply.raw.destroyed) {
            req.log.debug('ask: the browser closed the connection; stopped');
          } else {
            const described = describe(err);
            req.log.debug({
              errorName: err instanceof Error ? err.name : typeof err,
              code: described.code ?? null,
            }, 'ask: failed');
            connection.noteFailure(err, generation);
            await stream.send('error', described).catch(() => {});
          }
        } finally {
          stopHeartbeat();
          stream.end();
        }
      })();
    });
  };
}

function elapsed(since: number): number {
  return Math.round(performance.now() - since);
}
