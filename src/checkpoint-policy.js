/**
 * When the checkpoint worker copies the WAL into the database, and when the
 * store gives up on it. Plain JavaScript on purpose: `checkpoint-worker.js`
 * imports it, and a worker that has to register tsx first costs a few hundred
 * milliseconds to start on a Pi — this one starts without any loader.
 */

/**
 * What the checkpoint worker should do on this tick.
 *
 * `passive` after writes, at most once per `intervalMs` — or at once when the
 * WAL file grew by `growthBytes` since the last checkpoint, so a burst cannot
 * outrun the interval. A passive checkpoint never takes the write lock, so it
 * can run while the main thread commits.
 *
 * `truncate` only when the writer has been idle for `idleAfterMs`, the last
 * passive checkpoint copied everything, and the file is larger than
 * `truncateAboveBytes`. A passive checkpoint reuses the WAL from its start but
 * never shrinks the file; TRUNCATE does, and it briefly holds the write lock —
 * which is why it waits for an idle writer and for a WAL that has nothing left
 * to copy, so that the lock is held for the length of a truncate and no more.
 *
 * `catch-up` instead of `passive` once the WAL in use (`walUsedBytes`: the
 * frames the last checkpoint found, times the page size — the file itself
 * never shrinks, so its size says nothing after a reset) is above
 * `catchUpAboveBytes`: see `catchUp()` in `checkpoint-worker.js`.
 *
 * `none` while the writer is in a burst — it committed within `quietMs` —
 * and the WAL file is still below `burstWalBytes`. Every checkpoint ends in
 * an fsync, and on ext4 an fsync is a journal commit: on a Raspberry Pi 5's SD card one
 * took 2–10 s, and for as long as it ran the *main* thread's appends to the
 * WAL sat in the kernel (`wait_transaction_locked`, `do_get_write_access`,
 * `ext4_da_get_block_prep`) — measured stalls of up to 8 s, and 1000
 * Confluence items in 23.6 s instead of 8.7 s. The card cannot write a
 * burst's ~150 MiB (WAL plus database) in the seconds the burst takes anyway;
 * the copy has to happen afterwards, and deferring it costs nothing but WAL
 * space. Durability does not change: a commit was never synced before a
 * checkpoint, and the kernel still writes the WAL back on its own. Past
 * `burstWalBytes` the rules above apply again, burst or not.
 *
 * @param {{
 *   dirty: boolean, sinceCheckpointMs: number, intervalMs: number,
 *   walBytes: number, walBytesAtCheckpoint: number, growthBytes: number,
 *   idleMs: number, idleAfterMs: number, lastComplete: boolean, truncateAboveBytes: number,
 *   walUsedBytes: number, catchUpAboveBytes: number, quietMs: number, burstWalBytes: number,
 * }} s
 * @returns {'none' | 'passive' | 'catch-up' | 'truncate'}
 */
export function nextCheckpoint(s) {
  if (s.dirty) {
    const due = s.sinceCheckpointMs >= s.intervalMs || s.walBytes - s.walBytesAtCheckpoint >= s.growthBytes;
    if (!due) return 'none';
    if (s.idleMs < s.quietMs && s.walBytes < s.burstWalBytes) return 'none';
    return s.walUsedBytes > s.catchUpAboveBytes ? 'catch-up' : 'passive';
  }
  if (s.lastComplete && s.idleMs >= s.idleAfterMs && s.walBytes > s.truncateAboveBytes) return 'truncate';
  return 'none';
}

/**
 * Should the store take checkpointing back onto its own connection?
 *
 * The worker is the only thing checkpointing once `wal_autocheckpoint` is 0 on
 * the writing connection, so a worker that died, hangs, or cannot keep up
 * would let the WAL grow without bound. Either sign moves the store back to
 * SQLite's automatic checkpoint (inside a commit, the stall this worker exists
 * to avoid) — a slower upload is better than a disk that fills up.
 *
 * @param {{ heartbeatAgeMs: number, staleMs: number, walBytes: number, hardLimitBytes: number }} s
 * @returns {'worker' | 'inline'}
 */
export function checkpointMode(s) {
  if (s.heartbeatAgeMs > s.staleMs) return 'inline';
  if (s.walBytes > s.hardLimitBytes) return 'inline';
  return 'worker';
}
