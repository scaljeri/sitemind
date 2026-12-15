import { Worker } from 'node:worker_threads';
import { declaredSources, type AppConfig } from './config.js';
import type { Store } from './store.js';
import { QueueFullError } from './work-queue.js';
import type { SourceAccess } from './authz.js';
import { ModelOutputError } from './model.js';

type Candidates = ReturnType<Store['searchCandidates']>;
type Passages = ReturnType<Store['searchPassages']>;
type Chunks = ReturnType<Store['getChunks']>;
type Refs = ReturnType<Store['passageRefs']>;

/** One worker owns the vector copy; do not send large matrices over the HTTP thread. */
/** How often we restart a dead worker before we give up. */
const MAX_RESTARTS = 5;

/**
 * What has to happen when the search worker stops.
 *
 * `stop` when the app is shutting down: then stopping is the intention and
 * restarting would produce a loop. `giveUp` after too many attempts in a row,
 * because then it is not an incident but an error that keeps coming back.
 * Otherwise `restart`: the worker carries the vector matrices, so OOM is the
 * most likely ending here and that is exactly what is recoverable — starting
 * over yields an empty cache.
 */
export function restartDecision(
  shuttingDown: boolean,
  restarts: number,
  max: number,
  reason: string,
): { action: 'stop' } | { action: 'giveUp' | 'restart'; message: string } {
  if (shuttingDown) return { action: 'stop' };
  if (restarts >= max) {
    return {
      action: 'giveUp',
      message: `The search worker has stopped ${restarts}× in a row (${reason}) and will not be started again.`,
    };
  }
  return { action: 'restart', message: `Search worker stopped (${reason}); restart ${restarts + 1}/${max}.` };
}

export class SearchWorker {
  private worker!: Worker;
  private sequence = 0;
  private stopped: Error | null = null;
  private closing = false;
  private restarts = 0;
  /** The last crash, even if the restart succeeded; `/api/status` shows it. */
  private lastCrash: string | null = null;
  private pending = new Map<number, { resolve: (value: unknown) => void; reject: (err: Error) => void }>();
  constructor(private readonly cfg: AppConfig) {
    this.spawn();
  }

  private spawn(): void {
    this.worker = new Worker(new URL('./search-worker.js', import.meta.url), {
      workerData: {
        dbPath: this.cfg.dbPath,
        sources: declaredSources(this.cfg),
        vectorCacheBytes: this.cfg.search.vectorCacheMiB * 1024 * 1024,
      },
    });
    this.worker.on('message', ({ id, value, error }) => {
      const call = this.pending.get(id);
      if (!call) return;
      if (error) call.reject(error.name === 'ModelOutputError' ? new ModelOutputError(error.message)
        : Object.assign(new Error(error.message), { name: error.name }));
      else call.resolve(value);
    });
    // A dead worker was permanently dead: `stopped` was set and never cleared,
    // so every question failed for the rest of the process lifetime — while
    // `/api/status` stayed green, because that reads the store on the main
    // thread. The worker carries the vector matrices, so OOM is the most likely
    // ending here and that is exactly what is recoverable: starting over yields
    // an empty cache.
    // One crash, one restart. Node emits `'error'` *and* `'exit'` for the same
    // crash, so without this latch every crash spawned two replacements: memory
    // doubled at the exact moment the worker had just run out of it, the old
    // worker stayed alive as an orphan, and the restart budget of five was
    // spent after two and a half real crashes.
    const worker = this.worker;
    let handled = false;
    const stop = (err: Error) => {
      if (handled) return;
      handled = true;
      void worker.terminate();
      for (const call of this.pending.values()) call.reject(err);
      this.pending.clear();
      const decision = restartDecision(this.closing, this.restarts, MAX_RESTARTS, err.message);
      if (decision.action === 'stop') { this.stopped = err; return; }
      this.lastCrash = err.message;
      if (decision.action === 'giveUp') {
        this.stopped = new Error(decision.message);
        console.error(`  ⚠️  ${decision.message}`);
        return;
      }
      this.restarts++;
      console.error(`  ⚠️  ${decision.message}`);
      this.spawn();
    };
    this.worker.on('error', stop);
    this.worker.on('exit', (code) => {
      if (!this.closing) stop(new Error(`Search worker stopped (exit ${code}).`));
    });
  }

  /** What `/api/status` has to show: search can be broken while the index is fine. */
  health(): { ok: boolean; lastCrash: string | null; restarts: number } {
    return { ok: this.stopped === null, lastCrash: this.lastCrash, restarts: this.restarts };
  }

  private request<T>(method: string, args: unknown, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    if (this.stopped) return Promise.reject(this.stopped);
    if (this.pending.size >= 64) return Promise.reject(new QueueFullError());
    const id = ++this.sequence;
    const flag = new Int32Array(new SharedArrayBuffer(4));
    return new Promise<T>((resolve, reject) => {
      const finish = () => {
        this.pending.delete(id);
        signal?.removeEventListener('abort', abort);
      };
      const abort = () => {
        Atomics.store(flag, 0, 1);
        finish();
        reject(signal?.reason);
      };
      this.pending.set(id, {
        // A restart that goes on to serve a request has recovered, so the
        // budget starts over. Without this reset "five times in a row" quietly
        // means "five times ever": a worker that OOMs once a week and recovers
        // every time still gives up after a few weeks of uptime.
        resolve: (value) => { this.restarts = 0; finish(); resolve(value as T); },
        reject: (err) => { finish(); reject(err); },
      });
      signal?.addEventListener('abort', abort, { once: true });
      this.worker.postMessage({ id, method, args, cancellation: flag.buffer });
    });
  }

  searchCandidates(question: string, vector: Float32Array | null, limit: number, model: string,
    sources: Set<string> | null, signal?: AbortSignal): Promise<Candidates> {
    return this.request('search', { question, vector, limit, model, sources }, signal);
  }

  searchPassages(question: string, vector: Float32Array | null, limit: number, model: string,
    sources: Set<string> | null, refsFor = limit, signal?: AbortSignal, access?: SourceAccess): Promise<Passages> {
    return this.request('passages', { question, vector, limit, model, sources, refsFor, access }, signal);
  }

  passageRefs(ids: number[], signal?: AbortSignal): Promise<Refs> {
    return this.request('refs', { ids }, signal);
  }

  getChunks(ids: number[], signal?: AbortSignal, access?: SourceAccess): Promise<Chunks> {
    return this.request('chunks', { ids, access }, signal);
  }

  /**
   * Settles everything: what was pending is rejected, and what comes after
   * is refused. Before, a pending question hung forever (the worker that
   * would answer it is gone, and `exit` is ignored while closing), a new one
   * was posted to a terminated worker, and `health()` still said ok.
   */
  async close(): Promise<void> {
    this.closing = true;
    const err = this.stopped ?? new Error('Search worker closed');
    this.stopped = err;
    for (const call of this.pending.values()) call.reject(err);
    this.pending.clear();
    await this.worker.terminate();
  }
}
