import type { AppConfig } from './config.js';
import { embed, ModelError } from './provider.js';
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

/** Deel documentembeddings over itemgrenzen; vraagembeddings houden hun eigen voorrang. */
class EmbedBatcher {
  private pending: Entry[] = [];
  private active = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private listeners = new Map<AbortSignal, { entries: Set<Entry>; abort: () => void }>();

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
            if (at !== -1) this.pending.splice(at, 1);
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
      }
      this.pending.push(entry);
      this.schedule();
    })));
  }

  private schedule() {
    if (this.timer || !this.pending.length || this.active >= this.cfg.server.embedConcurrency) return;
    // Ook kleine uploads vullen samen één batch; maximaal 5 ms extra wachttijd.
    this.timer = setTimeout(() => { this.timer = null; this.flush(); }, 5);
  }

  private flush() {
    while (this.pending.length && this.active < this.cfg.server.embedConcurrency) {
      const entries: Entry[] = [];
      let bytes = 0;
      while (this.pending.length && entries.length < this.cfg.server.embedBatchSize) {
        const next = this.pending[0]!;
        if (entries.length && bytes + next.bytes > this.cfg.server.embedBatchBytes) break;
        this.pending.shift(); entries.push(next); bytes += next.bytes;
      }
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

  private async execute(entries: Entry[], signal: AbortSignal): Promise<void> {
    const live = entries.filter((e) => !e.settled);
    if (!live.length) return;
    try {
      let vectors: Float32Array[] = [];
      for (let attempt = 0; ; attempt++) {
        try { vectors = await embed(this.cfg, live.map((e) => e.text), signal, 1); break; }
        catch (err) {
          const retry = err instanceof ModelError && (err.status === null || err.status === 429 || err.status >= 500);
          if (signal.aborted || !retry || attempt >= 2) throw err;
          await delay([1000, 3000][attempt]!, undefined, { signal });
        }
      }
      live.forEach((e, i) => { if (!e.signal?.aborted) e.resolve(vectors[i]!); });
    } catch (err) {
      // Eén te lange/ongeldige input mag de andere items niet mee laten mislukken.
      if (!signal.aborted && live.length > 1 && err instanceof ModelError && [400, 413, 422].includes(err.status ?? 0)) {
        const half = Math.ceil(live.length / 2);
        await this.execute(live.slice(0, half), signal);
        await this.execute(live.slice(half), signal);
      } else live.forEach((e) => e.reject(err));
    }
  }
}

const batchers = new WeakMap<AppConfig, EmbedBatcher>();
export function embedDocuments(cfg: AppConfig, texts: string[], signal?: AbortSignal) {
  let batcher = batchers.get(cfg);
  if (!batcher) { batcher = new EmbedBatcher(cfg); batchers.set(cfg, batcher); }
  return batcher.run(texts, signal);
}
