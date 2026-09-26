import { parentPort } from 'node:worker_threads';
import { runExtractJob, serializeError, type ExtractJob } from './extract-job.js';

// One job at a time: the work is synchronous, so a second message simply waits
// in the port until the first one is done. The pool never sends one early.
parentPort!.on('message', ({ id, job }: { id: number; job: ExtractJob }) => {
  try {
    parentPort!.postMessage({ id, value: runExtractJob(job) });
  } catch (err) {
    parentPort!.postMessage({ id, error: serializeError(err) });
  }
});
