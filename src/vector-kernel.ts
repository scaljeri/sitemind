/**
 * A WebAssembly SIMD dot product, and the memory the cached vectors live in.
 *
 * Why this exists: vector search is a dot product of the question against
 * every cached vector, and plain JavaScript does that one float at a time.
 * Measured on a Raspberry Pi 5 at 100,000 vectors of 1024 dimensions: 259 ms
 * per search in JS, 34 ms with an `f32x4` kernel. The kernel is assembled by
 * hand below — a few hundred bytes, no toolchain and no dependency.
 *
 * The kernel can only read its own linear memory, so the vectors have to *be*
 * there. Copying every block in before scoring gives a good part of the gain
 * back — the copy touches the same 400 MB the dot product does; measured on a
 * loaded Raspberry Pi 5, 20,000 blocks of 5 × 1024: 301 ms JS, 113 ms copied, 67-92 ms in
 * place — which is why the cache
 * keeps its matrices in a `VectorArena`: one `WebAssembly.Memory`, a bump
 * allocator, and compaction when enough of it has been freed. Blocks that are
 * *not* in the arena — an uncached page, a test fixture — are copied into a
 * scratch region first; that path is correct, just not the fast one.
 *
 * Two traps that are invisible until they bite:
 *
 * - `memory.grow()` detaches every `ArrayBuffer` view on the old memory. That
 *   is why an arena block holds an *offset* and hands out a fresh view from
 *   `matrix` on every access, and why nothing here keeps a typed array on
 *   `memory.buffer` across an allocation.
 * - The kernel accumulates in `f32`, the JS fallback in `f64`. The scores
 *   differ in the last bits, so two nearly-equal hits can swap places between
 *   the two paths. That is noise, not a ranking change; tests compare with a
 *   tolerance at the boundary rather than by exact order.
 *
 * If this Node build has no WebAssembly SIMD, `createArena()` returns `null`
 * and search falls back to the JS loop in `topKFromBlocks`.
 */

// Neither `@types/node` nor the libs in tsconfig declare `WebAssembly`, so the
// handful of members used here are typed by hand.
interface WasmMemory { readonly buffer: ArrayBuffer; grow(pages: number): number }
type WasmModule = object;
interface WasmApi {
  validate(bytes: Uint8Array): boolean;
  Module: new (bytes: Uint8Array) => WasmModule;
  Instance: new (mod: WasmModule, imports: object) => { exports: Record<string, unknown> };
  Memory: new (descriptor: { initial: number; maximum?: number }) => WasmMemory;
}
const wasm = (globalThis as unknown as { WebAssembly?: WasmApi }).WebAssembly;

const leb = (n: number): number[] => {
  const out: number[] = [];
  do {
    let byte = n & 0x7f;
    n >>>= 7;
    if (n) byte |= 0x80;
    out.push(byte);
  } while (n);
  return out;
};
const get = (i: number) => [0x20, i];
const set = (i: number) => [0x21, i];
const i32 = (n: number) => [0x41, ...leb(n)]; // only small non-negative constants are used
const simd = (op: number, ...rest: number[]) => [0xfd, ...leb(op), ...rest];
/** v128.load with a 4-byte alignment hint and a static offset. */
const v128Load = (offset: number) => simd(0, 2, ...leb(offset));
const F32X4_ADD = 228, F32X4_MUL = 230, F32X4_EXTRACT = 31;
const I32_ADD = 0x6a, I32_GT_U = 0x4b, I32_LE_U = 0x4d, I32_GE_U = 0x4f;
const F32_ADD = 0x92, F32_MUL = 0x94;
const zeroV128 = () => simd(12, ...new Array<number>(16).fill(0));

/**
 * `score(q, m, rows, dimBytes, out)`: `out[r] = dot(q, m[r])` for `rows` rows
 * of `dimBytes` bytes each, all as byte offsets into the imported memory.
 *
 * Two accumulators over 32 bytes per step, then one 16-byte step, then a scalar
 * tail — a dimension need not be a multiple of 8 or even of 4 (the audit test
 * uses 6).
 */
