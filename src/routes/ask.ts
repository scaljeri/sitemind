import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { search, buildCitations } from '../search.js';
import { buildPrompt, emptyAnswer, parseMode } from '../answer.js';
import { chatStream, preloadChat } from '../provider.js';
import { AppError, emptyIndexHint, readLanguage, readQuestion, readSourceFilter } from '../request.js';
import { clientAbort, openSse } from '../sse.js';
import type { AppContext } from './context.js';
import { effectiveFilter, visibleIds, withHelpSource } from '../auth.js';
import { visibleFor } from './auth.js';

/** The two question routes: `/api/search` (passages) and `/api/ask` (the answer). */
export function askRoutes(ctx: AppContext): FastifyPluginAsync {
  const { cfg, store, searchWorker, questions, answers, connection, describe, sendError } = ctx;

  /**
   * "The index is empty" is a dead end: it does not say *what* has to happen.
   * Since the app no longer fetches anything itself, that answer is short —
   * nothing has been pushed yet — but it does have to be there, and it has to
   * name the command.
   */
  const explainEmptyIndex = () =>
    emptyIndexHint(cfg.sources, (id) => store.countPages(id), Boolean(ctx.accessToken));

  /**
   * The source choice from the query string: `?sources=a,b`. If it is missing it
   * means all — and that is deliberately not the same as an empty list. An id
   * that does not (any longer) exist we drop instead of returning zero results
   * for it: sources come and go, shared links stay.
   */
  /**
   * Read against the *visible* ids, so a source this visitor may not see is
   * dropped exactly like one that does not exist; then narrowed to what they
   * may see, so "everything" means everything visible. Both inside the search
   * query, never after it.
   */
  const sourceFilter = (req: FastifyRequest): Set<string> | null => {
    const visible = visibleFor(cfg, ctx.auth, req);
    const requested = readSourceFilter((req.query as { sources?: unknown }).sources, visibleIds(cfg.sources, visible));
    // The help last: it is searched whatever was selected; see `withHelpSource`.
    return withHelpSource(effectiveFilter(requested, visible), cfg.help);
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
        const hits = await questions.run(() => search(q, cfg, searchWorker, sourceFilter(req), abort.signal), abort.signal);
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
      const stream = openSse(reply);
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
          const status = connection.status;
          if (!status.ok) {
            // Without a code, so untranslated: this message names a host and
            // sometimes a command ("start `ollama serve`"). That is the next step
            // for whoever runs the app; translating it would make it unrecognizable.
            throw new AppError('', status.hint ? `${status.message} — ${status.hint}` : status.message);
          }
          // `stats()` counts every table just to answer "is there anything?".
          // For a visitor who cannot see every source, "anything" means
          // anything they may see — otherwise the answer to "is the index
          // empty?" would differ by what is hidden. The per-source page
          // counts of `stats()` are cached and cheap.
          const visible = visibleFor(cfg, ctx.auth, req);
          const empty = visible === null
            ? !store.hasChunks()
            : !store.stats().sources.some((s) => visible.has(s.id) && s.pages > 0);
          const filter = sourceFilter(req);
          if (empty) {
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
            () => search(q, cfg, searchWorker, filter, abort.signal), abort.signal);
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
              connection.noteProgress();
              await stream.token(token);
            }
          }, abort.signal);
          await stream.send('done', { ok: true });
        } catch (err) {
          if (!abort.signal.aborted) {
            connection.noteFailure(err, generation);
            await stream.send('error', describe(err)).catch(() => {});
          }
        } finally {
          stopHeartbeat();
          stream.end();
        }
      })();
    });
  };
}
