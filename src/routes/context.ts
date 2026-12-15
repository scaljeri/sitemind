import type { FastifyBaseLogger, FastifyReply } from 'fastify';
import type { AppConfig } from '../config.js';
import type { Store } from '../store.js';
import type { SearchWorker } from '../search-worker-client.js';
import type { WorkQueue } from '../work-queue.js';
import type { ModelConnection } from '../connection.js';
import { describeError, errorReply } from '../request.js';

/** What `createApp` builds once and every route group shares. */
export interface AppContext {
  cfg: AppConfig;
  store: Store;
  searchWorker: SearchWorker;
  /** The shared *search* queue: site, `/api/search`, MCP. */
  questions: WorkQueue;
  /** The streaming answers, apart from `questions`; see `createApp`. */
  answers: WorkQueue;
  uploads: WorkQueue;
  connection: ModelConnection;
  authEnabled: boolean;
  /** Per-source role overrides from `KEYCLOAK_SOURCE_ROLES`. */
  sourceRoles: Readonly<Record<string, readonly string[]>>;
  /** The write token; `null` means the upload routes do not exist. */
  accessToken: string | null;
  /** The read token for `/mcp`; `null` means `/mcp` does not exist. */
  mcpToken: string | null;
  describe: (err: unknown) => ClientPayload;
  sendError: (reply: FastifyReply, err: unknown, fallback?: number) => FastifyReply;
}

export interface ClientPayload { message: string; code?: string; values?: Record<string, string | number> }

/**
 * The two error helpers, bound to the main app's log. Both instances log
 * through that one, as they did when these were closures in `createApp`.
 */
export function errorHelpers(log: FastifyBaseLogger): Pick<AppContext, 'describe' | 'sendError'> {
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
  function describe(err: unknown): ClientPayload {
    const { intern, ...payload } = describeError(err);
    // The log is the only place where the *real* message belongs: what is
    // returned above deliberately names no paths, table names or pieces of query.
    if (intern) log.error({ err }, 'unexpected error to the client');
    return payload;
  }

  /** An error as a reply; the decision lives in `errorReply`, this is only the wiring. */
  function sendError(reply: FastifyReply, err: unknown, fallback = 500): FastifyReply {
    const { status, headers, body, intern } = errorReply(err, fallback);
    if (intern) log.error({ err }, 'unexpected error to the client');
    return reply.code(status).headers(headers).send(body);
  }

  return { describe, sendError };
}
