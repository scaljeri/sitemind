/**
 * The write side of the store, on a thread and a connection of its own.
 *
 * With a fast (GPU-class) embedder the main thread was the bottleneck of a
 * first upload: SQLite inserts, the group commit and the FTS rows ran on the
 * same thread as HTTP, JSON and the orchestration of every item. Here the
 * writes run in `writer-worker-main.ts`, on a full `Store` of its own — the
 * same `upsertPage`, the same group commit, the same revision bookkeeping, so
 * none of those rules exists twice. The main thread keeps its own connection
 * for reads (`pageState`, `findPage`, `stats`, `/check`): WAL lets readers
 * run beside the writer, and a read that waits for a round trip to another
 * thread would put back the latency this removes.
 *
 * Each caller still gets its own outcome once its group committed; the item
 * lock in `ingest.ts` is held around the `await`, so it is held until that
 * commit. A writer that dies fails what it had in flight — some of it may have
 * committed, and the next push's content hash sorts that out, as after any
 * crash — and the next write starts a fresh one. The process carries on.
 *
 * The checkpoint worker is started by the writer's store, from the writer
 * thread: that is the thread that commits, so it counts the commits and flags
 * the open transactions, exactly as the main thread used to. It stays a thread
 * of its own and is not folded into this one: a checkpoint ends in an fsync
 * that took 2–10 s on a Raspberry Pi 5's SD card, and on this thread every commit would
 * wait for it.
 */
import { Worker } from 'node:worker_threads';
import type { Chunk } from './chunk.js';
import type { CheckpointerOptions } from './checkpointer.js';
import type { GroupCommitOptions } from './group-commit.js';
import { EmbedDimensionConflict, type PageKey, type Store } from './store.js';
import { StoreWriterError } from './storage-error.js';
import { WRITER_CLOSE_MS } from './shutdown.js';
import type { RegisteredSource, SourceRegistration } from './source.js';

type UpsertPage = Parameters<Store['upsertPage']>[0];

/** What the writer's own `Store` is opened with; the tests shrink these. */
interface WriterStoreOptions {
  checkpointMs?: number;
  checkpointWorker?: boolean;
  checkpoint?: Partial<CheckpointerOptions>;
  groupCommit?: Partial<GroupCommitOptions>;
  vectorChanges?: { keep: number; every: number };
  busyTimeoutMs?: number;
}

/** An error as it crosses the thread boundary; the class matters to the caller. */
type WriteError =
  | { kind: 'dimension'; message: string; model: string; dim: number; known: number }
  | { kind: 'error'; message: string; name: string; code?: string; errcode?: number };

export function serializeWriteError(err: unknown): WriteError {
  if (err instanceof EmbedDimensionConflict) {
    return { kind: 'dimension', message: err.message, model: err.model, dim: err.dim, known: err.known };
  }
  const e = err instanceof Error ? err : new Error(String(err));
  // SQLite's result code crosses too: without it a full disk arrived on the
  // main thread as a bare Error, and `storageFailureReason` could not name it.
  const { code, errcode } = e as { code?: unknown; errcode?: unknown };
  return { kind: 'error', message: e.message, name: e.name,
    ...(typeof code === 'string' ? { code } : {}), ...(typeof errcode === 'number' ? { errcode } : {}) };
}

export function deserializeWriteError(err: WriteError): Error {
  // `indexPage` turns exactly this class into the error with the next step.
  if (err.kind === 'dimension') return new EmbedDimensionConflict(err.model, err.dim, err.known);
  const { code, errcode } = err;
  return Object.assign(new Error(err.message), { name: err.name,
    ...(code !== undefined ? { code } : {}), ...(errcode !== undefined ? { errcode } : {}) });
}

/**
 * The buffers that can move to the writer instead of being copied.
 *
 * A vector moves only when it owns its whole buffer: a `Float32Array` that is
 * a view on a larger one would take its neighbours with it, and they may
 * belong to another item. Each buffer once — reused vectors come from a map,
 * so two identical passages on one page share one object, and transferring a
 * buffer twice is a `DataCloneError`. The caller must not touch the vectors
 * afterwards; `indexPage` does not.
 */
export function transferableVectors(vectors: (Float32Array | undefined)[]): ArrayBuffer[] {
  const out = new Set<ArrayBuffer>();
  for (const v of vectors) {
    if (!v || !(v.buffer instanceof ArrayBuffer)) continue;
    if (v.byteOffset !== 0 || v.byteLength !== v.buffer.byteLength) continue;
    out.add(v.buffer);
  }
  return [...out];
}

/** How often a writer may die in a row before writes fail for good. */
export const MAX_WRITER_RESTARTS = 5;

/**
 * The error every write in flight gets when the writer thread dies. They were
 * sent but never answered: whether their group committed is unknown, and the
 * next push compares hashes and sends what is missing.
 */
export function writerCrashError(reason: string): Error {
  return new StoreWriterError(`The store writer stopped (${reason}); this item may not have been stored. Push it again.`, false);
}

/** What `/api/status` reports about the writer, next to the search worker. */
export interface WriterHealth {
  /** False once writes are refused until a restart. */
  ok: boolean;
  /** Crashes over the life of the process. */
  crashes: number;
  lastCrash: string | null;
  /** Set once the writer has stopped for good: the reason every write is refused. */
  stopped: string | null;
}

type Pending = { resolve: (value: unknown) => void; reject: (err: Error) => void };

