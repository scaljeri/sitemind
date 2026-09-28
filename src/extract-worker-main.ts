import { parentPort } from 'node:worker_threads';
import { runExtractJob, serializeError, type ExtractJob } from './extract-job.js';

// One job at a time: the work is synchronous, so a second message simply waits
// in the port until the first one is done. The pool never sends one early.
parentPort!.on('message', ({ id, job }: { id: number; job: ExtractJob }) => {
  try {
    const value = runExtractJob(job);
    // Vectors move instead of being copied; each has a buffer of its own.
    const transfer = job.kind === 'embeddings' ? (value as Float32Array[]).map((v) => v.buffer as ArrayBuffer) : [];
    parentPort!.postMessage({ id, value }, transfer);
  } catch (err) {
    parentPort!.postMessage({ id, error: serializeError(err) });
  }
});
