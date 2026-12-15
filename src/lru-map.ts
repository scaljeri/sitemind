/**
 * A Map with an upper bound, which moves an entry on read.
 *
 * Real LRU then, and not FIFO: without that move the bound throws away exactly
 * the statements of the startup path, and those are the hottest. The SQL
 * variation used to be unbounded because `IN` lists carried their placeholders
 * in the string — up to 8192 variants with the doubling candidate budget, at
 * 0.8 ms of compiling each. The read paths now pass a list as one JSON
 * parameter (`IN (SELECT value FROM json_each(?))`); the bound stays as the
 * guard against the next string that varies.
 *
 * A file of its own because two owners use it: the statement cache in
 * `store.ts` and the page-id lists in `vector-cache.ts`, and the second
 * importing from the first would make the two modules a cycle.
 */
export class LruMap<K, V> {
  private readonly items = new Map<K, V>();
  constructor(private readonly max: number) {}
  get size(): number { return this.items.size; }
  keys(): Iterable<K> { return this.items.keys(); }
  clear(): void { this.items.clear(); }
  get(key: K): V | undefined {
    const value = this.items.get(key);
    if (value === undefined) return undefined;
    this.items.delete(key);
    this.items.set(key, value);
    return value;
  }
  set(key: K, value: V): void {
    this.items.delete(key);
    if (!(this.max > 0)) return;
    if (this.items.size >= this.max) this.items.delete(this.items.keys().next().value!);
    this.items.set(key, value);
  }
}