export class StoreWriter {
  private worker: Worker | null = null;
  private sequence = 0;
  private pending = new Map<number, Pending>();
  private closed = false;
  /** Crashes since the last write that succeeded. */
  private restarts = 0;
  private stopped: StoreWriterError | null = null;
  /** Slot 0: the worker has closed its store (set there, waited on here). */
  private flags: Int32Array | null = null;
  /** For tests and `/api/status`-style diagnostics. */
  crashes = 0;
  lastCrash: string | null = null;

  constructor(private readonly dbPath: string, private readonly options: WriterStoreOptions = {}) {}

  /** Starts the thread ahead of the first write: tsx and the store take a few hundred ms to load on a Pi. */
  warm(): void {
    if (!this.closed && !this.stopped) this.ensure();
  }

  private ensure(): Worker {
    if (this.worker) return this.worker;
    const flags = new Int32Array(new SharedArrayBuffer(4));
    const worker = new Worker(new URL('./writer-worker.js', import.meta.url), {
      // The thread's name in `top -H` and /proc/<pid>/task/*/comm: which
      // thread sits in the kernel is the first question of every storage stall.
      name: 'store-writer',
      workerData: { dbPath: this.dbPath, options: this.options, flags: flags.buffer },
    });
    this.worker = worker;
    this.flags = flags;
    worker.on('message', ({ id, value, error }: { id: number; value?: unknown; error?: WriteError }) => {
      const call = this.pending.get(id);
      if (!call) return;
      this.pending.delete(id);
      if (error) call.reject(deserializeWriteError(error));
      else { this.restarts = 0; call.resolve(value); }
      if (!this.pending.size) worker.unref();
    });
    // One crash, one handling: Node emits `'error'` *and* `'exit'`.
    let handled = false;
    const crash = (reason: string) => {
      if (handled) return;
      handled = true;
      if (this.worker === worker) { this.worker = null; this.flags = null; }
      if (this.closed) {
        // Answers posted before the thread ended arrive before its exit; what
        // is still pending now never will.
        for (const call of this.pending.values()) call.reject(new Error('The store closed before this write was answered.'));
        this.pending.clear();
        return;
      }
      void worker.terminate();
      this.crashes++;
      this.lastCrash = reason;
      const err = writerCrashError(reason);
      for (const call of this.pending.values()) call.reject(err);
      this.pending.clear();
      if (++this.restarts > MAX_WRITER_RESTARTS) {
        this.stopped = new StoreWriterError(`The store writer stopped ${this.restarts}× in a row (${reason}); ` +
          'writes are refused until the app restarts. The server log has each crash.', true);
        console.error(`  ⚠️  ${this.stopped.message}`);
        return;
      }
      console.error(`  ⚠️  The store writer stopped (${reason}); the next write starts a new one.`);
    };
    worker.on('error', (err: unknown) => crash(err instanceof Error ? err.message : String(err)));
    worker.on('exit', (code) => crash(`exit ${code}`));
    // An idle writer must not keep a process alive; one with writes in flight must.
    worker.unref();
    return worker;
  }

  /**
   * For `/api/status`. A writer that stopped for good refused every write
   * while the status said all was well: the uploader saw internal errors and
   * nothing pointed at the thread.
   */
  health(): WriterHealth {
    return { ok: this.stopped === null, crashes: this.crashes, lastCrash: this.lastCrash, stopped: this.stopped?.message ?? null };
  }

  private call<T>(op: string, args: unknown, transfer: ArrayBuffer[] = []): Promise<T> {
    if (this.closed) return Promise.reject(new Error('The store is closed.'));
    if (this.stopped) return Promise.reject(this.stopped);
    const worker = this.ensure();
    const id = ++this.sequence;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      worker.ref();
      worker.postMessage({ id, op, args }, transfer);
    });
  }

  upsertPage(page: UpsertPage, chunks: Chunk[], vectors: Float32Array[]): Promise<void> {
    return this.call('upsert', { page, chunks, vectors }, transferableVectors(vectors));
  }

  updatePageMetadata(key: PageKey, url: string, updated: number | null, inputHash?: string): Promise<boolean> {
    return this.call('metadata', { key, url, updated, inputHash });
  }

  removePage(key: PageKey): Promise<boolean> {
    return this.call('remove', { key });
  }

  registerSource(source: RegisteredSource): Promise<SourceRegistration> {
    return this.call('source', source);
  }

  unregisterSource(id: string): Promise<{ removed: boolean; pages: number }> {
    return this.call('unregister', { id });
  }

  /** The writer store's group commits and checkpoints, through the thread; for tests. */
  stats(): Promise<{ groupCommits: number; checkpoints: number }> {
    return this.call('stats', {});
  }

  /** Test hook: end the writer thread the way an OOM would. */
  crashForTest(): Promise<number> | undefined {
    return this.worker?.terminate();
  }

  /**
   * Writes the pending group, closes the writer's store (its checkpoint worker
   * first, then its connection) and waits for that, synchronously — the main
   * connection closes right after this and has to be the last one, so that
   * SQLite checkpoints and deletes the WAL. The answers to the flushed group
   * are delivered once the event loop runs again.
   */
  close(timeoutMs = WRITER_CLOSE_MS): void {
    if (this.closed) return;
    this.closed = true;
    const worker = this.worker;
    const flags = this.flags;
    if (!worker || !flags) return;
    worker.postMessage({ id: 0, op: 'close', args: {} });
    const deadline = Date.now() + timeoutMs;
    while (Atomics.load(flags, 0) === 0) {
      const left = deadline - Date.now();
      if (left <= 0 || Atomics.wait(flags, 0, 0, left) === 'timed-out') break;
    }
    if (Atomics.load(flags, 0) === 0) {
      console.warn('  ⚠️  The store writer did not close in time; the WAL may stay behind.');
      void worker.terminate();
    }
  }
}
