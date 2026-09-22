/** Korte LRU-cache met gedeeld werk; een vertrekkende bezoeker annuleert andere lezers niet. */
export class QueryCache<T> {
  private values = new Map<string, { expires: number; value: T }>();
  private pending = new Map<string, { controller: AbortController; users: number; done: boolean; promise: Promise<T> }>();
  constructor(private readonly capacity = 256, private readonly ttlMs = 300_000) {}

  get(key: string, load: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    const cached = this.values.get(key);
    if (cached && cached.expires > Date.now()) {
      this.values.delete(key);
      this.values.set(key, cached);
      return Promise.resolve(cached.value);
    }
    this.values.delete(key);
    let entry = this.pending.get(key);
    if (!entry) {
      const controller = new AbortController();
      entry = { controller, users: 0, done: false, promise: null as unknown as Promise<T> };
      const created = entry;
      entry.promise = Promise.resolve().then(() => load(controller.signal)).then((value) => {
        if (!controller.signal.aborted) {
          this.values.set(key, { value, expires: Date.now() + this.ttlMs });
          while (this.values.size > this.capacity) this.values.delete(this.values.keys().next().value!);
        }
        return value;
      }).finally(() => {
        created.done = true;
        if (this.pending.get(key) === created) this.pending.delete(key);
      });
      this.pending.set(key, entry);
    }
    const shared = entry;
    shared.users++;
    return new Promise<T>((resolve, reject) => {
      let finished = false;
      const finish = (work: () => void) => {
        if (finished) return;
        finished = true;
        signal?.removeEventListener('abort', cancel);
        shared.users--;
        if (!shared.users && !shared.done) {
          shared.controller.abort();
          if (this.pending.get(key) === shared) this.pending.delete(key);
        }
        work();
      };
      const cancel = () => finish(() => reject(signal?.reason));
      signal?.addEventListener('abort', cancel, { once: true });
      shared.promise.then((value) => finish(() => resolve(value)), (err) => finish(() => reject(err)));
    });
  }
}
