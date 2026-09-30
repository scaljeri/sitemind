/**
 * What a failed write tells the uploader.
 *
 * Every storage failure used to reach the client as "Something went wrong
 * internally": a full disk, a database another process kept locked past the
 * busy timeout, a writer thread that had died for good. Each of those has a
 * next step for whoever runs the app, and none of them is a bug. Measured
 * with a disk that filled up halfway a push: 187 items failed, every one as an
 * internal error, and the log said "cannot rollback - no transaction is
 * active" instead of "database or disk is full".
 *
 * Pure, and without SQLite: it reads the fields `node:sqlite` puts on its
 * errors (`code`, `errcode`), which `store-writer.ts` carries across the
 * thread boundary for exactly this.
 */

/** The writer thread refused or lost a write; see `store-writer.ts`. */
export class StoreWriterError extends Error {
  override readonly name = 'StoreWriterError';
  constructor(message: string, readonly stopped: boolean) {
    super(message);
  }
}

// The primary result codes; `errcode` may carry an extended code in the high bits.
const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;
const SQLITE_IOERR = 10;
const SQLITE_FULL = 13;

/**
 * The reason an item failed to store, for the uploader's line — or `null`
 * when this is not a storage failure we can name, and stays internal.
 */
export function storageFailureReason(err: unknown): string | null {
  if (err instanceof StoreWriterError) return err.message;
  if (!err || typeof err !== 'object') return null;
  const { code, errcode } = err as { code?: unknown; errcode?: unknown };
  if (code !== 'ERR_SQLITE_ERROR' || typeof errcode !== 'number') return null;
  switch (errcode & 0xff) {
    case SQLITE_FULL:
      return 'the disk is full: the index could not be written. Free up space on the volume that holds the database and push again.';
    case SQLITE_IOERR:
      return 'a disk I/O error stopped the write to the index. Check the volume that holds the database (the server log has the details) and push again.';
    case SQLITE_BUSY:
    case SQLITE_LOCKED:
      return 'the database is locked: another process held its write lock longer than the busy timeout. ' +
        'Stop the other writer (a second app on the same database, a backup tool) and push again.';
    default:
      return null;
  }
}