function kernelBytes(): Uint8Array {
  const q = 0, m = 1, rows = 2, dimB = 3, out = 4, r = 5, d = 6, a0 = 7, a1 = 8, acc = 9;
  const body = [
    0x03, 2, 0x7f, 2, 0x7b, 1, 0x7d, // locals: r, d (i32); a0, a1 (v128); acc (f32)
    0x02, 0x40, 0x03, 0x40, // block $done / loop $row
    ...get(r), ...get(rows), I32_GE_U, 0x0d, 1,
    ...zeroV128(), ...set(a0), ...zeroV128(), ...set(a1), ...i32(0), ...set(d),
    0x02, 0x40, 0x03, 0x40, // block / loop: 32 bytes per step
    ...get(d), ...i32(32), I32_ADD, ...get(dimB), I32_GT_U, 0x0d, 1,
    ...get(a0), ...get(m), ...get(d), I32_ADD, ...v128Load(0), ...get(q), ...get(d), I32_ADD, ...v128Load(0),
    ...simd(F32X4_MUL), ...simd(F32X4_ADD), ...set(a0),
    ...get(a1), ...get(m), ...get(d), I32_ADD, ...v128Load(16), ...get(q), ...get(d), I32_ADD, ...v128Load(16),
    ...simd(F32X4_MUL), ...simd(F32X4_ADD), ...set(a1),
    ...get(d), ...i32(32), I32_ADD, ...set(d),
    0x0c, 0, 0x0b, 0x0b,
    // one more 16-byte step if it fits
    ...get(d), ...i32(16), I32_ADD, ...get(dimB), I32_LE_U, 0x04, 0x40,
    ...get(a0), ...get(m), ...get(d), I32_ADD, ...v128Load(0), ...get(q), ...get(d), I32_ADD, ...v128Load(0),
    ...simd(F32X4_MUL), ...simd(F32X4_ADD), ...set(a0),
    ...get(d), ...i32(16), I32_ADD, ...set(d),
    0x0b,
    ...get(a0), ...get(a1), ...simd(F32X4_ADD), ...set(a0),
    ...get(a0), ...simd(F32X4_EXTRACT, 0), ...get(a0), ...simd(F32X4_EXTRACT, 1), F32_ADD,
    ...get(a0), ...simd(F32X4_EXTRACT, 2), F32_ADD, ...get(a0), ...simd(F32X4_EXTRACT, 3), F32_ADD, ...set(acc),
    0x02, 0x40, 0x03, 0x40, // block / loop: scalar tail, 4 bytes per step
    ...get(d), ...get(dimB), I32_GE_U, 0x0d, 1,
    ...get(acc), ...get(m), ...get(d), I32_ADD, 0x2a, 2, 0, ...get(q), ...get(d), I32_ADD, 0x2a, 2, 0,
    F32_MUL, F32_ADD, ...set(acc),
    ...get(d), ...i32(4), I32_ADD, ...set(d),
    0x0c, 0, 0x0b, 0x0b,
    ...get(out), ...get(acc), 0x38, 2, 0, // f32.store
    ...get(out), ...i32(4), I32_ADD, ...set(out),
    ...get(m), ...get(dimB), I32_ADD, ...set(m),
    ...get(r), ...i32(1), I32_ADD, ...set(r),
    0x0c, 0, 0x0b, 0x0b, // br $row / end loop / end block
    0x0b, // end func
  ];
  const section = (id: number, content: number[]) => [id, ...leb(content.length), ...content];
  return new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...section(1, [1, 0x60, 5, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 0]), // type: (i32 x5) -> ()
    ...section(2, [1, 1, 0x65, 1, 0x6d, 0x02, 0x00, 1]), // import "e" "m": memory, min 1 page
    ...section(3, [1, 0]),
    ...section(7, [1, 1, 0x73, 0x00, 0]), // export "s": func 0
    ...section(10, [1, ...leb(body.length), ...body]),
  ]);
}

let module: WasmModule | null | undefined;
/** Compiled once per thread; `null` when this build has no WebAssembly SIMD. */
function kernelModule(): WasmModule | null {
  if (module !== undefined) return module;
  try {
    const bytes = kernelBytes();
    module = wasm && wasm.validate(bytes) ? new wasm.Module(bytes) : null;
  } catch {
    module = null;
  }
  return module;
}

