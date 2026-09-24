import { Worker } from 'node:worker_threads';
import type { AppConfig } from './config.js';
import type { Store, SourceStats } from './store.js';
import { QueueFullError } from './work-queue.js';

type Candidates = ReturnType<Store['searchCandidates']>;

/** Eén worker bezit de vectorkopie; geen grote matrices over de HTTP-thread versturen. */
/** Hoe vaak we een gestorven worker opnieuw opstarten voordat we het opgeven. */
const MAX_HERSTARTS = 5;

export class SearchWorker {
  private worker!: Worker;
  private sequence = 0;
  private stopped: Error | null = null;
  private closing = false;
  private herstarts = 0;
  /** De laatste crash, ook als de herstart lukte; `/api/status` toont hem. */
  private laatsteCrash: string | null = null;
  private pending = new Map<number, { resolve: (value: unknown) => void; reject: (err: Error) => void }>();
  constructor(private readonly cfg: AppConfig) {
    this.spawn();
  }

  private spawn(): void {
    this.worker = new Worker(new URL('./search-worker.js', import.meta.url), {
      workerData: {
        dbPath: this.cfg.dbPath,
        sources: this.cfg.sources,
        vectorCacheBytes: this.cfg.search.vectorCacheMiB * 1024 * 1024,
      },
    });
    this.worker.on('message', ({ id, value, error }) => {
      const call = this.pending.get(id);
      if (!call) return;
      if (error) call.reject(Object.assign(new Error(error.message), { name: error.name }));
      else call.resolve(value);
    });
    // Een dode worker was permanent dood: `stopped` werd gezet en nooit gewist,
    // dus elke vraag faalde de rest van de procesduur — terwijl `/api/status`
    // groen bleef, want die leest de store op de hoofdthread. De worker draagt
    // de vectormatrices, dus OOM is hier het waarschijnlijkste einde en juist
    // dát is herstelbaar: opnieuw beginnen levert een lege cache op.
    const stop = (err: Error) => {
      for (const call of this.pending.values()) call.reject(err);
      this.pending.clear();
      if (this.closing) { this.stopped = err; return; }
      this.laatsteCrash = err.message;
      if (this.herstarts >= MAX_HERSTARTS) {
        this.stopped = new Error(
          `De zoekworker is ${this.herstarts}× achter elkaar gestopt (${err.message}) en wordt niet opnieuw gestart.`,
        );
        console.error(`  ⚠️  ${this.stopped.message}`);
        return;
      }
      this.herstarts++;
      console.error(`  ⚠️  Zoekworker gestopt (${err.message}); herstart ${this.herstarts}/${MAX_HERSTARTS}.`);
      this.spawn();
    };
    this.worker.on('error', stop);
    this.worker.on('exit', (code) => {
      if (!this.closing) stop(new Error(`Search worker stopped (exit ${code}).`));
    });
  }

  /** Wat `/api/status` moet tonen: zoeken kan stuk zijn terwijl de index klopt. */
  health(): { ok: boolean; lastCrash: string | null; restarts: number } {
    return { ok: this.stopped === null, lastCrash: this.laatsteCrash, restarts: this.herstarts };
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
  async close(): Promise<void> {
    this.closing = true;
    await this.worker.terminate();
  }
}
