import type { AppConfig } from './config.js';
import { embed, ModelError } from './provider.js';
import { ModelOutputError } from './model.js';
import { setTimeout as delay } from 'node:timers/promises';

type Entry = {
  text: string;
  bytes: number;
  settled: boolean;
  signal?: AbortSignal;
  resolve: (vector: Float32Array) => void;
  reject: (error: unknown) => void;
  cancel: () => void;
  batch?: { controller: AbortController; entries: Entry[] };
};

/** Share document embeddings across item boundaries; question embeddings keep their own priority. */
export class EmbedBatcher {
  private pending: Entry[] = [];
  /** Kept alongside `pending`, so that `schedule()` does not sum it per text. */
  private pendingBytes = 0;
  private active = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private listeners = new Map<AbortSignal, { entries: Set<Entry>; abort: () => void }>();
  /** Measured cost of the server per UTF-8 byte; see `batchByteLimit`. */
  private msPerByte: number | null = null;
  /** When the last question embedding arrived (`performance.now()`); see `documentSlots`. */
  private lastQuestion: number | null = null;

  constructor(private readonly cfg: AppConfig) {}

  async run(texts: string[], signal?: AbortSignal): Promise<Float32Array[]> {
    signal?.throwIfAborted();
    return Promise.all(texts.map((text) => new Promise<Float32Array>((resolve, reject) => {
      const settle = () => {
        if (entry.settled) return false;
        entry.settled = true;
        if (signal) {
          const listener = this.listeners.get(signal);
          listener?.entries.delete(entry);
          if (listener && !listener.entries.size) {
            signal.removeEventListener('abort', listener.abort);
            this.listeners.delete(signal);
          }
        }
        return true;
      };
      const entry: Entry = { text, bytes: Buffer.byteLength(text), signal, settled: false,
        resolve: vector => { if (settle()) resolve(vector); },
        reject: error => { if (settle()) reject(error); },
        cancel: () => {
          entry.reject(signal?.reason);
          if (entry.batch) {
            if (entry.batch.entries.every((e) => e.settled)) entry.batch.controller.abort();
          } else {
            const at = this.pending.indexOf(entry);
            if (at !== -1) { this.pending.splice(at, 1); this.pendingBytes -= entry.bytes; }
          }
        } };
      if (signal) {
        let listener = this.listeners.get(signal);
        if (!listener) {
          const entries = new Set<Entry>();
          listener = { entries, abort: () => {
            for (const e of entries) e.cancel();
            this.listeners.delete(signal);
          } };
          this.listeners.set(signal, listener);
          signal.addEventListener('abort', listener.abort, { once: true });
        }
        listener.entries.add(entry);
        if (signal.aborted) { entry.cancel(); return; }
      }
      this.pending.push(entry);
      this.pendingBytes += entry.bytes;
      this.schedule();
    })));
  }

  /**
   * Marks a question before it queues for a slot, so that no new document
   * batch takes the slot that the first finishing batch frees.
   */
  noteQuestion() {
    this.lastQuestion = performance.now();
  }

  private slots(): number {
    return documentSlots(this.cfg.server.embedConcurrency,
      this.lastQuestion === null ? null : performance.now() - this.lastQuestion);
  }

  private schedule() {
    if (!this.pending.length || this.active >= this.slots()) return;
    const wait = flushDelayMs(this.pending.length, this.pendingBytes,
      this.cfg.server.embedBatchSize, this.byteLimit());
    if (wait === 0) {
      if (this.timer) { clearTimeout(this.timer); this.timer = null; }
      this.flush();
      return;
    }
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; this.flush(); }, wait);
  }

  private flush() {
    while (this.pending.length && this.active < this.slots()) {
      const entries = takeBatch(this.pending, this.cfg.server.embedBatchSize, this.byteLimit());
      for (const e of entries) this.pendingBytes -= e.bytes;
      const batch = { entries, controller: new AbortController() };
      entries.forEach((e) => { e.batch = batch; });
      this.active++;
      void this.execute(entries, batch.controller.signal).finally(() => {
        entries.forEach((e) => {
          if (!e.signal) return;
          const listener = this.listeners.get(e.signal);
          listener?.entries.delete(e);
          if (listener && !listener.entries.size) {
            e.signal.removeEventListener('abort', listener.abort);
            this.listeners.delete(e.signal);
          }
        });
        this.active--; this.schedule();
      });
    }
  }

  private byteLimit(): number {
    return batchByteLimit(this.msPerByte, this.cfg.server.embedBatchBytes);
  }

  private async execute(entries: Entry[], signal: AbortSignal): Promise<void> {
    const live = entries.filter((e) => !e.settled);
    if (!live.length) return;
    try {
      let vectors: Float32Array[] = [];
      for (let attempt = 0; ; attempt++) {
        const started = performance.now();
        try {
          vectors = await embed(this.cfg, live.map((e) => e.text), signal, 1);
          this.msPerByte = nextMsPerByte(this.msPerByte, performance.now() - started,
            live.reduce((sum, e) => sum + e.bytes, 0));
          break;
        }
        catch (err) {
          if (err instanceof ModelError && err.timedOut) {
            this.msPerByte = msPerByteAfterTimeout(this.msPerByte, performance.now() - started,
              live.reduce((sum, e) => sum + e.bytes, 0));
          }
          const wait = retryDelayMs(err, attempt, signal.aborted);
          if (wait === null) throw err;
          await delay(wait, undefined, { signal });
        }
      }
      live.forEach((e, i) => { if (!e.signal?.aborted) e.resolve(vectors[i]!); });
    } catch (err) {
      // One input that is too long or invalid must not drag the other items down with it.
      if (!signal.aborted && maySplit(err, live.length)) {
        const half = Math.ceil(live.length / 2);
        await this.execute(live.slice(0, half), signal);
        await this.execute(live.slice(half), signal);
      } else live.forEach((e) => e.reject(err));
    }
  }
}

