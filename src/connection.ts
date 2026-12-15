import type { AppConfig } from './config.js';
import type { Store } from './store.js';
import { connect, initialStatus, serverAnswers, type ProviderStatus } from './provider.js';
import { ModelError, type CallKind } from './model.js';
import { ageLabel, outageAfterCheck, outageVerdict } from './request.js';

export const RECONNECT_INTERVAL_MS = 15_000;

/**
 * What the connection needs from outside. `connect` and `serverAnswers` are
 * injectable so the generation gating and the retry path can be tested without
 * a model server; the app passes nothing and gets the real ones.
 */
export interface ConnectionDeps {
  /** Turns an error into the message that is logged; see `describe` in `routes/context.ts`. */
  describe: (err: unknown) => { message: string };
  connect?: typeof connect;
  serverAnswers?: typeof serverAnswers;
  reconnectIntervalMs?: number;
}

/**
 * The connection with the model server(s): the status, the reconnect loop and
 * the decision whether a failed request puts the app offline.
 *
 * Its own class and not a closure in `createApp`, so the generation gating and
 * the "catch everything, retry" rule can be called without Fastify.
 */
export class ModelConnection {
  /** Status of the connection with the model server(s); filled at startup. */
  status: ProviderStatus;

  /**
   * Increments on every successful connection. An error from a request that
   * started before that connection proves nothing about the current connection:
   * a question that ran into its deadline after 120 s while the reconnect at
   * t=15 s had already succeeded, still put the app on offline for everyone —
   * on the grounds of an error that was 105 seconds old.
   */
  generation = 0;

  /** When the chat server last delivered a token; see `outageVerdict`. */
  lastModelProgressAt: number | null = null;

  private closing = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private connecting: Promise<ProviderStatus> | null = null;
  private readonly connectFn: typeof connect;
  private readonly answersFn: typeof serverAnswers;
  private readonly intervalMs: number;

  constructor(
    private readonly cfg: AppConfig,
    private readonly store: Pick<Store, 'hasFts' | 'stats'>,
    /** Only for the startup line that says the upload routes do not exist. */
    private readonly hasAccessToken: boolean,
    private readonly deps: ConnectionDeps,
  ) {
    this.status = initialStatus(cfg, 'Not yet connected to the model server.');
    this.connectFn = deps.connect ?? connect;
    this.answersFn = deps.serverAnswers ?? serverAnswers;
    this.intervalMs = deps.reconnectIntervalMs ?? RECONNECT_INTERVAL_MS;
  }

  /** A token arrived: the chat server is alive, whatever a parallel timeout says. */
  noteProgress(): void {
    this.lastModelProgressAt = Date.now();
  }

  /**
   * Ollama can still fall over *after* a successful connection. Without this the
   * status stays "connected" while every question fails, and it is never
   * retried.
   *
   * `kind` is the kind of call that failed; without it, the kind the error
   * carries, and otherwise chat. A timed-out embed request used to be checked
   * against the chat host and excused by a recent chat token, so an embed host
   * on another machine that hung never went offline while chat was healthy.
   */
  noteFailure(err: unknown, generation = this.generation, kind?: CallKind): void {
    const call = kind ?? (err instanceof ModelError ? err.call : undefined) ?? 'chat';
    // `lastModelProgressAt` counts chat tokens: proof about the chat server only.
    const since = call !== 'chat' || this.lastModelProgressAt === null ? null : Date.now() - this.lastModelProgressAt;
    const verdict = outageVerdict(err, generation, this.generation, this.status.ok, since);
    if (verdict === 'none') return;
    const markOffline = () => {
      const e = err as ModelError;
      this.status = { ...this.status, ok: false, version: null, message: e.message, hint: e.hint ?? null };
      this.scheduleReconnect();
    };
    if (verdict === 'outage') return markOffline();
    // A timeout: slow or gone? `serverAnswers` never rejects.
    void this.answersFn(this.cfg, call).then((answering) => {
      if (outageAfterCheck(answering, generation, this.generation, this.status.ok)) markOffline();
    });
  }

  /** Reconnect manually: cancels the backoff and connects now. */
  reconnectNow(): Promise<ProviderStatus> {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    return this.connect();
  }

  /**
   * Establishes the connection and only then starts indexing: without
   * embeddings there is nothing to index, and without a chat model nothing to
   * answer.
   *
   * `quiet` keeps the lines until the end and only prints them if the attempt
   * succeeds: a background retry does not need to repeat the same error message
   * every 15 seconds, but the *recovery* is news.
   */
  connect(opts: { quiet?: boolean } = {}): Promise<ProviderStatus> {
    // A manual /api/ollama/reconnect can coincide with the background attempt;
    // two concurrent warmups and log lines running through each other serve
    // nobody.
    if (this.connecting) return this.connecting;
    this.connecting = this.runConnect(opts).finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  /** At shutdown: no new attempts, and a pending one is cancelled. */
  close(): void {
    this.closing = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
  }

  /** Is a background retry pending? For tests. */
  get reconnectPending(): boolean {
    return this.reconnectTimer !== null;
  }

  private async runConnect({ quiet = false }: { quiet?: boolean }): Promise<ProviderStatus> {
    const { cfg, store } = this;
    const buffer: string[] = [];
    const log = (line: string) => (quiet ? buffer.push(line) : console.log(line));
    const flush = () => buffer.splice(0).forEach((line) => console.log(line));

    try {
      this.status = await this.connectFn(cfg, (line) => log(`  ${line}`));
    } catch (err) {
      // `connect()` deliberately rethrows everything that is *not* a ModelError —
      // a bug in our own code must not be presented as "start ollama serve".
      // But that must not let it escape here either: this function is called
      // from `scheduleReconnect()` with `void`, and a rejection there is an
      // unhandledRejection that ends the whole process. Reachable with the
      // default settings: the warmup embed runs through the same WorkQueue as
      // the uploads, so during a bulk upload it gives `QueueFullError` — not a
      // ModelError.
      const message = this.deps.describe(err).message;
      log(`\n  ⚠️  Connecting to the model server broke down: ${message}`);
      log(`      The site stays reachable; retrying every ${this.intervalMs / 1000}s.\n`);
      flush();
      this.status = { ...this.status, ok: false, version: null, message, hint: null };
      if (!this.closing) this.scheduleReconnect();
      return this.status;
    }
    if (this.closing) return this.status;

    if (!this.status.ok) {
      log(`\n  ⚠️  ${this.status.message}${this.status.hint ? `\n      ${this.status.hint}` : ''}`);
      log(`      The site stays reachable; retrying every ${this.intervalMs / 1000}s.\n`);
      buffer.length = 0;
      this.scheduleReconnect();
      return this.status;
    }
    // From here on the connection is healthy. Everything that started before
    // this point and fails later anyway no longer concerns *this* connection.
    this.generation++;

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
    if (!this.hasAccessToken) {
      log(
        `      SITEMIND_ACCESS_TOKEN is not set, so those routes do not exist — the index can\n` +
          `      only be read right now.`,
      );
    }
    for (const s of stats.sources) {
      if (s.pages === 0) log(`      Source "${s.id}" is still empty.`);
    }
    flush();
    return this.status;
  }

  private scheduleReconnect(): void {
    if (this.closing || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      // Second line of defense next to the try in `runConnect`: a rejection here
      // is an unhandledRejection, and Node ends the process on it.
      void this.connect({ quiet: true }).catch((err) => {
        console.error(`  ⚠️  Background reconnect failed: ${this.deps.describe(err).message}`);
      });
    }, this.intervalMs);
    this.reconnectTimer.unref();
  }
}
