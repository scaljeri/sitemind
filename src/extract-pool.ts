import { availableParallelism } from 'node:os';
import { Worker } from 'node:worker_threads';
import { ExtractionError } from './extract.js';
import { LocalModelError, ModelError } from './model.js';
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
 * At most three workers, and always one core left for the main thread: the
 * whole point is that the event loop keeps answering, and the embedding
 * requests, SQLite and the search worker need a core as well. Three, not two,
 * since a bulk upload sends every item here (`runsOffThread`): on the Pi 5's
 * four cores two workers were the bottleneck of a first upload with a fast
 * embedder (1000 Confluence items 7.8 → 7.5 s, Jira 8.0 → 7.6 s, medians of
 * two). With a CPU embedder on the same machine items arrive slowly and the
 * workers mostly sleep.
 */
export function poolSize(cores: number): number {
  return Math.max(1, Math.min(3, cores - 1));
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

/**
 * The error an embed job gets when its worker died or could not take it. The
 * response bytes moved to that worker and are gone, so the job cannot run
 * anywhere else; a `LocalModelError` (no status) is one the batcher retries,
 * which fetches the vectors again. Never re-post such a job: `postMessage`
 * with a detached buffer throws a `DataCloneError`, and inside the worker's
 * `'exit'` handler that was an uncaught exception that ended the process
 * without closing the store.
 */
export function embedLostError(reason: string): LocalModelError {
  return new LocalModelError(`The embedding response was lost before it was parsed (${reason}).`);
}

type Task = {
  job: ExtractJob;
  /** Set once the job is posted: a flag the worker reads before it starts the job. */
  cancelled?: Int32Array;
  resolve: (value: unknown) => void;
  reject: (err: unknown) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
  settled: boolean;
};

/** A worker and the tasks sent to it, oldest (the one running) first. */
type Slot = { worker: Worker; sent: { id: number; task: Task }[] };

/**
 * Jobs a worker holds at once: the one it runs plus one waiting in its port.
 * With one, a worker that finished sat idle until the main thread came round
 * to its answer and sent the next job — and during a bulk upload the main
 * thread is often inside a group commit for 15–25 ms. Measured on the Pi 5
 * with 1000 Jira items: workers 55 % busy, main thread 76 %, and 140 ms per
 * item waiting for extraction.
 */
export const JOBS_PER_WORKER = 2;

export class ExtractPool {
  private slots: Slot[] = [];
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
      // An embed response jumps the extraction jobs: it is a few
      // milliseconds of work, and a batch of vectors that waits here holds
      // up every item it belongs to. In order among themselves.
      if (job.kind === 'embeddings') {
        let at = 0;
        while (at < this.queue.length && this.queue[at]!.job.kind === 'embeddings') at++;
        this.queue.splice(at, 0, task);
      } else this.queue.push(task);
      this.pump();
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const task of this.queue.splice(0)) this.settle(task, () => task.reject(new Error('The extraction pool is closed.')));
    const slots = this.slots;
    this.slots = [];
    for (const slot of slots) {
      for (const { task } of slot.sent.splice(0)) this.settle(task, () => task.reject(new Error('The extraction pool is closed.')));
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
   * A waiting job is dropped, and so is one sent to a worker that has not
   * started it. One running cannot be interrupted — cheerio works
   * synchronously — so the caller is released now and the answer is thrown
   * away when it arrives; the size limits in `extractPage` bound how long that
   * takes.
   */
  private cancel(task: Task): void {
    const at = this.queue.indexOf(task);
    if (at !== -1) this.queue.splice(at, 1);
    // A job waiting in a worker's port has not started yet; the flag makes the
    // worker skip it instead of extracting a page nobody waits for.
    if (task.cancelled) Atomics.store(task.cancelled, 0, 1);
    this.settle(task, () => task.reject(task.signal!.reason));
  }

  /**
   * Starts every worker now instead of on the first job. A worker loads tsx,
   * cheerio and the renderer before it can take a job — a few hundred
   * milliseconds on a Pi — and a bulk upload hands every item to the pool
   * (`runsOffThread`), so the first second of an upload used to wait for
   * workers that were still booting.
   */
  warm(): void {
    while (!this.closed && this.slots.length < this.size) this.slots.push(this.spawn());
  }

  private pump(): void {
    while (this.queue.length && !this.closed) {
      let slot = pickSlot(this.slots.map((s) => s.sent.length), this.size, JOBS_PER_WORKER);
      if (slot === null) return;
      if (slot === this.slots.length) this.slots.push(this.spawn());
      const chosen = this.slots[slot]!;
      const task = this.queue.shift()!;
      const id = ++this.sequence;
      const entry = { id, task };
      chosen.sent.push(entry);
      chosen.worker.ref();
      task.cancelled = new Int32Array(new SharedArrayBuffer(4));
      // The response bytes of an embed job move to the worker; nobody on
      // this side reads them again.
      const job = task.job;
      const whole = job.kind === 'embeddings' && job.bytes.byteOffset === 0 && job.bytes.byteLength === job.bytes.buffer.byteLength;
      try {
        chosen.worker.postMessage({ id, job, cancelled: task.cancelled }, whole ? [job.bytes.buffer as ArrayBuffer] : []);
      } catch (err) {
        // A job that cannot be cloned fails alone; the pool and the process
        // carry on.
        chosen.sent.splice(chosen.sent.indexOf(entry), 1);
        if (!chosen.sent.length) chosen.worker.unref();
        this.settle(task, () => task.reject(job.kind === 'embeddings'
          ? embedLostError(err instanceof Error ? err.message : String(err)) : err));
      }
    }
  }

  private spawn(): Slot {
    const worker = new Worker(this.workerUrl);
    const slot: Slot = { worker, sent: [] };
    worker.on('message', ({ id, value, error }: { id: number; value?: unknown; error?: SerializedError }) => {
      // The worker answers in the order it was sent.
      if (slot.sent[0]?.id !== id) return;
      const { task } = slot.sent.shift()!;
      this.settle(task, () => (error ? task.reject(deserializeError(error)) : task.resolve(value)));
      if (!slot.sent.length) worker.unref();
      this.pump();
    });
    // One crash, one replacement: Node emits `'error'` *and* `'exit'` for the
    // same crash (see the same latch in `search-worker-client.ts`). The item
    // that was running fails; the jobs waiting behind it in that worker never
    // started and go back to the front of the queue — except embed jobs,
    // whose bytes went with the worker (`embedLostError`). The process and the
    // other items carry on, and the next job gets a fresh worker from `pump()`.
    let handled = false;
    const crash = (reason: string) => {
      if (handled) return;
      handled = true;
      void worker.terminate();
      const at = this.slots.indexOf(slot);
      if (at !== -1) this.slots.splice(at, 1);
      if (this.closed) return;
      this.crashes++;
      const [running, ...waiting] = slot.sent.splice(0);
      const lost = (task: Task) => task.job.kind === 'embeddings';
      if (running) {
        const err = lost(running.task) ? embedLostError(`extraction worker stopped: ${reason}`) : crashError(reason);
        this.settle(running.task, () => running.task.reject(err));
      }
      for (const { task } of waiting) {
        if (lost(task)) this.settle(task, () => task.reject(embedLostError(`extraction worker stopped: ${reason}`)));
        else delete task.cancelled;
      }
      this.queue.unshift(...waiting.map((w) => w.task).filter((t) => !t.settled));
      this.pump();
    };
    worker.on('error', (err: unknown) => crash(err instanceof Error ? err.message : String(err)));
    worker.on('exit', (code) => crash(`exit ${code}`));
    // An idle worker must not keep the process alive; a busy one must, or a
    // script awaiting its answer could exit underneath it. After the
    // listeners: adding the 'message' one refs the worker again, and a warmed
    // pool (`warm`) then kept every test process alive.
    worker.unref();
    return slot;
  }
}

/**
 * Which worker gets the next job: the index of the least loaded one below
 * `depth`, `loads.length` for a new worker (when every existing one is busy
 * and the pool is not full yet), or `null` when all are at `depth`. An idle
 * worker always goes first, then a new one, and only then a second job for a
 * busy one — a job queued behind another waits, a new worker does not.
 */
export function pickSlot(loads: number[], size: number, depth: number): number | null {
  let best = -1;
  for (let i = 0; i < loads.length; i++) if (loads[i]! < depth && (best === -1 || loads[i]! < loads[best]!)) best = i;
  if (best !== -1 && loads[best] === 0) return best;
  if (loads.length < size) return loads.length;
  return best === -1 ? null : best;
}

let shared: ExtractPool | null = null;

/** Starts the shared pool's workers ahead of the first upload; see `ExtractPool.warm`. */
export function warmExtractPool(): void {
  shared ??= new ExtractPool();
  shared.warm();
}

/** Items being ingested right now, across requests; see `runsOffThread`. */
let ingesting = 0;

/** Counts `work` as one item being ingested while it runs. */
export async function trackIngest<T>(work: () => Promise<T>): Promise<T> {
  ingesting++;
  try { return await work(); } finally { ingesting--; }
}

/**
 * Runs a job inline when it is small and nothing else is being ingested, and
 * in the shared pool otherwise; see `runsOffThread`. The pool is created on
 * first use, so a process that never sees a large item or a bulk upload never
 * starts a worker.
 */
export async function runJob<J extends ExtractJob>(job: J, signal?: AbortSignal,
  threshold = OFF_THREAD_CHARS): Promise<ExtractResult<J>> {
  signal?.throwIfAborted();
  if (!runsOffThread(jobSize(job), threshold, ingesting)) return runExtractJob(job);
  shared ??= new ExtractPool();
  return shared.run(job, signal);
}
