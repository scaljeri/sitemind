import { Worker } from 'node:worker_threads';
import type { AppConfig } from './config.js';
import type { Store, SourceStats } from './store.js';
import { QueueFullError } from './work-queue.js';

type Candidates = ReturnType<Store['searchCandidates']>;

/** Eén worker bezit de vectorkopie; geen grote matrices over de HTTP-thread versturen. */
export class SearchWorker {
  private worker: Worker;
  private sequence = 0;
  private stopped: Error | null = null;
  private pending = new Map<number, { resolve: (value: unknown) => void; reject: (err: Error) => void }>();
  constructor(cfg: AppConfig) {
    this.worker = new Worker(new URL('./search-worker.js', import.meta.url), {
      workerData: { dbPath: cfg.dbPath, sources: cfg.sources, vectorCacheBytes: cfg.search.vectorCacheMiB * 1024 * 1024 },
    });
    this.worker.on('message', ({ id, value, error }) => {
      const call = this.pending.get(id);
      if (!call) return;
      if (error) call.reject(Object.assign(new Error(error.message), { name: error.name }));
      else call.resolve(value);
    });
    const stop = (err: Error) => {
      this.stopped = err;
      for (const call of this.pending.values()) call.reject(err);
    };
    this.worker.on('error', stop);
    this.worker.on('exit', () => stop(new Error('Search worker stopped.')));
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
        resolve: (value) => { finish(); resolve(value as T); },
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

  detailedStats(signal?: AbortSignal): Promise<SourceStats[]> { return this.request('stats', {}, signal); }
  async close(): Promise<void> { await this.worker.terminate(); }
}
