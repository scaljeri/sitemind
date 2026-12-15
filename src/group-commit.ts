/**
 * Group commit: many finished items, one SQLite commit.
 *
 * Every stored page used to be a transaction of its own. On a Raspberry Pi 5 with a fast
 * (GPU-class) embedder that made the commit itself the bottleneck: 1000 items
 * were 1000 commits. Gathering the items that finish within ~15 ms (at most 32)
 * into one `BEGIN IMMEDIATE` makes it ~140, with far less main-thread time
 * inside transactions (the measurements are in CLAUDE.md). With a CPU embedder
 * nothing changes: items then finish seconds apart and every group holds one.
 *
 * Each item still gets its own outcome. The runner puts a SAVEPOINT around
 * every item, so one item that throws rolls back only itself; the promise of
 * each caller settles with its own result or error, once the group committed.
 * The caller keeps its `(source, id)` lock until then — the lock is held
 * around the `await`, so a DELETE of the same item waits for the commit and
 * cannot run in between.
 *
 * The price: a crash loses at most the group that had not committed yet. Those
 * callers never received a result, and the next push re-sends them — the
 * content hash decides what is missing, as it does after any interrupted run.
 *
 * No SQLite in here, so the grouping rules are testable with a fake runner.
 */

export interface GroupCommitOptions {
  /** A group this large commits at once, without waiting for the timer. */
  maxItems: number;
  /** How long the first item of a group waits for company. */
  maxDelayMs: number;
  /**
   * The longest a group is held back while `hold()` says so — the checkpoint
   * worker catching up with the WAL. Bounded, so a worker that hangs slows
   * uploads down instead of stopping them.
   */
  maxHoldMs: number;
}

export const GROUP_COMMIT_DEFAULTS: GroupCommitOptions = { maxItems: 32, maxDelayMs: 15, maxHoldMs: 4000 };

/** One item's outcome inside a committed group. */
export type ItemOutcome = { ok: true; value: unknown } | { ok: false; error: unknown };

/**
 * Runs every piece of work of one group inside one transaction, isolating each
 * piece, and returns one outcome per piece in the same order. Throwing means
 * the group as a whole did not commit (BEGIN or COMMIT failed): every item then
 * fails with that error.
 */
type GroupRunner = (works: (() => unknown)[]) => ItemOutcome[];

/** Must the pending group be committed right now instead of on the timer? */
export function groupFull(pending: number, maxItems: number): boolean {
  return pending >= Math.max(1, maxItems);
}

/**
 * Commit now, or keep waiting because somebody asked for a quiet moment?
 * A hold is honoured until the oldest pending item has waited `maxHoldMs`.
 */
export function holdGroup(holding: boolean, oldestWaitedMs: number, maxHoldMs: number): boolean {
  return holding && oldestWaitedMs < maxHoldMs;
}

/** How often a held group looks again whether the hold is over. */
const HOLD_POLL_MS = 5;

export class GroupCommit {
  private pending: { work: () => unknown; resolve: (v: unknown) => void; reject: (e: unknown) => void; at: number }[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  /** How many groups committed; for tests and measurements. */
  groups = 0;

  constructor(
    private readonly run: GroupRunner,
    options: Partial<GroupCommitOptions> = {},
    /** Asks for a quiet moment; see `maxHoldMs`. */
    private readonly hold: () => boolean = () => false,
  ) {
    this.options = { ...GROUP_COMMIT_DEFAULTS, ...options };
  }
  private readonly options: GroupCommitOptions;

  get size(): number {
    return this.pending.length;
  }

  /** Queues `work`; the promise settles once the group it landed in committed. */
  enqueue<T>(work: () => T): Promise<T> {
    if (this.closed) return Promise.reject(new Error('The store is closed.'));
    return new Promise<T>((resolve, reject) => {
      this.pending.push({ work, resolve: resolve as (v: unknown) => void, reject, at: performance.now() });
      if (groupFull(this.pending.length, this.options.maxItems)) this.due();
      // Not unref'd: a pending group is work somebody awaits, and the process
      // must not exit before it has been written.
      else this.timer ??= setTimeout(() => this.due(), this.options.maxDelayMs);
    });
  }

  /** The group is due: commit it, unless a hold asks it to wait a little. */
  private due(): void {
    if (holdGroup(this.hold(), performance.now() - (this.pending[0]?.at ?? 0), this.options.maxHoldMs)) {
      if (this.timer) clearTimeout(this.timer);
      this.timer = setTimeout(() => this.due(), HOLD_POLL_MS);
      return;
    }
    this.flush();
  }

  /** Commits the oldest pending group, synchronously, hold or no hold. */
  flush(): void {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    if (!this.pending.length) return;
    // At most one group's worth per transaction. After a hold the queue can
    // be several groups long, and committing all of it at once held the main
    // thread for 1.1 s — the very stall the hold exists to avoid. The rest
    // follows on the next turn of the event loop.
    const batch = this.pending.splice(0, Math.max(1, this.options.maxItems));
    if (this.pending.length) this.timer = setTimeout(() => this.due(), 0);
    let outcomes: ItemOutcome[];
    try {
      outcomes = this.run(batch.map((entry) => entry.work));
      this.groups++;
    } catch (err) {
      for (const entry of batch) entry.reject(err);
      return;
    }
    batch.forEach((entry, i) => {
      const outcome = outcomes[i];
      if (outcome?.ok) entry.resolve(outcome.value);
      else entry.reject(outcome ? outcome.error : new Error('The group returned no outcome for this item.'));
    });
  }

  /** Writes the pending group and refuses new work: for `Store.close()`. */
  close(): void {
    while (this.pending.length) this.flush();
    this.closed = true;
  }
}
