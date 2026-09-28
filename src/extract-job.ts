import type { AppConfig } from './config.js';
import { extractPage, ExtractionError, type ExtractedPage } from './extract.js';
import { chunkPage, type Chunk } from './chunk.js';
import { itemAsDocument, type UploadItem } from './upload.js';

/**
 * The CPU-bound half of ingesting one item, as plain data in and plain data
 * out, so that the same function runs inline and inside the extraction worker.
 *
 * `document` renders the item into the HTML that gets hashed and extracted —
 * for markdown that is the whole renderer. `chunks` is `extractPage` plus
 * `chunkPage`. Neither touches the store or the model, and that is what lets
 * them move off the main thread at all.
 */
export type ExtractJob =
  | { kind: 'document'; item: UploadItem }
  | { kind: 'chunks'; url: string; html: string; chunk: AppConfig['chunk'] };

/** The page without its blocks: after chunking nobody reads them, and they are the bulk. */
export type ExtractedChunks = { page: Omit<ExtractedPage, 'blocks'>; chunks: Chunk[] };

export type ExtractResult<J extends ExtractJob> = J extends { kind: 'document' } ? string : ExtractedChunks;

export function runExtractJob<J extends ExtractJob>(job: J): ExtractResult<J>;
export function runExtractJob(job: ExtractJob): string | ExtractedChunks {
  try {
    if (job.kind === 'document') return itemAsDocument(job.item);
    const { blocks, ...page } = extractPage(job.url, job.html, { stripTopLevelChrome: job.chunk.stripTopLevelChrome });
    return { page, chunks: chunkPage({ ...page, blocks }, { chunk: job.chunk }) };
  } catch (err) {
    throw asExtractionError(err);
  }
}

/**
 * A stack overflow is a property of the document, not a bug in the app.
 *
 * The text walks in `extract.ts` are iterative now, but a recursion anywhere
 * else — in a library, in a future change — hits a stack whose size differs
 * between the main thread and a worker. The same item then failed inline with
 * "internal error" and succeeded (or failed differently) above the off-thread
 * threshold. Turning it into an `ExtractionError` here, in the one function
 * both paths run, gives the uploader the same reason either way.
 */
export function asExtractionError(err: unknown): unknown {
  if (err instanceof RangeError && /call stack/i.test(err.message)) {
    return new ExtractionError('The document is nested too deeply to extract. Flatten the HTML or split the item.');
  }
  return err;
}

/**
 * How big the input of a job is, in characters. Rendering an item as `html` is
 * string concatenation, so that one never counts as big.
 */
export function jobSize(job: ExtractJob): number {
  if (job.kind === 'chunks') return job.html.length;
  return job.item.format === 'html' ? 0 : job.item.body.length;
}

/**
 * Worth a round trip to the worker? Below the threshold the job finishes in
 * less time than posting it and cloning the answer back — and a few
 * milliseconds on the main thread do not hold anyone up. Above it one page
 * held the event loop for 0.4–0.8 s, during which no question, no status poll
 * and no other upload got an answer.
 */
export function runsOffThread(size: number, threshold: number): boolean {
  return size >= threshold;
}

/**
 * An error as it crosses the worker boundary. `instanceof` does not survive
 * structured cloning, and `ExtractionError` has to stay an `ExtractionError`:
 * `describeError` shows its message to the uploader as the reason the item
 * failed, while any other error becomes an internal one.
 */
export type SerializedError = { message: string; extraction: boolean };

export function serializeError(err: unknown): SerializedError {
  return { message: err instanceof Error ? err.message : String(err), extraction: err instanceof ExtractionError };
}

export function deserializeError(err: SerializedError): Error {
  return err.extraction ? new ExtractionError(err.message) : new Error(err.message);
}
