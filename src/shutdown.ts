/**
 * What SIGINT and SIGTERM do, without a process to kill.
 *
 * This lived inline in `server.ts`, where it could only be tested by sending a
 * real signal at the right millisecond. It had a hole exactly there: a signal
 * that arrived while `createApp` was still running found nothing to close,
 * exited on the spot, and left the store open with its WAL not checkpointed —
 * and `createApp` is the slow part of startup (it opens the store and prunes
 * sources that left the config).
 */
export interface Closable { close(): Promise<unknown> }

/**
 * The shutdown budget, in one place, because the parts used to disagree.
 *
 * Fastify (avvio) fails `close()` once `pluginTimeout` has passed — 10 s by
 * default — with "Plugin did not start in time" and runs the `onClose` hooks
 * regardless, so the store closed under items that were still writing and the
 * process exited 1. Meanwhile the upload `preClose` waited without a bound
 * for items in the writer's commit (a lock held by another process costs the
 * 5 s busy timeout, an SD card stall more), and the writer alone was given
 * 15 s to close. So: the upload drain has a bound of its own, and
 * `pluginTimeout` is the sum of every bounded step plus a margin.
 */
/** How long shutdown waits for upload items in flight before the store closes under them. */
export const UPLOAD_DRAIN_MS = 10_000;
/** How long `StoreWriter.close()` waits for the writer thread to flush and close. */
export const WRITER_CLOSE_MS = 15_000;
/** How long closing waits for the checkpoint worker's connection. */
export const CHECKPOINT_CLOSE_MS = 10_000;
/** Fastify's `pluginTimeout`: every step above, plus the search worker and a margin. */
export const CLOSE_BUDGET_MS = UPLOAD_DRAIN_MS + WRITER_CLOSE_MS + CHECKPOINT_CLOSE_MS + 5_000;

/**
 * Waits for `work` to settle, at most `ms`; returns how many had not settled.
 * Never rejects: a failed item is settled, and its caller reports it.
 */
export async function drainWithin(work: Promise<unknown>[], ms: number): Promise<number> {
  let settled = 0;
  const all = Promise.all(work.map((p) => p.then(() => { settled++; }, () => { settled++; })));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); });
  try {
    await Promise.race([all, bound]);
  } finally {
    clearTimeout(timer);
  }
  return work.length - settled;
}
export interface Started { app: Closable; machine: Closable | null }

export interface Shutdown {
  /** Hand over the startup in progress, *before* awaiting it. */
  starting(startup: Promise<Started>): void;
  /** The signal handler. */
  onSignal(): void;
  /**
   * Startup failed after `createApp` (a port in use): close what it opened
   * and exit 1. Throwing at the top level instead left the store, the writer
   * and the search worker open, so `index.db-wal` stayed behind.
   */
  fail(err: Error): void;
  /** Has a signal come in? Startup must then not start listening any more. */
  readonly requested: boolean;
}

/**
 * How long after the first signal another one counts as the same request.
 *
 * One stop request often arrives more than once. `pkill -f` or `kill -- -pgid`
 * on a `bash -c "tsx src/server.ts"` job signals the wrapper, the tsx launcher
 * and the app at once, and the launcher relays its copy to the app again
 * whenever the app's event loop is too busy to acknowledge within 30 ms — which
 * an upload in flight easily is. `npm start` forwards a terminal's Ctrl+C the
 * same way. Measured on 2026-09-29, `kill -INT -- -pgid` with an upload in
 * flight: 4 of 9 tries took the duplicate for "somebody who does not want to
 * wait", exited 130 and left `index.db-wal` behind. Those copies land within
 * tens of milliseconds; a person pressing Ctrl+C again because the stop takes
 * too long does so well after a second.
 */
export const DUPLICATE_SIGNAL_MS = 1000;

export function createShutdown(
  exit: (code: number) => void,
  report: (message: string) => void = (m) => console.error(m),
  now: () => number = Date.now,
): Shutdown {
  let startup: Promise<Started> | null = null;
  let requested = false;
  let firstAt = 0;

  async function close(): Promise<void> {
    // Wait until startup reaches a state that can be closed. A startup that
    // failed has nothing open that we could still close.
    const started = startup ? await startup.catch(() => null) : null;
    if (!started) return;
    // The machine port closes first: `app.close()` runs the onClose hook that
    // shuts the store, and an upload arriving after that writes into a
    // database that is already gone.
    if (started.machine) await started.machine.close();
    await started.app.close();
  }

  function stop(code: number): void {
    void close().then(() => exit(code), (err: Error) => {
      report(`  ⚠️  Shutting down failed: ${err.message}`);
      exit(1);
    });
  }

  return {
    starting(p) { startup = p; },
    get requested() { return requested; },
    onSignal() {
      // A second signal is somebody who does not want to wait: honour it. The
      // first one is still closing, so this may leave a WAL behind — which is
      // what they asked for, and 130 says it was not a clean stop.
      if (requested) {
        // The same request through another process; see `DUPLICATE_SIGNAL_MS`.
        if (now() - firstAt < DUPLICATE_SIGNAL_MS) return;
        report('  ⚠️  Second signal: exiting without waiting for the shutdown to finish.');
        exit(130);
        return;
      }
      requested = true;
      firstAt = now();
      stop(0);
    },
    fail(err) {
      report(`  ⚠️  ${err.message}`);
      // A signal is already closing everything and exits when it is done.
      if (requested) return;
      requested = true;
      firstAt = now();
      stop(1);
    },
  };
}
