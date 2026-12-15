import { parentPort } from 'node:worker_threads';
import { runExtractJob, serializeError, type ExtractJob } from './extract-job.js';

// One job at a time: the work is synchronous, so a second message simply waits
// in the port until the first one is done. The pool sends up to two at once
// (`JOBS_PER_WORKER`), so the waiting one may have been cancelled by the time
// it comes up: the pool sets its flag, and then it is skipped. The answer
// still goes back, because the pool matches answers in the order it sent.
parentPort!.on('message', ({ id, job, cancelled }: { id: number; job: ExtractJob; cancelled?: Int32Array }) => {
  if (cancelled && Atomics.load(cancelled, 0) === 1) {
    parentPort!.postMessage({ id, error: serializeError(new Error('The job was cancelled.')) });
    return;
  }
  try {
    const value = runExtractJob(job);
    // Vectors move instead of being copied; each has a buffer of its own.
    const transfer = job.kind === 'embeddings' ? (value as Float32Array[]).map((v) => v.buffer as ArrayBuffer) : [];
    parentPort!.postMessage({ id, value }, transfer);
  } catch (err) {
    parentPort!.postMessage({ id, error: serializeError(err) });
  }
});
