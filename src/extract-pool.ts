import { availableParallelism } from 'node:os';
import { Worker } from 'node:worker_threads';
import { ExtractionError } from './extract.js';
import {
  deserializeError, jobSize, runExtractJob, runsOffThread,
  type ExtractJob, type ExtractResult, type SerializedError,
} from './extract-job.js';

/**
 * Extraction off the main thread.
 *
 * Rendering, `extractPage` and `chunkPage` are synchronous and took 0.4–0.8 s
 * for a large page; on the main thread that is 0.4–0.8 s in which no question,
 * no status poll and no other upload is answered. The pure work lives in
 * `extract-job.ts`, so the worker and the inline path run the same function.
 */

/**
 * Inputs below this many characters stay on the main thread. Measured on a
 * (busy) Raspberry Pi 5, best of five: a 1 KiB page costs 4 ms either way, a
 * 16 KiB page 11 ms inline against 12 ms through a warm worker, 64 KiB 38
 * against 48 ms, 1 MiB 740 against 810 ms. The round trip is a few
 * milliseconds, so throughput barely differs; what differs is the event loop:
 * extracting that 1 MiB page inline blocked it for 740 ms, through the pool
 * the largest delay was 21 ms. Below 16 KiB the block is about 10 ms, which
 * nobody notices, and a small upload does not have to start a worker at all.
 */
export const OFF_THREAD_CHARS = 16 * 1024;

/**
 * At most two workers, and always one core left for the main thread: the
 * whole point is that the event loop keeps answering, and the embedding
 * requests, SQLite and the search worker need a core as well.
 */
export function poolSize(cores: number): number {
  return Math.max(1, Math.min(2, cores - 1));
}

/**
 * The error an item gets when its worker died under it. An `ExtractionError`,
 * because the item is the likeliest cause (a document big enough to run the
 * worker out of memory) and the uploader should see why it failed.
 */
export function crashError(reason: string): ExtractionError {
  return new ExtractionError(
    `The extraction worker stopped while processing this item (${reason}); the item was not indexed. ` +
      'If it is very large, split it into smaller documents.',
  );
}

type Task = {
  job: ExtractJob;
  resolve: (value: unknown) => void;
  reject: (err: unknown) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
  settled: boolean;
};

type Slot = { worker: Worker; task: Task | null; id: number };

export class ExtractPool {
  private idle: Slot[] = [];
  private busy = new Set<Slot>();
  private queue: Task[] = [];
  private sequence = 0;
  private closed = false;
  /** How many workers died while not being closed; for tests and diagnostics. */
  crashes = 0;

  constructor(
    private readonly size = poolSize(availableParallelism()),
    private readonly workerUrl: URL = new URL('./extract-worker.js', import.meta.url),
  ) {}

  run<J extends ExtractJob>(job: J, signal?: AbortSignal): Promise<ExtractResult<J>> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.closed) return Promise.reject(new Error('The extraction pool is closed.'));
    return new Promise((resolve, reject) => {
      const task: Task = { job, resolve: resolve as (value: unknown) => void, reject, signal, settled: false };
      if (signal) {
        task.onAbort = () => this.cancel(task);
        signal.addEventListener('abort', task.onAbort, { once: true });
      }
      this.queue.push(task);
      this.pump();
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const task of this.queue.splice(0)) this.settle(task, () => task.reject(new Error('The extraction pool is closed.')));
    const slots = [...this.idle, ...this.busy];
    this.idle = [];
    this.busy.clear();
    for (const slot of slots) {
      const task = slot.task;
      slot.task = null;
      if (task) this.settle(task, () => task.reject(new Error('The extraction pool is closed.')));
    }
    await Promise.all(slots.map((slot) => slot.worker.terminate()));
  }

  private settle(task: Task, finish: () => void): void {
    if (task.settled) return;
    task.settled = true;
    if (task.onAbort) task.signal!.removeEventListener('abort', task.onAbort);
    finish();
  }

  /**
   * A waiting job is dropped. A running one cannot be interrupted — cheerio
   * works synchronously — so the caller is released now and the answer is
   * thrown away when it arrives; the size limits in `extractPage` bound how
   * long that takes.
   */
  private cancel(task: Task): void {
    const at = this.queue.indexOf(task);
    if (at !== -1) this.queue.splice(at, 1);
    this.settle(task, () => task.reject(task.signal!.reason));
  }

  private pump(): void {
    while (this.queue.length && !this.closed) {
      let slot = this.idle.pop();
      if (!slot) {
        if (this.busy.size >= this.size) return;
        slot = this.spawn();
      }
      const task = this.queue.shift()!;
      slot.task = task;
      slot.id = ++this.sequence;
      this.busy.add(slot);
      slot.worker.ref();
      slot.worker.postMessage({ id: slot.id, job: task.job });
    }
  }

  private spawn(): Slot {
    const worker = new Worker(this.workerUrl);
    const slot: Slot = { worker, task: null, id: 0 };
    worker.on('message', ({ id, value, error }: { id: number; value?: unknown; error?: SerializedError }) => {
      const task = slot.task;
      if (!task || id !== slot.id) return;
      slot.task = null;
      this.settle(task, () => (error ? task.reject(deserializeError(error)) : task.resolve(value)));
      this.busy.delete(slot);
      this.idle.push(slot);
      // An idle worker must not keep the process alive; a busy one must,
      // or a script awaiting its answer could exit underneath it.
      worker.unref();
      this.pump();
    });
    // One crash, one replacement: Node emits `'error'` *and* `'exit'` for the
    // same crash (see the same latch in `search-worker-client.ts`). The item
    // that was running fails; the process and the other items carry on, and
    // the next job gets a fresh worker from `pump()`.
    let handled = false;
    const crash = (reason: string) => {
      if (handled) return;
      handled = true;
      void worker.terminate();
      this.busy.delete(slot);
      const at = this.idle.indexOf(slot);
      if (at !== -1) this.idle.splice(at, 1);
      if (this.closed) return;
      this.crashes++;
      const task = slot.task;
      slot.task = null;
      if (task) this.settle(task, () => task.reject(crashError(reason)));
      this.pump();
    };
    worker.on('error', (err: unknown) => crash(err instanceof Error ? err.message : String(err)));
    worker.on('exit', (code) => crash(`exit ${code}`));
    return slot;
  }
}

let shared: ExtractPool | null = null;

/**
 * Runs a job inline when it is small and in the shared pool otherwise; see
 * `runsOffThread`. The pool is created on first use, so a process that never
 * sees a large item never starts a worker.
 */
export async function runJob<J extends ExtractJob>(job: J, signal?: AbortSignal,
  threshold = OFF_THREAD_CHARS): Promise<ExtractResult<J>> {
  signal?.throwIfAborted();
  if (!runsOffThread(jobSize(job), threshold)) return runExtractJob(job);
  shared ??= new ExtractPool();
  return shared.run(job, signal);
}