/** How long after a question document batches keep one slot free; see `documentSlots`. */
export const QUESTION_WINDOW_MS = 30_000;

/**
 * How many embed slots document batches may hold at once: every slot, except
 * within `QUESTION_WINDOW_MS` of a question — then all but one, so that the
 * next question finds a free slot.
 *
 * Questions do have priority in the `WorkQueue`, but priority only reorders
 * what *waits*, and the batcher filled every slot itself, so nothing ever
 * waited that a question could overtake: during a bulk upload every search
 * waited for a whole document batch (measured: p50 219 → 1807 ms with a batch
 * of ~2 s). Keeping one slot free *permanently* fixed that and cost the upload
 * half its throughput at the default of two slots: measured against a server
 * that computes four requests in parallel, 1000 pages took -14 % instead of
 * the -49 % that the same code reached with all slots.
 *
 * So the slot is only kept free while questions are coming in. Measured on
 * 2026-09-28 against that stub: the batcher alone embeds 6000 texts in 3.4 s
 * instead of 6.2 s without questions and in the same 6.2 s with a question
 * every 500 ms (same latency); the whole app on a Pi 5 uploads 1000 pages
 * 12-28 % faster. Against a serial CPU-like stub throughput and question
 * latency stayed equal. The first
 * question after a quiet spell waits for the first document batch to finish —
 * the remainder of one batch, which `batchByteLimit` keeps at about two
 * seconds of wall time and on a GPU is tens of milliseconds — and from then on
 * the window keeps a slot free for the follow-ups. A search is usually one of
 * several: a visitor rephrases, an MCP agent searches in bursts.
 *
 * With a single slot there is nothing to keep free, and taking it away would
 * stop indexing altogether; there a question waits for at most one batch. That
 * is also the honest limit on a CPU embedder whatever this says: it computes
 * one request at a time, so a question sent in parallel waits inside the
 * server for the running batch anyway. `batchByteLimit` keeps that batch short.
 */
export function documentSlots(embedConcurrency: number, msSinceQuestion: number | null): number {
  if (embedConcurrency <= 1) return 1;
  const questionsRecent = msSinceQuestion !== null && msSinceQuestion < QUESTION_WINDOW_MS;
  return questionsRecent ? embedConcurrency - 1 : embedConcurrency;
}

/** How long one document batch should take at most; see `batchByteLimit`. */
export const BATCH_TARGET_MS = 2000;
/** The first batch, before anything is measured. */
export const FIRST_BATCH_BYTES = 8192;

/**
 * How many bytes of text the next document batch may carry: enough for about
 * `BATCH_TARGET_MS` at the measured speed, never more than `embedBatchBytes`.
 *
 * A question waits for the batch that is running at the model server when it
 * arrives — on a CPU embedder always, since that computes one request at a
 * time whatever `documentSlots` keeps free. A full batch of 32 chunks of bge-m3
 * on a Pi 5 is some 30 s, and questions during an upload waited that long
 * (measured: p50 19-37 s, p95 75-79 s). On a CPU the batch size costs no
 * throughput at all — measured with bge-m3 on a Raspberry Pi 5: 819-886 ms per text
 * for batches of 4, 8 and 32 alike — so the batch only has to be as large as
 * a GPU needs. There a request of 32 texts takes tens of milliseconds and this
 * limit never bites; it only shrinks batches on hardware where they are slow.
 * Measured per byte and not per text, because chunk lengths vary. One text
 * above the limit still goes on its own (`takeBatch`).
 *
 * The measurement is wall time as seen from here, so it includes the time a
 * batch waits inside the server behind our other batches. That is on purpose:
 * when `documentSlots` hands a serial CPU server a second batch, each batch
 * measures about twice as slow and the batches halve, so the work queued at
 * the server — what a question waits behind — stays at about
 * `BATCH_TARGET_MS` whether one slot is kept free or not.
 */
export function batchByteLimit(msPerByte: number | null, maxBytes: number): number {
  if (msPerByte === null) return Math.min(maxBytes, FIRST_BATCH_BYTES);
  return Math.max(1, Math.min(maxBytes, Math.floor(BATCH_TARGET_MS / Math.max(msPerByte, 1e-9))));
}