const PAGE = 65536;
const MAX_PAGES = 65536; // wasm32: 4 GiB
/** Query vectors up to 16,384 dimensions; anything wider takes the JS path. */
const QUERY_BYTES = 64 * 1024;
/** Scores of at most this many rows per kernel call. */
export const SCORE_ROWS = 16384;
/** Where non-arena blocks are copied to before scoring. */
const COPY_BYTES = 2 * 1024 * 1024;
const SCRATCH = QUERY_BYTES + SCORE_ROWS * 4 + COPY_BYTES;
const Q_OFFSET = 0, SCORES_OFFSET = QUERY_BYTES, COPY_OFFSET = QUERY_BYTES + SCORE_ROWS * 4;

/** One allocation in the arena. `offset` moves when the arena compacts. */
class ArenaSlot {
  constructor(public offset: number, readonly bytes: number, public live = true) {}
}

/**
 * The vector matrices of the cache, in wasm memory.
 *
 * Bump allocation, and freeing only marks a slot dead. Compaction slides the
 * live slots down in offset order; it runs from `compactIfWorthIt()`, which the
 * store calls at the start of a search, never in the middle of one — a block
 * that is being scored must not move. A wasm memory cannot shrink, so the
 * arena keeps its high-water mark until the process ends; the budget
 * (`vectorCacheMiB`) is what bounds it.
 */
export class VectorArena {
  readonly memory: WasmMemory;
  private readonly score: (q: number, m: number, rows: number, dimBytes: number, out: number) => void;
  private slots: ArenaSlot[] = [];
  private top = SCRATCH;
  private freed = 0;
  /** An `alloc` hit the limit while dead slots were waiting; see `compactIfWorthIt`. */
  private starved = false;
  private readonly limit: number;

  constructor(mod: WasmModule, maxBytes: number) {
    this.limit = Math.min(MAX_PAGES * PAGE, SCRATCH + Math.max(0, maxBytes));
    const initial = Math.ceil(SCRATCH / PAGE);
    this.memory = new wasm!.Memory({ initial, maximum: Math.max(initial, Math.ceil(this.limit / PAGE)) });
    const instance = new wasm!.Instance(mod, { e: { m: this.memory } });
    this.score = instance.exports.s as VectorArena['score'];
  }

  /** Bytes in use by live and dead slots together; what `compact` can win back is `freed`. */
  usage(): { top: number; freed: number; capacity: number } {
    return { top: this.top - SCRATCH, freed: this.freed, capacity: this.memory.buffer.byteLength - SCRATCH };
  }

  /** A slot of `bytes`, or `null` when it does not fit within the budget. */
  alloc(bytes: number): ArenaSlot | null {
    // Keep every slot 16-byte aligned; the loads only hint at 4, but it is free.
    // Arithmetic and not `& ~15`: the bit operators wrap at 32 bits, and a
    // request of 2^32 + 8 became a 16-byte slot.
    if (!(bytes > 0) || bytes > this.limit) return null;
    const size = Math.ceil(bytes / 16) * 16;
    if (this.top + size > this.limit) {
      if (this.freed > 0) this.starved = true;
      return null;
    }
    const need = this.top + size - this.memory.buffer.byteLength;
    if (need > 0) {
      // Geometric growth: one page at a time made a cold load call grow() for
      // every block.
      const current = this.memory.buffer.byteLength / PAGE;
      const wanted = Math.max(Math.ceil(need / PAGE), Math.ceil(current / 2));
      const pages = Math.min(wanted, Math.ceil(this.limit / PAGE) - current);
      if (pages < Math.ceil(need / PAGE)) return null;
      // `grow` throws a RangeError when the engine cannot commit the pages —
      // likelier since `vectorCacheMiB` ships at 4096 and the arena can reach
      // the wasm32 ceiling. That is "no room", the same answer as the budget:
      // the page is scored from a plain array instead, and the question still
      // gets an answer. Uncaught, it failed the search.
      try {
        this.memory.grow(pages);
      } catch (err) {
        if (err instanceof RangeError) return null;
        throw err;
      }
    }
    const slot = new ArenaSlot(this.top, size);
    this.top += size;
    this.slots.push(slot);
    return slot;
  }

