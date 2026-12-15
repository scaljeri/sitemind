// The WAL checkpoint, on a thread and a connection of its own.
//
// SQLite's automatic checkpoint runs inside whichever COMMIT crosses
// `wal_autocheckpoint`, on the thread that commits — the main thread. Measured
// on a Raspberry Pi 5: 300 Confluence items write ~39 MiB of WAL, cross the 40 MiB
// threshold every run, and that one COMMIT froze the event loop for 1.5–6.5 s.
// A timer on the same thread only moved the stall. Here the copy runs on
// another thread through another connection; a PASSIVE checkpoint takes no
// write lock, so the main thread keeps committing while it runs.
//
// Plain JavaScript without tsx on purpose; see `checkpoint-policy.js`.
import { parentPort, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { statSync } from 'node:fs';
import { nextCheckpoint } from './checkpoint-policy.js';

const {
  dbPath, shared, heartbeat, intervalMs, pollMs, growthBytes, idleAfterMs, truncateAboveBytes, catchUpAboveBytes, holdMs, quietMs, burstWalBytes,
} = workerData;
// Slots: 0 commits (the store counts up), 1 checkpoints done, 2 catch-ups and
// truncates done, 3 closed (set by us, waited on by the store), 4 hold (set by
// us while catching up; the store defers its group commits while it is 1),
// 5 in a transaction (set by the store around every write transaction).
const counters = new Int32Array(shared);
const beat = new BigInt64Array(heartbeat);
const db = new DatabaseSync(dbPath);
// Never wait for a lock: a checkpoint that cannot run now runs on a later tick,
// and a TRUNCATE that waited would hold up the writer for as long as it waited.
db.exec('PRAGMA busy_timeout = 0');

let seen = Atomics.load(counters, 0);
let dirty = seen > 0;
let lastCommitAt = Date.now();
let lastCheckpointAt = 0;
let walAtCheckpoint = 0;
let lastComplete = false;
/** Frames in the WAL at the last checkpoint, in bytes; see `nextCheckpoint`. */
let walUsedBytes = 0;
const pageSize = db.prepare('PRAGMA page_size').get().page_size;

const walSize = () => { try { return statSync(`${dbPath}-wal`).size; } catch { return 0; } };

let lastLog = 0;
function checkpoint(mode) {
  const row = db.prepare(`PRAGMA wal_checkpoint(${mode})`).get();
  // `busy` 1: a reader or writer was in the way; `log` frames in the WAL,
  // `checkpointed` how many of them reached the database.
  if (row.log >= 0) { walUsedBytes = row.log * pageSize; lastLog = row.log; }
  return row.busy === 0 && row.log === row.checkpointed;
}

const pause = new Int32Array(new SharedArrayBuffer(4));
/** A pass that found fewer new frames than this is close enough to hold the writer for the last one. */
const CLOSE_FRAMES = 512;
const MAX_CONVERGE_PASSES = 8;

/**
 * Catches the checkpoint up with the writer, so the WAL is used from the top
 * again.
 *
 * Under a steady stream of commits a passive checkpoint is "complete" only for
 * the frames that existed when it *started*; the commits during its run leave
 * the WAL a little ahead every time, SQLite never gets to reuse it from the
 * top, and the file keeps growing (measured: ~100 MiB for 1000 Confluence
 * items, every pass complete). A RESTART would get there, but it holds the
 * write lock while it copies and syncs, and the main thread's next BEGIN
 * IMMEDIATE sat in the busy handler for up to 3.4 s.
 *
 * So: first passes without holding anybody up, each copying only what arrived
 * during the one before, until a pass finds few new frames. Then slot 4 asks
 * the store to defer its group commits (they wait on a timer, the event loop
 * keeps running, and `GroupCommit` bounds the wait) for one last short pass.
 * When no commit landed during that pass, the checkpoint has caught up and the
 * next commit starts the WAL from the top.
 */
function catchUp() {
  let previous = lastLog;
  for (let i = 0; i < MAX_CONVERGE_PASSES; i++) {
    checkpoint('PASSIVE');
    const fresh = lastLog - previous;
    previous = lastLog;
    if (fresh < CLOSE_FRAMES) break;
  }
  Atomics.store(counters, 4, 1);
  try {
    const until = Date.now() + holdMs;
    for (;;) {
      // Caught up only when no commit landed while this pass ran.
      const before = Atomics.load(counters, 0);
      if (checkpoint('PASSIVE') && Atomics.load(counters, 0) === before) {
        Atomics.add(counters, 2, 1);
        return true;
      }
      if (Date.now() >= until) return false;
      // The commit in flight when the flag went up; let it finish.
      Atomics.wait(pause, 0, 0, 5);
    }
  } finally {
    Atomics.store(counters, 4, 0);
  }
}

const timer = setInterval(() => {
  const now = Date.now();
  Atomics.store(beat, 0, BigInt(now));
  const commits = Atomics.load(counters, 0);
  if (commits !== seen) { seen = commits; dirty = true; lastCommitAt = now; }
  // A transaction that is still open is a writer at work, not a pause.
  if (Atomics.load(counters, 5) === 1) lastCommitAt = now;
  const walBytes = walSize();
  const action = nextCheckpoint({
    dirty, sinceCheckpointMs: now - lastCheckpointAt, intervalMs, walBytes, walBytesAtCheckpoint: walAtCheckpoint,
    growthBytes, idleMs: now - lastCommitAt, idleAfterMs, lastComplete, truncateAboveBytes,
    walUsedBytes, catchUpAboveBytes, quietMs, burstWalBytes,
  });
  if (action === 'none') return;
  try {
    if (action === 'passive' || action === 'catch-up') {
      // Commits that land while this runs are picked up on the next tick
      // through the counter; clearing first would lose them.
      dirty = false;
      lastComplete = checkpoint('PASSIVE');
      // A pass that ran while commits went on is "complete" for the frames it
      // saw and still leaves the WAL behind; only the held pass catches up.
      if (action === 'catch-up') lastComplete = catchUp() || lastComplete;
      // Not complete: commits or a reader held frames back. Next interval.
      if (!lastComplete) dirty = true;
      lastCheckpointAt = Date.now();
      walAtCheckpoint = walSize();
      Atomics.add(counters, 1, 1);
    } else {
      if (checkpoint('TRUNCATE')) Atomics.add(counters, 2, 1);
      // Whatever the outcome, not again until the next burst of writes.
      lastComplete = false;
      walAtCheckpoint = walSize();
    }
  } catch (err) {
    // SQLITE_BUSY and friends: a later tick tries again. Anything persistent
    // shows as a heartbeat that goes on while the WAL grows, and the store's
    // hard limit takes over (`checkpointMode`).
    parentPort.postMessage({ warning: err.message });
  } finally {
    Atomics.store(beat, 0, BigInt(Date.now()));
  }
}, pollMs);

parentPort.on('message', (message) => {
  if (message !== 'close') return;
  clearInterval(timer);
  try { db.close(); } finally {
    // The store waits on this slot before it closes its own connection, so
    // that its connection is the last one and deletes the WAL.
    Atomics.store(counters, 3, 1);
    Atomics.notify(counters, 3);
    parentPort.close();
  }
});
Atomics.store(beat, 0, BigInt(Date.now()));
