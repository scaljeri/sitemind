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
export interface Started { app: Closable; machine: Closable | null }

export interface Shutdown {
  /** Hand over the startup in progress, *before* awaiting it. */
  starting(startup: Promise<Started>): void;
  /** The signal handler. */
  onSignal(): void;
  /** Has a signal come in? Startup must then not start listening any more. */
  readonly requested: boolean;
}

export function createShutdown(
  exit: (code: number) => void,
  report: (message: string) => void = (m) => console.error(m),
): Shutdown {
  let startup: Promise<Started> | null = null;
  let requested = false;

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

  return {
    starting(p) { startup = p; },
    get requested() { return requested; },
    onSignal() {
      // A second signal is somebody who does not want to wait: honour it. The
      // first one is still closing, so this may leave a WAL behind — which is
      // what they asked for, and 130 says it was not a clean stop.
      if (requested) {
        report('  ⚠️  Second signal: exiting without waiting for the shutdown to finish.');
        exit(130);
        return;
      }
      requested = true;
      void close().then(() => exit(0), (err: Error) => {
        report(`  ⚠️  Shutting down failed: ${err.message}`);
        exit(1);
      });
    },
  };
}
