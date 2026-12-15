/**
 * The store's side of `checkpoint-worker.js`: start it, tell it about commits,
 * watch that it keeps up, and close it before the store's own connection.
 */
import { Worker } from 'node:worker_threads';
import { checkpointMode } from './checkpoint-policy.js';
import { CHECKPOINT_CLOSE_MS } from './shutdown.js';

export interface CheckpointerOptions {
  /** A passive checkpoint at most this often after writes. */
  intervalMs: number;
  /** A passive checkpoint at once when the WAL file grew this much since the last one. */
  growthBytes: number;
  /** Idle writer for this long plus a WAL above `truncateAboveBytes`: truncate it. */
  idleAfterMs: number;
  truncateAboveBytes: number;
  /** WAL in use above this: catch up with the writer; see `nextCheckpoint`. */
  catchUpAboveBytes: number;
  /**
   * A writer that committed within this long is in a burst: no checkpoint
   * until it pauses, or until the WAL file reaches `burstWalBytes`. See
   * `nextCheckpoint`.
   */
  quietMs: number;
  burstWalBytes: number;
  /** How long a catch-up may hold back the group commits. */
  holdMs: number;
  /** No heartbeat for this long: the worker is gone or hangs; see `checkpointMode`. */
  staleMs: number;
  /** A WAL file larger than this: checkpointing goes back inline. */
  hardLimitBytes: number;
}

export const CHECKPOINTER_DEFAULTS: CheckpointerOptions = {
  intervalMs: 1000,
  growthBytes: 16 * 1024 * 1024,
  idleAfterMs: 10_000,
  truncateAboveBytes: 64 * 1024 * 1024,
  catchUpAboveBytes: 32 * 1024 * 1024,
  quietMs: 1000,
  burstWalBytes: 256 * 1024 * 1024,
  holdMs: 3000,
  staleMs: 60_000,
  hardLimitBytes: 512 * 1024 * 1024,
};

export class Checkpointer {
  private readonly worker: Worker;
  private readonly counters: Int32Array;
  private readonly beat: BigInt64Array;
  private failed: string | null = null;
  private closed = false;

  constructor(private readonly dbPath: string, private readonly options: CheckpointerOptions,
    onFailure: (reason: string) => void) {
    this.counters = new Int32Array(new SharedArrayBuffer(6 * 4));
    this.beat = new BigInt64Array(new SharedArrayBuffer(8));
    Atomics.store(this.beat, 0, BigInt(Date.now()));
    this.worker = new Worker(new URL('./checkpoint-worker.js', import.meta.url), {
      // No inherited `--import tsx`: the worker is plain JavaScript, and
      // loading tsx into it would only slow its start.
      execArgv: [],
      name: 'wal-checkpoint',
      workerData: {
        dbPath, shared: this.counters.buffer, heartbeat: this.beat.buffer,
        intervalMs: options.intervalMs, pollMs: Math.max(5, Math.min(250, options.intervalMs)),
        growthBytes: options.growthBytes, idleAfterMs: options.idleAfterMs,
        truncateAboveBytes: options.truncateAboveBytes,
        catchUpAboveBytes: options.catchUpAboveBytes, holdMs: options.holdMs,
        quietMs: options.quietMs, burstWalBytes: options.burstWalBytes,
      },
    });
    const fail = (reason: string) => {
      if (this.closed || this.released || this.failed) return;
      this.failed = reason;
      onFailure(reason);
    };
    this.worker.on('error', (err: Error) => fail(err.message));
    this.worker.on('exit', (code) => fail(`the checkpoint worker exited with code ${code}`));
    this.worker.on('message', (message: { warning?: string }) => {
      if (message.warning) console.warn(`  ⚠️  WAL checkpoint failed: ${message.warning}`);
    });
    // A checkpointer must never keep a process alive on its own. After the
    // listeners: adding a 'message' listener refs the worker again, and then a
    // store that was never closed (a failed test) kept its process up forever.
    this.worker.unref();
  }

  /** One more commit for the worker to pick up. */
  noteCommit(): void {
    Atomics.add(this.counters, 0, 1);
  }

  /**
   * The store is inside a write transaction. A writer stuck in the kernel
   * (see `nextCheckpoint`) commits nothing for seconds and would otherwise
   * look like one that paused — the very moment a checkpoint's fsync hurts
   * most.
   */
  noteTransaction(open: boolean): void {
    Atomics.store(this.counters, 5, open ? 1 : 0);
  }

  /** Passive checkpoints the worker ran. */
  get checkpoints(): number {
    return Atomics.load(this.counters, 1);
  }

  /** Is the worker catching up? Then group commits wait; see `catchUp()`. */
  holding(): boolean {
    return Atomics.load(this.counters, 4) === 1;
  }

  /** Catch-ups and TRUNCATEs that completed. */
  get resets(): number {
    return Atomics.load(this.counters, 2);
  }

  /** `worker` while it keeps up; see `checkpointMode`. */
  mode(walBytes: number, now = Date.now()): 'worker' | 'inline' {
    if (this.failed) return 'inline';
    return checkpointMode({
      heartbeatAgeMs: now - Number(Atomics.load(this.beat, 0)),
      staleMs: this.options.staleMs,
      walBytes,
      hardLimitBytes: this.options.hardLimitBytes,
    });
  }

  /**
   * Closes the worker's connection and waits for it, synchronously.
   *
   * The last connection to close is the one that checkpoints and deletes the
   * WAL. The store closes its own right after this returns; if the worker's
   * were still open, neither would be last-but-certain, and a process that
   * exits in between leaves `index.db-wal` behind. The wait is bounded: a
   * worker in the middle of a long checkpoint finishes it first.
   */
  /**
   * Lets go of the worker without waiting for it: for the fallback to inline
   * checkpoints, which runs inside a commit on the main thread. `close()`
   * there blocked that thread in `Atomics.wait` for as long as a hung worker
   * did not answer. The worker is asked to close and terminated after
   * `graceMs` if it has not. A later `close()` (the store's) still waits for
   * it, so the store's own connection stays the last one.
   */
  release(graceMs = 1000): void {
    if (this.closed || this.released) return;
    this.released = true;
    if (this.failed) { this.closed = true; void this.worker.terminate(); return; }
    this.worker.postMessage('close');
    setTimeout(() => {
      if (this.closed) return;
      if (Atomics.load(this.counters, 3) === 0) void this.worker.terminate();
    }, graceMs).unref();
  }
  private released = false;

  close(timeoutMs = CHECKPOINT_CLOSE_MS): void {
    if (this.closed) return;
    this.closed = true;
    if (this.failed) { void this.worker.terminate(); return; }
    if (!this.released) this.worker.postMessage('close');
    const deadline = Date.now() + timeoutMs;
    while (Atomics.load(this.counters, 3) === 0) {
      const left = deadline - Date.now();
      if (left <= 0 || Atomics.wait(this.counters, 3, 0, left) === 'timed-out') break;
    }
    if (Atomics.load(this.counters, 3) === 0) void this.worker.terminate();
  }
}
