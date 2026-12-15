import { parentPort, workerData } from 'node:worker_threads';
import { Store } from './store.js';
import { serializeWriteError } from './store-writer.js';

/**
 * The writer thread: a `Store` of its own that only writes. See
 * `store-writer.ts`. No vector cache: this store never searches.
 *
 * No 15 ms wait for company here. On the main thread that wait gathered the
 * pages that finished around the same time; on a thread that does nothing but
 * commit, the pages that arrive while one group commits *are* the next group,
 * and waiting on top of that only adds latency to every item. Measured on the
 * Pi, 1000 items with an instant embed stub, two runs each: Jira 7.03/8.49 s
 * with 15 ms against 6.70/6.91 s with 0, Confluence 7.13/9.65 s against
 * 7.36/6.95 s (5 ms fell in between).
 */
const store = new Store(workerData.dbPath, {
  ...workerData.options,
  groupCommit: { maxDelayMs: 0, ...workerData.options?.groupCommit },
  vectorCacheBytes: 0,
});
const flags = new Int32Array(workerData.flags);

const reply = (id: number, value: unknown) => parentPort!.postMessage({ id, value });
const fail = (id: number, err: unknown) => parentPort!.postMessage({ id, error: serializeWriteError(err) });

parentPort!.on('message', ({ id, op, args }: { id: number; op: string; args: any }) => {
  switch (op) {
    case 'upsert':
      // Through the group commit: the answer goes back once the group committed.
      store.upsertPageGrouped(args.page, args.chunks, args.vectors).then(() => reply(id, undefined), (err) => fail(id, err));
      return;
    case 'metadata':
      try { reply(id, store.updatePageMetadata(args.key, args.url, args.updated, args.inputHash)); } catch (err) { fail(id, err); }
      return;
    case 'remove':
      try { reply(id, store.removePage(args.key)); } catch (err) { fail(id, err); }
      return;
    case 'source':
      // This store never got `setSources`, so its `declared` list is empty and
      // it cannot see a config source of the same id. The main thread checks
      // against its own `sources()` before it sends (`registerSourceAsync`).
      try { reply(id, store.registerSource(args)); } catch (err) { fail(id, err); }
      return;
    case 'unregister':
      try { reply(id, store.unregisterSource(args.id)); } catch (err) { fail(id, err); }
      return;
    case 'stats':
      reply(id, { groupCommits: store.groupCommits, checkpoints: store.checkpoints });
      return;
    case 'close':
      try {
        // Flushes the pending group, closes the checkpoint worker, then this
        // connection.
        store.close();
      } finally {
        // One turn later: the flushed group's answers are posted from promise
        // callbacks, and a port closed before them would drop them.
        setImmediate(() => {
          Atomics.store(flags, 0, 1);
          Atomics.notify(flags, 0);
          parentPort!.close();
        });
      }
      return;
    default:
      fail(id, new Error(`Unknown writer operation "${op}".`));
  }
});
