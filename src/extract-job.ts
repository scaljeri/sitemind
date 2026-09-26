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
  if (job.kind === 'document') return itemAsDocument(job.item);
  const { blocks, ...page } = extractPage(job.url, job.html);
  return { page, chunks: chunkPage({ ...page, blocks }, { chunk: job.chunk }) };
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
