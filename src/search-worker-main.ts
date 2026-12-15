import { parentPort, workerData } from 'node:worker_threads';
import { Store } from './store.js';

const store = new Store(workerData.dbPath, { vectorCacheBytes: workerData.vectorCacheBytes });
store.setSources(workerData.sources);
parentPort!.on('message', ({ id, method, args, cancellation }) => {
  try {
    const flag = new Int32Array(cancellation);
    const cancelled = () => Atomics.load(flag, 0) !== 0;
    if (cancelled()) return;
    // Search and nothing else. There used to be a `stats` branch here that
    // called `store.detailedStats()` — a LEFT JOIN with GROUP BY over every
    // chunk, hundreds of milliseconds on 800,000 rows. This thread handles
    // messages strictly serially, so for as long as that ran *every* question
    // stood still. `src/app.ts` asks its own main-thread store for those
    // numbers, so the branch was dead as well; an unknown method must say so
    // rather than quietly answer something else.
    let value: unknown;
    if (method === 'search') {
      value = store.searchCandidates(
        args.question, args.vector, args.limit, args.model, args.sources, undefined, cancelled,
      );
    } else if (method === 'passages') {
      value = store.searchPassages(
        args.question, args.vector, args.limit, args.model, args.sources, args.refsFor, undefined, args.access, cancelled,
      );
    } else if (method === 'refs') {
      value = store.passageRefs(args.ids);
    } else if (method === 'chunks') {
      value = store.getChunks(args.ids, undefined, args.access);
    } else {
      throw new Error(`Unknown search worker method "${method}".`);
    }
    parentPort!.postMessage({ id, value });
  } catch (err) {
    parentPort!.postMessage({ id, error: { message: (err as Error).message, name: (err as Error).name } });
  }
});