/** Moving average of the server's cost per byte, so one slow batch does not swing it. */
export function nextMsPerByte(previous: number | null, ms: number, bytes: number): number {
  const sample = ms / Math.max(1, bytes);
  return previous === null ? sample : previous * 0.7 + sample * 0.3;
}

/**
 * The cost per byte after a batch missed its deadline. Only successes fed the
 * average, so after a timeout the next batches were cut to the same size and
 * missed it too, until the halving in `maySplit` happened to get under it.
 * The time it ran is a lower bound of what the batch costs: the estimate rises
 * to at least that, so `batchByteLimit` shrinks the batches that follow.
 */
export function msPerByteAfterTimeout(previous: number | null, ms: number, bytes: number): number {
  return Math.max(nextMsPerByte(previous, ms, bytes), ms / Math.max(1, bytes));
}

/** How long a partial batch waits for company; see `flushDelayMs`. */
export const BATCH_WAIT_MS = 5;

/**
 * How long to wait before sending what is pending: `0` when it already fills a
 * whole batch, by count or by bytes, and a short wait otherwise so that the
 * texts of small concurrent uploads share one request.
 *
 * The wait used to apply unconditionally, also after every finished batch of
 * a page with hundreds of chunks: 5 ms of idle model server per batch, for
 * texts that were all there already.
 */
export function flushDelayMs(pendingCount: number, pendingBytes: number, maxCount: number, maxBytes: number): number {
  return pendingCount >= maxCount || pendingBytes >= maxBytes ? 0 : BATCH_WAIT_MS;
}

/** Backoff per attempt. Its length determines how often a retry happens. */
const BACKOFF_MS = [1000, 3000];

/**
 * May this embed attempt be retried, and after how many milliseconds?
 *
 * Only if the model server said nothing (connection error), was busy (429) or
 * fell over itself (5xx). A 400 or 422 is about the input and comes back
 * exactly the same on a retry; that one belongs to `maySplit`. So does a
 * `ModelOutputError` (a vector count or dimension that is off): its status is
 * `null` like a refused connection, but the server did answer.
 *
 * A timeout is not retried at the same size either. The server was working,
 * not gone — and is often still working on the abandoned request. Measured
 * with bge-m3 on a busy Raspberry Pi 5: a batch of 32 missed the 120 s deadline
 * three times running, 366 s for nothing, and a large page could never be
 * indexed. A smaller batch is what can finish; see `maySplit`.
 */
export function retryDelayMs(err: unknown, attempt: number, aborted: boolean): number | null {
  if (aborted) return null;
  if (!(err instanceof ModelError) || err instanceof ModelOutputError) return null;
  if (err.timedOut) return null;
  if (!(err.status === null || err.status === 429 || err.status >= 500)) return null;
  return BACKOFF_MS[attempt] ?? null;
}

/**
 * One input that is too long or invalid must not drag the other items of the
 * batch down with it; it is isolated by halving the batch. With one item there
 * is nothing left to split and the error belongs to that item.
 *
 * A timeout splits too: each half gets a deadline of its own, so on slow
 * hardware the batch shrinks until it fits in the deadline instead of failing
 * whole. One text that still does not fit is that item's error.
 */
export function maySplit(err: unknown, batchSize: number): boolean {
  if (batchSize <= 1 || !(err instanceof ModelError)) return false;
  return err.timedOut || [400, 413, 422].includes(err.status ?? 0);
}

/**
 * Takes the next batch off the queue. The `entries.length &&` guard is
 * essential: one text that on its own exceeds `maxBytes` goes alone, because
 * otherwise its turn never comes and the queue jams instead of failing.
 */
export function takeBatch<E extends { bytes: number }>(pending: E[], maxCount: number, maxBytes: number): E[] {
  let count = 0;
  let bytes = 0;
  const limit = Math.min(pending.length, maxCount);
  while (count < limit) {
    const next = pending[count]!;
    if (count > 0 && bytes + next.bytes > maxBytes) break;
    bytes += next.bytes;
    count++;
  }
  return count ? pending.splice(0, count) : [];
}

/** Keyed like the embed queue in `provider.ts`, so a copied config finds the same batcher. */
const batchers = new WeakMap<object, EmbedBatcher>();
function batcherFor(cfg: AppConfig): EmbedBatcher {
  const key = cfg.embed ?? cfg;
  let batcher = batchers.get(key);
  if (!batcher) { batcher = new EmbedBatcher(cfg); batchers.set(key, batcher); }
  return batcher;
}

export function embedDocuments(cfg: AppConfig, texts: string[], signal?: AbortSignal) {
  return batcherFor(cfg).run(texts, signal);
}

/**
 * A question's embedding: not batched, first in the queue, and it tells the
 * document batcher to keep a slot free for the questions after it
 * (`documentSlots`).
 */
export async function embedQuestion(cfg: AppConfig, text: string, signal?: AbortSignal): Promise<Float32Array> {
  batcherFor(cfg).noteQuestion();
  const [vector] = await embed(cfg, [text], signal, 0);
  return vector!;
}