  free(slot: ArenaSlot): void {
    if (!slot.live) return;
    slot.live = false;
    this.freed += slot.bytes;
  }

  /** Forget every slot; the memory itself stays (wasm cannot shrink). */
  reset(): void {
    for (const slot of this.slots) slot.live = false;
    this.slots = [];
    this.top = SCRATCH;
    this.freed = 0;
    this.starved = false;
  }

  /**
   * Slide live slots down over the dead ones, once a quarter of the used space
   * is dead. Compacting on every invalidation would be a memmove of the whole
   * cache per upload; waiting for a quarter keeps it amortised. Also when an
   * `alloc` was refused for want of room that dead slots hold: below a
   * quarter, that page could otherwise never be cached in the arena.
   */
  compactIfWorthIt(): boolean {
    if (this.freed === 0 || (!this.starved && this.freed * 4 < this.top - SCRATCH)) return false;
    this.starved = false;
    const bytes = new Uint8Array(this.memory.buffer);
    let cursor = SCRATCH;
    const live: ArenaSlot[] = [];
    for (const slot of this.slots) {
      if (!slot.live) continue;
      if (slot.offset !== cursor) bytes.copyWithin(cursor, slot.offset, slot.offset + slot.bytes);
      slot.offset = cursor;
      cursor += slot.bytes;
      live.push(slot);
    }
    this.slots = live;
    this.top = cursor;
    this.freed = 0;
    return true;
  }

  /** Put the query where the kernel reads it; `false` when it is too wide. */
  setQuery(query: Float32Array): boolean {
    if (query.byteLength > QUERY_BYTES) return false;
    new Float32Array(this.memory.buffer, Q_OFFSET, query.length).set(query);
    return true;
  }

  /**
   * Scores for `rows` rows that are already in this memory at `offset`.
   * Returns a view that is valid until the next call that can grow the memory.
   */
  scoreAt(offset: number, rows: number, dim: number): Float32Array {
    const n = Math.min(rows, SCORE_ROWS);
    this.score(Q_OFFSET, offset, n, dim * 4, SCORES_OFFSET);
    return new Float32Array(this.memory.buffer, SCORES_OFFSET, n);
  }

  /** How many rows of `dim` fit in the copy region at once. */
  copyRows(dim: number): number {
    return Math.max(1, Math.min(SCORE_ROWS, Math.floor(COPY_BYTES / (dim * 4))));
  }

  /** Copy `rows` rows from a matrix outside this memory in, then score them. */
  scoreCopy(matrix: Float32Array, from: number, rows: number, dim: number): Float32Array {
    new Float32Array(this.memory.buffer, COPY_OFFSET, rows * dim)
      .set(matrix.subarray(from * dim, (from + rows) * dim));
    return this.scoreAt(COPY_OFFSET, rows, dim);
  }

  /** Is `matrix` a view on this arena's memory (so it can be scored in place)? */
  owns(matrix: Float32Array): boolean {
    return matrix.buffer === this.memory.buffer;
  }
}

/** An arena, or `null` when WebAssembly SIMD is not available here. */
export function createArena(maxBytes: number): VectorArena | null {
  const mod = kernelModule();
  if (!mod) return null;
  try {
    return new VectorArena(mod, maxBytes);
  } catch {
    // A memory that cannot be reserved (a 32-bit build, a tight ulimit) must
    // cost speed, not search: the JS path still works.
    return null;
  }
}

let scratchArena: VectorArena | null | undefined;
/** A scratch-only arena for blocks that live outside any cache. */
export function scratchArenaFor(): VectorArena | null {
  if (scratchArena === undefined) scratchArena = createArena(0);
  return scratchArena;
}

/**
 * A cached block whose matrix lives in an arena. It keeps the slot and not a
 * view, because a view dies with every `memory.grow()` and points at the wrong
 * rows after every compaction; `matrix` is therefore built on each access.
 */
export class ArenaBlock {
  constructor(readonly ids: Float64Array, readonly dim: number, readonly slot: ArenaSlot, readonly arena: VectorArena) {}
  get matrix(): Float32Array {
    return new Float32Array(this.arena.memory.buffer, this.slot.offset, this.ids.length * this.dim);
  }
}
