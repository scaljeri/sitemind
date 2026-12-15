import type { AppConfig } from './config.js';
import { extractPage, ExtractionError, type ExtractedPage } from './extract.js';
import { chunkPage, type Chunk } from './chunk.js';
import { itemAsDocument, type UploadItem } from './upload.js';
import { embeddingsFromBytes, type EmbedFormat } from './embed-parse.js';
import { ModelError, ModelOutputError } from './model.js';

/**
 * The CPU-bound half of ingesting one item, as plain data in and plain data
 * out, so that the same function runs inline and inside the extraction worker.
 *
 * `document` renders the item into the HTML that gets hashed and extracted —
 * for markdown that is the whole renderer. `chunks` is `extractPage` plus
 * `chunkPage`. `item` is both in one round trip, for an item the index has
 * never seen: its chunks are needed whatever the hash says. None of them
 * touches the store or the model, and that is what lets them move off the
 * main thread at all.
 */
export type ExtractJob =
  | { kind: 'document'; item: UploadItem }
  | { kind: 'chunks'; url: string; html: string; chunk: AppConfig['chunk'] }
  | { kind: 'item'; item: UploadItem; chunk: AppConfig['chunk'] }
  /** An embed response to vectors; see `embed-parse.ts`. */
  | { kind: 'embeddings'; format: EmbedFormat; bytes: Uint8Array; count: number };

/** The page without its blocks: after chunking nobody reads them, and they are the bulk. */
export type ExtractedChunks = { page: Omit<ExtractedPage, 'blocks'>; chunks: Chunk[] };

/** A rendered item and its chunks; see the `item` job. */
type RenderedItem = { document: string; extracted: ExtractedChunks };

export type ExtractResult<J extends ExtractJob> =
  J extends { kind: 'document' } ? string
    : J extends { kind: 'embeddings' } ? Float32Array[]
      : J extends { kind: 'item' } ? RenderedItem
        : ExtractedChunks;

export function runExtractJob<J extends ExtractJob>(job: J): ExtractResult<J>;
export function runExtractJob(job: ExtractJob): string | ExtractedChunks | Float32Array[] | RenderedItem {
  if (job.kind === 'embeddings') return embeddingsFromBytes(job.format, job.bytes, job.count);
  try {
    if (job.kind === 'document') return itemAsDocument(job.item);
    if (job.kind === 'item') {
      const document = itemAsDocument(job.item);
      return { document, extracted: chunksOf(job.item.url, document, job.chunk) };
    }
    return chunksOf(job.url, job.html, job.chunk);
  } catch (err) {
    throw asExtractionError(err);
  }
}

function chunksOf(url: string, html: string, chunk: AppConfig['chunk']): ExtractedChunks {
  const { blocks, ...page } = extractPage(url, html, { stripTopLevelChrome: chunk.stripTopLevelChrome });
  return { page, chunks: chunkPage({ ...page, blocks }, { chunk }) };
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
  if (job.kind === 'item') return job.item.body.length;
  if (job.kind === 'embeddings') return job.bytes.length;
  return job.item.format === 'html' ? 0 : job.item.body.length;
}

/**
 * Worth a round trip to the worker? Below the threshold the job finishes in
 * less time than posting it and cloning the answer back — and a few
 * milliseconds on the main thread do not hold anyone up. Above it one page
 * held the event loop for 0.4–0.8 s, during which no question, no status poll
 * and no other upload got an answer.
 *
 * With more than one item being ingested at once, every job goes: then the
 * main thread is the bottleneck and the workers are not. Measured on a first
 * upload of 1000 items with an instant embedder on a Raspberry Pi 5: the main thread
 * was 87 % busy, a third of it inline extraction of the 70–80 % of items below
 * 16 KiB, while both workers idled 70–90 % of the time. A lone item keeps the
 * old rule, so a small upload never starts a worker. A job of size 0 (an `html`
 * item's document: string concatenation) never goes — a round trip for
 * nothing, and during a bulk upload it waited behind real extraction.
 */
export function runsOffThread(size: number, threshold: number, ingesting = 1): boolean {
  return size >= threshold || (ingesting > 1 && size > 0);
}

/**
 * An error as it crosses the worker boundary. `instanceof` does not survive
 * structured cloning, and `ExtractionError` has to stay an `ExtractionError`:
 * `describeError` shows its message to the uploader as the reason the item
 * failed, while any other error becomes an internal one.
 */
export type SerializedError = {
  message: string;
  extraction: boolean;
  /** An embed response that failed to parse; see `embed-parse.ts`. */
  model?: { output: boolean; hint?: string; status: number | null; timedOut: boolean };
};

export function serializeError(err: unknown): SerializedError {
  const message = err instanceof Error ? err.message : String(err);
  // The batcher retries a `ModelError` without a status and not a
  // `ModelOutputError`, and the uploader reads both differently: the class has
  // to survive the boundary as much as `ExtractionError` does.
  if (err instanceof ModelError) {
    return { message, extraction: false,
      model: { output: err instanceof ModelOutputError, hint: err.hint, status: err.status, timedOut: err.timedOut } };
  }
  return { message, extraction: err instanceof ExtractionError };
}

export function deserializeError(err: SerializedError): Error {
  if (err.model) {
    return err.model.output ? new ModelOutputError(err.message, err.model.hint)
      : new ModelError(err.message, err.model.hint, err.model.status, err.model.timedOut);
  }
  return err.extraction ? new ExtractionError(err.message) : new Error(err.message);
}
