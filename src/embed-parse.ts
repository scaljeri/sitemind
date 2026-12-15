/**
 * Turning an embed response into vectors, as plain data in and plain data out.
 *
 * Kept apart from the fetch so that `provider.embed` can parse *after* the
 * request gave its embed slot back. On a first upload with a fast embedder,
 * `JSON.parse` of the responses (32 × 1024 numbers each) plus
 * `Float32Array.from` and `normalize` took 1.3 s of the main thread for 1000
 * Confluence items, and all that time the slot sat idle while the server could
 * have been computing the next batch. Parsing in the extraction pool was
 * measured as well and gained nothing: the pool is busy with extraction during
 * exactly those uploads, and the parse queued behind it (embed wait per item
 * 22 → 120 ms).
 */
import { ModelError, ModelOutputError, normalize } from './model.js';

export type EmbedFormat = 'openai' | 'ollama';

export function dimensionError(model: string, dim: number, known: number): ModelOutputError {
  return new ModelOutputError(
    `Model "${model}" now yields ${dim} dimensions while the index contains ${known}. ` +
      `Restore the matching embedding model, or give the new model a different name in the config and push again.`,
  );
}

/** The parsed body of one embed response, validated, as unit vectors in input order. */
export function embeddingsFromJson(format: EmbedFormat, data: unknown, count: number): Float32Array[] {
  return format === 'ollama' ? fromOllama(data, count) : fromOpenAi(data, count);
}

/** The same from the raw response bytes. */
export function embeddingsFromBytes(format: EmbedFormat, bytes: Uint8Array, count: number): Float32Array[] {
  let data: unknown;
  try {
    data = JSON.parse(new TextDecoder().decode(bytes));
  } catch (err) {
    // A body cut off or garbled on the way, as `readJson` reported it before
    // the parse moved here: a `ModelError` without a status, which the
    // batcher retries — not a `ModelOutputError`, which it would not.
    throw new ModelError(`Could not read the model response: ${(err as Error).message}`);
  }
  return embeddingsFromJson(format, data, count);
}

/**
 * Every shape check a hostile or broken server can trip ends in a
 * `ModelOutputError`. A bare `TypeError` from `null.index` or `"x".every`
 * was an internal error to the uploader and, with its `null` status in the
 * wrong class, nothing the batcher could classify.
 */
function isNumberArray(value: unknown): value is number[] {
  return Array.isArray(value) && value.length > 0 && value.every((n) => typeof n === 'number' && Number.isFinite(n));
}

function fromOpenAi(body: unknown, count: number): Float32Array[] {
  const data = (body as { data?: unknown } | null)?.data ?? [];
  if (!Array.isArray(data)) throw new ModelOutputError('The model server gave no list of embeddings.');
  const rows = data as unknown[];
  if (rows.length !== count) {
    throw new ModelOutputError(
      `The model server gave ${rows.length} embeddings for ${count} texts.`,
      'Does this server actually serve an embedding model? A server that was started for generation has no /v1/embeddings.',
    );
  }
  // The OpenAI shape is allowed to return them in arbitrary order; `index` is
  // leading. Trusting the order silently couples the wrong vector to the wrong
  // chunk, and that is invisible from the outside.
  const vectors: Float32Array[] = new Array(count);
  rows.forEach((raw, i) => {
    const row = (raw !== null && typeof raw === 'object' ? raw : {}) as { embedding?: unknown; index?: unknown };
    const at = row.index ?? i;
    if (typeof at !== 'number' || !Number.isInteger(at) || at < 0 || at >= count || vectors[at] || !isNumberArray(row.embedding)) {
      throw new ModelOutputError(`Embedding ${String(at)} came back without a valid, unique vector.`);
    }
    vectors[at] = normalize(Float32Array.from(row.embedding));
  });
  // The same check as on the Ollama side. It was missing here, while the embed
  // batcher bundles texts across item boundaries: a batch with deviating
  // dimensions can then end up spread over two documents and look consistent
  // per document, after which the check in `indexPage` sees nothing.
  if (vectors.some((v) => v.length !== vectors[0]!.length)) {
    throw new ModelOutputError('The model server gave vectors with different dimensions within one batch.');
  }
  return vectors;
}

function fromOllama(body: unknown, count: number): Float32Array[] {
  const raw = (body as { embeddings?: unknown } | null)?.embeddings ?? [];
  if (!Array.isArray(raw)) throw new ModelOutputError('Ollama gave no list of embeddings.');
  if (raw.length !== count) {
    throw new ModelOutputError(`Ollama gave ${raw.length} embeddings for ${count} texts.`);
  }
  if (!raw.every(isNumberArray)) throw new ModelOutputError('Ollama gave invalid embedding vectors.');
  const vectors = raw as number[][];
  if (vectors.some((v) => v.length !== vectors[0]!.length)) {
    throw new ModelOutputError('Ollama gave invalid embedding vectors.');
  }
  return vectors.map((v) => normalize(Float32Array.from(v)));
}
