import { parentPort, workerData } from 'node:worker_threads';
import { Store } from './store.js';

const store = new Store(workerData.dbPath, { vectorCacheBytes: workerData.vectorCacheBytes });
store.setSources(workerData.sources);
parentPort!.on('message', ({ id, method, args, cancellation }) => {
  try {
    const flag = new Int32Array(cancellation);
    const cancelled = () => Atomics.load(flag, 0) !== 0;
    if (cancelled()) return;
    const value = method === 'stats' ? store.detailedStats()
      : store.searchCandidates(args.question, args.vector, args.limit, args.model, args.sources, undefined, cancelled);
    parentPort!.postMessage({ id, value });
  } catch (err) {
    parentPort!.postMessage({ id, error: { message: (err as Error).message, name: (err as Error).name } });
  }
});
