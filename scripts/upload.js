#!/usr/bin/env node
/**
 * Upload prepared content items to SiteMind.
 *
 *   node scripts/upload.js                                    ask for what's missing
 *   node scripts/upload.js --source jira ./export/jira        a folder, .json recursively
 *   node scripts/upload.js --source jira ./export/jira.json   a single file
 *   node scripts/upload.js --source jira ./x --dry-run        validate all, send nothing
 *   node scripts/upload.js --source jira ./x --force          reprocess everything
 *
 * Plain JavaScript, and deliberately **without a single import from the rest of
 * the project**: this is one file you copy to any machine with Node and run —
 * no npm install, no build step, no repository. Keep it that way.
 *
 * The price is that nothing type-checks it. Staying small is the only brake.
 *
 * The HTTP contract it speaks is the app's: an upload answer streams as
 * `application/x-ndjson` when asked for, and is one JSON document otherwise.
 */

import { readdir, stat } from 'node:fs/promises';
import { closeSync, constants, createReadStream, fstatSync, openSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline/promises';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

/**
 * `.env` is optional: everything can also come from a flag or the environment.
 * The `?.` only covers an old Node without this function — a missing file throws
 * ENOENT, and that must not take the script down.
 *
 * Called from `main()`, never on import: a test that imports this file would
 * otherwise take the developer's `.env` (model hosts and all) into its process.
 */
export function loadDotEnv() {
  try {
    process.loadEnvFile?.('.env');
  } catch {
    /* no .env; then everything comes from the command line or the environment */
  }
}

/** The formats the app understands; --format has to be one of these. */
const FORMATS = ['text', 'markdown', 'html'];

/* ---------------- arguments ---------------- */

const USAGE = `
Usage: node scripts/upload.js [--source <id>] [path] [options]

  --source <id>    The source the items belong to.
  --title <title>  Register --source with this title when the app does not
                   know it yet (POST /api/upload). Without it an unknown
                   source is an error, so a typo cannot create a source.
  --url <url>      Address of the app (default http://localhost:4173).
  --token <token>  Access token.
  --dry-run        Read and validate every item, send nothing. This is the
                   whole-batch check: a normal run reads a file at a time, so
                   it finds a broken item 3000 at item 3000.
  --force          Reprocess everything, including unchanged items.
  --batch-size <n> Items per request (default 50, maximum 1000).
  --concurrency <n> Concurrent requests (default 4, maximum 32). Without this
                   flag the app's number of embedding slots is the ceiling:
                   extra requests only queue behind the model and eat into
                   the deadline.
  --batch-bytes <n> Target maximum JSON bytes per request (default 1048576).
                   A larger individual item is sent alone.
  --no-check       Send bodies even when fingerprint checks are supported.
  --timeout <s>    Seconds of silence from the app before a request is given
                   up on (default 120). This is an idle limit, not a deadline:
                   the app streams each item's outcome and a keep-alive line
                   every 15 s, so a batch that embeds for an hour is fine as
                   long as the app is alive. Against an older app without
                   streaming it limits the whole request. A failed item is
                   retried by the next run.
  --format <f>     Default "format" for items that do not carry one themselves:
                   text, markdown or html. An item's own "format" always wins,
                   so a mixed batch still works. Without this and without a
                   format in the item, the app guesses and says what it guessed.
  --verbose        Print per-item details above the progress display.
  --quiet          Only the final summary.
  --yes            Do not ask for confirmation.

Resuming is not a flag: run the same command again. Anything already stored is
recognised by its content and skipped; anything that changed is reprocessed. So
an interrupted upload picks up where it left off.

Anything missing is asked for — except without a TTY (a cron job), where waiting
for input that never comes is not a question but a hang.

From .env or the environment: SITEMIND_URL, SITEMIND_ACCESS_TOKEN.
`.trim();

/**
 * @typedef {Object} Args
 * @property {string[]} paths
 * @property {boolean} dryRun
 * @property {boolean} force
 * @property {boolean} yes
 * @property {boolean} verbose
 * @property {boolean} quiet
 * @property {number} batchSize
 * @property {number} concurrency
 * @property {number} batchBytes
 * @property {boolean} check
 * @property {boolean} [help]
 * @property {string} [source]
 * @property {string} [title]
 * @property {string} [url]
 * @property {string} [token]
 * @property {string} [format]
 * @property {number} [timeoutMs]
 * @property {boolean} [concurrencyExplicit]
 */

/**
 * @param {string[]} argv
 * @returns {Args}
 */
export function parseArgs(argv) {
  /** @type {Args} */
  const args = { paths: [], dryRun: false, force: false, yes: false, verbose: false, quiet: false, batchSize: 50, concurrency: 4, batchBytes: 1048576, check: true };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      const value = argv[++i];
      if (value === undefined) throw new Error(`${arg} expects a value.`);
      return value;
    };
    if (arg === '--source') args.source = next();
    else if (arg === '--title') {
      args.title = next().trim();
      if (!args.title) throw new Error('--title expects a non-empty title.');
    }
    else if (arg === '--url') args.url = next();
    else if (arg === '--token') args.token = next();
    else if (arg === '--dry-run') args.dryRun = true;
    else if (arg === '--force') args.force = true;
    else if (arg === '--no-check') args.check = false;
    else if (['--batch-size', '--concurrency', '--batch-bytes'].includes(arg)) {
      const value = Number(next());
      const maximum = arg === '--batch-size' ? 1000 : arg === '--concurrency' ? 32 : Number.MAX_SAFE_INTEGER;
      if (!Number.isSafeInteger(value) || value < 1 || value > maximum) throw new Error(`${arg} expects an integer from 1 to ${maximum}.`);
      args[arg === '--batch-size' ? 'batchSize' : arg === '--concurrency' ? 'concurrency' : 'batchBytes'] = value;
      if (arg === '--concurrency') args.concurrencyExplicit = true;
    }
    else if (arg === '--timeout') {
      args.timeoutMs = Number(next()) * 1000;
      if (!Number.isFinite(args.timeoutMs) || args.timeoutMs <= 0) {
        throw new Error('--timeout expects a number of seconds.');
      }
    }
    else if (arg === '--format') {
      args.format = next();
      if (!FORMATS.includes(args.format)) {
        throw new Error(`--format must be one of ${FORMATS.join(', ')} (got: ${args.format}).`);
      }
    }
    else if (arg === '--verbose' || arg === '-v') args.verbose = true;
    else if (arg === '--quiet' || arg === '-q') args.quiet = true;
    else if (arg === '--yes' || arg === '-y') args.yes = true;
    // No process.exit here: a parser that ends the process cannot be tested,
    // and `--help` is simply one of the outcomes of parsing.
    else if (arg === '--help' || arg === '-h') return { ...args, help: true };
    else if (arg.startsWith('-')) throw new Error(`Unknown option ${arg}.\n\n${USAGE}`);
    else args.paths.push(arg);
  }
  if (args.paths.length > 1) {
    throw new Error(`Give one file or one folder, not ${args.paths.length}.`);
  }
  if (args.verbose && args.quiet) throw new Error('--verbose and --quiet contradict each other.');
  return args;
}

/* ---------------- asking ---------------- */

const interactive = process.stdin.isTTY && process.stdout.isTTY;

/** Never ask without a TTY: a cron job would hang on the prompt forever. */
function demand(field, how) {
  throw new Error(`${field} is missing and there is no terminal to ask. Pass ${how}.`);
}

let rl = null;
function reader() {
  rl ??= createInterface({ input: process.stdin, output: process.stdout });
  return rl;
}

async function ask(text, fallback) {
  const suffix = fallback ? ` [${fallback}]` : '';
  const answer = (await reader().question(`${text}${suffix}: `, { signal: interrupt.signal })).trim();
  return answer || fallback || '';
}

/**
 * Input without echo. `readline` does not mask by itself; this intercepts writes
 * to the terminal while the line is being typed, so a token does not stay on
 * screen during a screen share or with someone looking over your shoulder.
 */
async function askSecret(text, fallback) {
  if (fallback) return (await ask(`${text} (empty = from .env)`, '')) || fallback;
  const r = reader();
  const output = process.stdout;
  const original = output.write.bind(output);
  let masking = false;
  output.write = (chunk, ...rest) => (masking ? true : original(chunk, ...rest));
  const promise = r.question(`${text}: `, { signal: interrupt.signal });
  masking = true;
  try {
    return (await promise).trim();
  } finally {
    masking = false;
    output.write = original;
    original('\n');
  }
}

/* ---------------- reading items ---------------- */

async function jsonFiles(dir, out, countable) {
  const entries = await readdir(dir, { withFileTypes: true });
  // Sorted by name so two runs process items in the same order.
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) await jsonFiles(path, out, countable);
    else if (entry.name.toLowerCase().endsWith('.json')) {
      out.push(path);
      if (entry.isFile()) countable.add(path);
    }
  }
}

/**
 * Finds the files, and does not open one of them. A folder is walked
 * recursively; a single file is the whole list.
 *
 * Regular files can be counted before uploading. Streams/FIFOs must only be
 * read once during the upload itself; opening one here could block forever.
 */
export async function collectFiles(path) {
  const abs = resolve(process.cwd(), path);
  let info;
  try {
    info = await stat(abs);
  } catch (err) {
    throw new Error(`Cannot read ${abs}: ${err.message}`);
  }

  const files = [];
  const countable = new Set();
  if (info.isDirectory()) await jsonFiles(abs, files, countable);
  else { files.push(abs); if (info.isFile()) countable.add(abs); }
  return { abs, files, countable };
}

/** Inside a string only a quote or a backslash can change the scanner's state. */
const STRING_STOP = /["\\]/g;

/**
 * Frame one JSON value at a time. JSON.parse validates each complete value;
 * this scanner only tracks strings, nesting and top-level array separators.
 * Input chunks are decoded by Node's stream, including split UTF-8 characters.
 *
 * Inside a string it jumps to the next quote or backslash instead of looking
 * at every character: bodies are nearly all string, and the character loop
 * was most of the time spent reading an export. Measured on 20 MB: 430–790 ms
 * before, 250–350 ms after; on 24 MB dense with escapes, 480 → 318 ms.
 *
 * Each frame carries `bytes`, the UTF-8 size of its JSON text, so the uploader
 * can size batches without serialising every item a second time.
 */
export async function* parseJsonItems(chunks, maxItemBytes = 64 * 1024 * 1024) {
  let state = 'start', array = false, index = 0;
  let depth = 0, quoted = false, escaped = false, primitive = false;
  let pieces = [], bytes = 0, oversized = false;
  const whitespace = c => c === ' ' || c === '\n' || c === '\r' || c === '\t';
  const append = text => {
    bytes += Buffer.byteLength(text);
    if (bytes > maxItemBytes) { oversized = true; pieces = []; }
    if (!oversized) pieces.push(text);
  };
  const finish = () => {
    const value = oversized ? undefined : JSON.parse(pieces.join(''));
    const error = oversized ? `item exceeds ${maxItemBytes} bytes of JSON; split this item` : null;
    const size = bytes;
    pieces = []; bytes = 0; oversized = false;
    state = array ? 'after-item' : 'end';
    return { value, error, index: index++, array, bytes: size };
  };
  for await (const chunk of chunks) {
    let start = state === 'value' ? 0 : -1;
    for (let i = 0; i < chunk.length; i++) {
      const c = chunk[i];
      if (state !== 'value') {
        if (whitespace(c)) continue;
        if (state === 'end') throw new SyntaxError('unexpected content after JSON document');
        if (state === 'start' && c === '[') { array = true; state = 'first-item'; continue; }
        if (state === 'first-item' && c === ']') { state = 'end'; continue; }
        if (state === 'after-item') {
          if (c === ',') { state = 'required-item'; continue; }
          if (c === ']') { state = 'end'; continue; }
          throw new SyntaxError('expected comma or closing bracket');
        }
        if (c === ',' || c === ']') throw new SyntaxError('missing JSON value');
        state = 'value'; start = i; depth = 0; quoted = false; escaped = false;
        primitive = c !== '{' && c !== '[' && c !== '"';
      }
      if (primitive && depth === 0 && !quoted && (whitespace(c) || c === ',' || c === ']')) {
        append(chunk.slice(start, i)); start = -1;
        yield finish(); i--; continue;
      }
      if (quoted) {
        if (escaped) escaped = false;
        else if (c === '\\') escaped = true;
        else if (c === '"') quoted = false;
        else {
          // Nothing between here and the next quote or backslash matters; the
          // loop's `i++` lands on it. Without one, the rest of the chunk is
          // string and is appended below.
          STRING_STOP.lastIndex = i + 1;
          const stop = STRING_STOP.exec(chunk);
          i = (stop ? stop.index : chunk.length) - 1;
          continue;
        }
      } else {
        if (c === '"') quoted = true;
        else if (c === '{' || c === '[') depth++;
        else if (c === '}' || c === ']') depth--;
      }
      if (!primitive && !quoted && depth === 0) {
        append(chunk.slice(start, i + 1)); start = -1;
        yield finish();
      }
    }
    if (start !== -1) append(chunk.slice(start));
  }
  if (state === 'value' && primitive) yield finish();
  if (state !== 'end') throw new SyntaxError('incomplete JSON document');
}

/** A regular file up to this size is read in one call instead of streamed. */
const SMALL_FILE = 1024 * 1024;
// Keep a BOM as input, as the JSON parser always did; never repair bad bytes
// in an item ID or fingerprint. Each streaming reader needs its own decoder.
const jsonDecoder = () => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** A regular file's identity: size, mtime to the nanosecond, inode. See `fileStamp`. */
const stampOf = (info) => (info.isFile() ? `${info.size}:${info.mtimeNs}:${info.ino}` : null);

/**
 * The whole text of a regular file of at most `limit` bytes, or `text: null`
 * for anything else — a larger file, a FIFO, a file that cannot be opened —
 * which then goes through the stream and reports its own error there.
 * `stamp` comes from the open file, before it is read.
 *
 * Measured on 3000 one-item files (31 MiB) on the Pi 5: a read stream per
 * file took 300–600 ms, this 50–95 ms. A stream costs several thread-pool
 * round trips per file (open, read, read to EOF, close); for a file that fits
 * in one read that is nearly all of the work. `O_NONBLOCK` is what keeps a
 * FIFO from blocking the open; the `fstat` then sends it to the stream path.
 * One such file is in memory per reader at a time, so memory stays bounded.
 */
export function readSmallFile(file, limit = SMALL_FILE) {
  let fd;
  try { fd = openSync(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0)); } catch { return { text: null, stamp: null }; }
  try {
    const info = fstatSync(fd, { bigint: true });
    if (!info.isFile() || info.size > BigInt(limit)) return { text: null, stamp: stampOf(info) };
    return { text: jsonDecoder().decode(readFileSync(fd)), stamp: stampOf(info) };
  } finally { closeSync(fd); }
}

const isJsonSpace = (c) => c === 32 || c === 10 || c === 13 || c === 9;

/**
 * The frames of a file read whole. A single object — one item per file, the
 * usual export — is one `JSON.parse` and needs no scanner; the scanner was a
 * third of what was left of a rerun after the survey. Anything else, and any
 * text `JSON.parse` refuses, goes through `parseJsonItems`, so an error reads
 * the same whichever path found it.
 */
export async function* textItems(text) {
  let start = 0, end = text.length;
  while (start < end && isJsonSpace(text.charCodeAt(start))) start++;
  while (end > start && isJsonSpace(text.charCodeAt(end - 1))) end--;
  if (text[start] === '{') {
    let value, parsed = false;
    try { value = JSON.parse(text); parsed = true; } catch { /* the scanner says what is wrong */ }
    if (parsed) {
      yield { value, error: null, index: 0, array: false, bytes: Buffer.byteLength(start === 0 && end === text.length ? text : text.slice(start, end)) };
      return;
    }
  }
  yield* parseJsonItems([text]);
}

/** The frames of one file. `onStamp` hears the file's stamp before it is read. */
export async function* jsonItems(file, onStamp) {
  interrupt.signal.throwIfAborted();
  const { text, stamp } = readSmallFile(file);
  if (text !== null) { onStamp?.(stamp); yield* textItems(text); return; }
  onStamp?.(stamp ?? fileStamp(file));
  const stream = createReadStream(file, { highWaterMark: 64 * 1024 });
  const iterator = stream[Symbol.asyncIterator]();
  async function* chunks() {
    const decoder = jsonDecoder();
    for (;;) {
      // destroy() alone cannot unblock a FIFO still waiting in open/read.
      // Stop waiting ourselves so main can print its summary and exit.
      const next = await abortable(iterator.next(), interrupt.signal);
      if (next.done) { decoder.decode(); return; }
      yield decoder.decode(next.value, { stream: true });
    }
  }
  try { yield* parseJsonItems(chunks()); } finally { stream.destroy(); }
}

/**
 * Count entries, not files; discard each document immediately after counting.
 *
 * With a `survey` (see `Survey`) the same pass also fingerprints every item
 * and asks the app about it, so the upload pass knows what is unchanged
 * without reading it again.
 *
 * @param {Survey | null} [survey]
 */
export async function countItems(files, countable, onProgress, errors = new Map(), survey = null) {
  const sizes = new Map();
  let next = 0, scanned = 0;
  onProgress(0, files.length);
  await Promise.all(Array.from({ length: Math.min(4, files.length) }, async () => {
    while (next < files.length && !interrupted) {
      const file = files[next++];
      if (countable.has(file)) {
        const plan = survey?.open(file) ?? null;
        try {
          let count = 0;
          for await (const frame of jsonItems(file, plan ? (stamp) => { plan.stamp = stamp; } : undefined)) {
            if (plan) await survey.item(plan, frame);
            count++;
          }
          sizes.set(file, count);
          if (plan) plan.count = count;
        } catch (err) {
          survey?.discard(file);
          if (interrupted) return;
          sizes.set(file, 1); errors.set(file, `cannot read JSON: ${err.message}`);
        } // An unreadable/malformed file is one failed input.
      }
      onProgress(++scanned, files.length);
    }
  }));
  return sizes;
}

/**
 * Reject duplicate IDs throughout an import, just like the API does within
 * a request. Different IDs may share a URL: URLs are metadata.
 *
 * They live for the whole run and not per file: the two halves of a duplicate
 * are usually in two different files. Only the keys are kept, never a body, so
 * this stays a few tens of megabytes at 200.000 items.
 */
export function newSeen() {
  return { id: new Map(), url: new Map() };
}

/**
 * One item as the upload pass sees it: a rejection (`reason`) or an item.
 * @typedef {{ where: string, reason?: string, item?: any, warning?: string, bytes?: number, index?: number }} Entry
 */

/** How a file is named in reports: relative to the folder given, else its own name. */
function displayName(file, abs) {
  return file.startsWith(abs) ? file.slice(abs.length + 1) || file.split(sep).pop() : file;
}

/**
 * The run-wide identity rules for one valid item: a duplicate id is rejected,
 * a shared URL is a warning. One place, because an item replayed from the
 * survey has to meet exactly the rules of an item read from its file.
 */
function admit(seen, where, item) {
  const sameId = seen.id.get(item.id);
  if (sameId !== undefined) return { where, reason: `duplicate id "${item.id}", already seen in ${sameId}` };
  seen.id.set(item.id, where);
  // Two ids on one URL are accepted (the URL is metadata), but it is the
  // one way duplicate content gets in, so say so instead of staying quiet.
  const sameUrl = seen.url.get(item.url);
  if (sameUrl === undefined) seen.url.set(item.url, { id: item.id, where });
  return { where, item, warning: sameUrl && sameUrl.id !== item.id
    ? `shares its URL with id "${sameUrl.id}" (${sameUrl.where}); both become separate pages` : undefined };
}

/**
 * Streams one object or array, yielding a validated item or rejection at a time.
 * Malformed regular files found during counting are rejected before any upload.
 * `index` is the item's position in its file: how a survey verdict finds it.
 *
 * @returns {AsyncGenerator<Entry>}
 */
export async function* readOneFile(file, abs, seen, priorError) {
  const name = displayName(file, abs);
  if (priorError) { yield { where: name, reason: priorError }; return; }
  try {
    for await (const frame of jsonItems(file)) {
      const where = frame.array ? `${name}#${frame.index}` : name;
      const item = frame.value;
      const reason = frame.error ?? validate(item);
      if (reason) { yield { where, reason }; continue; }
      item.id = item.id.trim();
      yield { ...admit(seen, where, item), bytes: frame.bytes, index: frame.index };
    }
  } catch (err) {
    if (!interrupted) yield { where: name, reason: `cannot read JSON: ${err.message}` };
  }
}

/* ---------------- the survey: checking while counting ---------------- */

/**
 * What the app said about one item during the counting pass. `UNKNOWN` is
 * "not asked, or no usable answer": such an item takes the ordinary path of
 * a check batch followed by an upload.
 */
export const VERDICT = { UNKNOWN: 0, UNCHANGED: 1, NEEDED: 2, NEEDED_NEW: 3, NEEDED_EXISTING: 4, REJECTED: 5 };

/** One `/check` result as a verdict. */
export function verdictOf(result) {
  if (!result || typeof result !== 'object' || typeof result.needed !== 'boolean') return VERDICT.UNKNOWN;
  if (!result.needed) return VERDICT.UNCHANGED;
  if (result.exists === true) return VERDICT.NEEDED_EXISTING;
  if (result.exists === false) return VERDICT.NEEDED_NEW;
  return VERDICT.NEEDED;
}

/** Whether the app asked for this item: it goes out without another check. */
export function isNeeded(verdict) {
  return verdict === VERDICT.NEEDED || verdict === VERDICT.NEEDED_NEW || verdict === VERDICT.NEEDED_EXISTING;
}

/** Whether a needed item existed before this run: true, false, or undefined (unknown). */
export function existedOf(verdict) {
  return verdict === VERDICT.NEEDED_EXISTING ? true : verdict === VERDICT.NEEDED_NEW ? false : undefined;
}

/**
 * A file's identity for "is this still what the survey read?": size, mtime
 * to the nanosecond and inode (a rewrite-and-rename changes the inode). The
 * survey takes it before it reads the file, so a write during that read shows
 * too. A
 * write that keeps size and mtime is beyond it; the next run compares again,
 * as it does for every item.
 */
export function fileStamp(file) {
  try { return stampOf(statSync(file, { bigint: true })); } catch { return null; }
}

/**
 * What the upload pass does with a file the survey read:
 *   'skip'  — replay it from the survey: every item is unchanged or was
 *             rejected, and the file is as the survey saw it. Not read again.
 *   'known' — read it, and use the survey's verdict per item: an unchanged
 *             item is skipped, a changed one goes out without another check.
 *   'read'  — read and check it as if there had been no survey: the file
 *             changed since, or its survey is incomplete.
 */
export function fileAction(plan, stamp) {
  if (!plan || plan.count === null || plan.verdicts.length !== plan.count || stamp === null || stamp !== plan.stamp) return 'read';
  if (plan.stubs && plan.stubs.length === plan.count &&
    plan.verdicts.every((v) => v === VERDICT.UNCHANGED || v === VERDICT.REJECTED)) return 'skip';
  return 'known';
}

/**
 * The counting pass, extended: it already parses every item, so it also
 * fingerprints each one and asks the app about them in check batches while it
 * goes on reading. By the end of counting the uploader knows which items need
 * sending, and a file whose items are all unchanged is not read again.
 *
 * Why: on a rerun of 3000 unchanged items, reading and parsing everything a
 * second time and then checking it was most of the run (see CLAUDE.md).
 *
 * Memory per item is a verdict (a small integer) and, until an item of its
 * file turns out to be needed, a stub of `{ id, url, format }` — keys, never
 * a body; the same order of size as the run's duplicate-id register. At most
 * `concurrency` check requests are out at once plus one buffer; when all are
 * out, counting waits.
 */
export class Survey {
  plans = new Map();
  buffer = [];
  running = new Set();
  gaveUp = false;
  /**
   * @param {{ size: number, concurrency: number, format?: string }} options
   * @param {(checks: object[]) => Promise<object[] | null>} ask one `/check`
   *   request: answers in request order, or null when the app could not be asked.
   */
  constructor(options, ask) { this.options = options; this.ask = ask; }
  open(file) {
    // `stamp` is set by the read, from the open file (see `jsonItems`).
    const plan = { stamp: null, count: null, array: false, verdicts: [], stubs: [] };
    this.plans.set(file, plan);
    return plan;
  }
  discard(file) { this.plans.delete(file); }
  async item(plan, frame) {
    const i = frame.index;
    plan.array = frame.array;
    const item = frame.value;
    const reason = frame.error ?? validate(item);
    if (reason) { plan.verdicts[i] = VERDICT.REJECTED; plan.stubs?.push({ reason }); return; }
    const id = item.id.trim();
    plan.verdicts[i] = VERDICT.UNKNOWN;
    plan.stubs?.push({ id, url: item.url, format: item.format });
    if (this.gaveUp) { plan.stubs = null; return; }
    // The upload applies a --format default before it sends, and the
    // fingerprint covers the format: hash what will be sent.
    const format = item.format ?? this.options.format;
    this.buffer.push({ plan, index: i, check: { id, url: item.url,
      hash: fingerprint({ title: item.title, format, body: item.body }), lastUpdated: parseLastUpdated(item.lastUpdated) } });
    if (this.buffer.length >= this.options.size) await this.flush();
  }
  async flush() {
    const batch = this.buffer; this.buffer = [];
    if (!batch.length || this.gaveUp) return;
    while (this.running.size >= this.options.concurrency) await Promise.race(this.running);
    if (this.gaveUp) return;
    const work = this.send(batch).finally(() => this.running.delete(work));
    this.running.add(work);
  }
  async send(batch) {
    const results = await this.ask(batch.map((b) => b.check)).catch(() => null);
    // Answers come in request order; a list that does not line up is no answer.
    // One check the app did not answer ends the survey: its retries already
    // took seconds, and against an app that is down the rest would each take
    // as long. The upload pass then checks as it always did, and its own
    // reachability rule decides when to stop.
    if (!results || results.length !== batch.length) { this.gaveUp = true; return; }
    batch.forEach(({ plan, index, check }, j) => {
      const verdict = results[j]?.id === check.id ? verdictOf(results[j]) : VERDICT.UNKNOWN;
      plan.verdicts[index] = verdict;
      // A file with an item to send is read again; its stubs are not needed.
      if (verdict !== VERDICT.UNCHANGED) plan.stubs = null;
    });
  }
  async finish() {
    await this.flush();
    while (this.running.size) await Promise.race(this.running);
  }
}

/**
 * A 'skip' file, from its survey: the entries `readOneFile` would yield,
 * through the same identity rules, without reading or parsing the file. The
 * item is `{ id, url, format }` — all that is reported about a skipped item.
 *
 * @returns {Generator<Entry>}
 */
export function* replayFile(file, abs, seen, plan) {
  const name = displayName(file, abs);
  for (const [i, stub] of plan.stubs.entries()) {
    const where = plan.array ? `${name}#${i}` : name;
    if (stub.reason) { yield { where, reason: stub.reason }; continue; }
    yield { ...admit(seen, where, { id: stub.id, url: stub.url, format: stub.format }), index: i };
  }
}

/**
 * Local shape check. Deliberately brief: the server checks the same things and
 * is the authority. This only catches what you want to know now rather than
 * after three thousand requests.
 */
export function validate(item) {
  if (typeof item !== 'object' || item === null || Array.isArray(item)) {
    return `item is not an object (got: ${Array.isArray(item) ? 'an array' : typeof item})`;
  }
  if (typeof item.id !== 'string' || !item.id.trim()) {
    return 'field "id" is missing — it identifies this item within the source';
  }
  if (typeof item.url !== 'string' || !item.url.trim()) return 'field "url" is missing';
  try {
    const u = new URL(item.url);
    // A denylist, not an http-only allowlist: a second brain addresses its notes
    // with its own scheme (obsidian://open?vault=…) and that is a fine link. Only
    // schemes a browser would execute or inline are refused, because this url
    // becomes an href in the citation list. Mirrors src/upload.ts.
    if (['javascript:', 'data:', 'vbscript:', 'blob:'].includes(u.protocol)) {
      return `"url" has scheme ${u.protocol}, which a browser would execute`;
    }
  } catch {
    return `"url" is not absolute: ${JSON.stringify(item.url)} — include the scheme`;
  }
  if (item.html !== undefined && item.body === undefined) {
    return 'field "html" no longer exists; use "body" with "format": "html"';
  }
  if (typeof item.body !== 'string' || !item.body.trim()) return 'field "body" is missing or empty';
  if (item.title !== undefined && typeof item.title !== 'string') return '"title" must be a string';
  if (item.format !== undefined && !['text', 'markdown', 'html'].includes(item.format)) {
    return `"format" must be "text", "markdown" or "html" (got: ${JSON.stringify(item.format)})`;
  }
  if (item.lastUpdated !== undefined && item.lastUpdated !== null) {
    if (!Number.isFinite(parseLastUpdated(item.lastUpdated))) {
      return `"lastUpdated" is not a readable date: ${JSON.stringify(item.lastUpdated)}`;
    }
  }
  return null;
}

/**
 * The address of the app, normalised once. A trailing slash would give
 * `//api/upload`, and a pasted address carries a space more often than not.
 */
export function normalizeBase(raw) {
  const base = String(raw ?? '').trim().replace(/\/+$/, '');
  let parsed;
  try {
    parsed = new URL(base);
  } catch {
    throw new Error(`Not a valid address: ${JSON.stringify(base)} — include http:// or https://`);
  }
  // `new URL('localhost:4173')` parses: the scheme becomes `localhost:`. That is
  // the likeliest typo of all here, and without this check it only surfaces
  // later as an unhelpful fetch failure.
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Not a valid address: ${JSON.stringify(base)} — include http:// or https://`);
  }
  return base;
}

/** A choice at the prompt is a number in the list or an id. Null means neither. */
export function pickSource(choice, sources) {
  const trimmed = String(choice ?? '').trim();
  if (!trimmed) return null;
  const byNumber = /^\d+$/.test(trimmed) ? sources[Number(trimmed) - 1] : undefined;
  const byId = sources.find((s) => s.id === trimmed);
  return (byNumber ?? byId)?.id ?? null;
}


/**
 * The message of a failed `fetch`, with the reason Node hides behind it.
 *
 * Node's fetch rejects with "fetch failed" and puts the reason in `cause`:
 * refused, unknown host, or a port that fetch refuses on principle. That last
 * one cost time: the app listened on 4190, `curl` reached it, and the script
 * only said "fetch failed". 4190 is on the fetch standard's list of blocked
 * ports, so the fix is another port, not a firewall.
 */
export function describeNetworkError(err) {
  const cause = err?.cause;
  const reason = cause?.code ?? cause?.message;
  if (!reason || reason === err.message) return err.message;
  if (/bad port/i.test(String(cause?.message ?? ''))) {
    return `${err.message} (bad port: fetch refuses this port on principle; run the app on another port)`;
  }
  // An internal CA: Node ignores the OS trust store unless asked, and the
  // variable has to be set before Node starts, so .env is too late for it.
  if (/^(SELF_SIGNED_CERT_IN_CHAIN|DEPTH_ZERO_SELF_SIGNED_CERT|UNABLE_TO_GET_ISSUER_CERT_LOCALLY|UNABLE_TO_VERIFY_LEAF_SIGNATURE)$/.test(String(cause?.code))) {
    return `${err.message} (${cause.code}: the server's certificate comes from a CA Node does not trust; ` +
      'pass --ca <ca.pem> where the script has it, or run with NODE_USE_SYSTEM_CA=1 or NODE_EXTRA_CA_CERTS=<ca.pem>)';
  }
  return `${err.message} (${reason})`;
}
/**
 * What a status on `GET /api/upload` means. 404 is the one worth spelling out:
 * without SITEMIND_ACCESS_TOKEN the route does not exist at all, and "not
 * found" alone sends you looking for a typo in the address.
 */
export function probeError(status) {
  if (status === 401) return 'the token is not accepted';
  if (status === 404) {
    return 'the app does not know /api/upload. Is an older version running, or is ' +
      'SITEMIND_ACCESS_TOKEN unset on the app? Without that token the routes do not exist.';
  }
  if (status < 200 || status > 299) return `HTTP ${status}`;
  return null;
}

/**
 * One small JSON request to the upload API, with the upload's retry rules: a
 * 429, a 5xx or a refused connection is tried again, and the interrupt ends
 * the wait. The body is only parsed when the app says it is JSON — a proxy's
 * HTML 502 used to surface as a SyntaxError about "<".
 */
async function requestJson(url, init, timeoutMs, what) {
  for (let attempt = 0; ; attempt++) {
    if (interrupted) throw new Error('interrupted');
    let res;
    try {
      res = await fetch(url, { ...init, redirect: 'manual', signal: deadline(timeoutMs) });
    } catch (err) {
      if (interrupted) throw err;
      const refused = err?.cause?.code === 'ECONNREFUSED';
      if (refused && mayRetry(null, attempt)) { await sleep(retryDelay(null, attempt)); continue; }
      throw new Error(`${what}: ${describeNetworkError(err)}`);
    }
    if (mayRetry(res.status, attempt)) {
      await res.body?.cancel();
      await sleep(retryDelay(res, attempt));
      continue;
    }
    if (!/\bjson\b/i.test(res.headers.get('content-type') ?? '')) {
      await res.body?.cancel();
      return { res, body: null };
    }
    let body = null;
    try { body = await res.json(); } catch { /* an unreadable body is treated as none */ }
    return { res, body };
  }
}

/**
 * `GET /api/upload`: validates the token and returns `{ sources, upload }` in
 * one call. Throws with the next step when the app cannot be used.
 */
export async function probeUpload({ base, token, timeoutMs = 30_000 }) {
  const { res, body } = await requestJson(`${base}/api/upload`, { headers: { authorization: `Bearer ${token}` } },
    timeoutMs, `Cannot reach ${base}`);
  const problem = probeError(res.status);
  if (problem) throw new Error(`Cannot upload to ${base}: ${problem}`);
  if (!Array.isArray(body?.sources)) {
    throw new Error(`Cannot upload to ${base}: the answer to GET /api/upload is not a source list ` +
      `(${res.headers.get('content-type') ?? 'no content type'}). Is the address that of the app, not of a proxy page?`);
  }
  return { sources: body.sources, upload: body.upload };
}

/**
 * `POST /api/upload`: registers a source the app does not know yet. Returns
 * the registered `{ id, title }`.
 */
export async function registerSource({ base, token, source, title = source, url = undefined, timeoutMs = 30_000 }, log = console.log) {
  const { res, body } = await requestJson(`${base}/api/upload`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ id: source, title, url }),
  }, timeoutMs, `Cannot register source "${source}" on ${base}`);
  if (!res.ok) {
    const message = body?.message ?? body?.error;
    throw new Error(`Cannot register source "${source}" (HTTP ${res.status}): ` +
      (typeof message === 'string' && message ? message
        : body ? 'Rebuild SiteMind with source registration support and retry.'
        : 'the answer was not JSON; is a proxy in front of the app?'));
  }
  if (body?.source?.id !== source || typeof body.source.title !== 'string') {
    throw new Error('Source registration returned an invalid response; no content was uploaded.');
  }
  log(`Source "${source}" registered: ${body.source.title}`);
  return body.source;
}

/**
 * Makes sure `source` exists, registering it when the app does not know it.
 * Returns `{ base, sources, upload, pages }`: the source list and the upload
 * capabilities the batching needs, and the page count of the source (0 for a
 * new one), which decides whether a fingerprint pre-check can pay.
 */
export async function ensureSource({ base, source, title = source, url = undefined, token, timeoutMs = 30_000 }, log = console.log) {
  if (!source?.trim()) throw new Error('Pass --source with a permanent source ID.');
  if (!token?.trim()) throw new Error('Set SITEMIND_ACCESS_TOKEN in .env to the app upload token.');
  base = normalizeBase(base);
  const { sources, upload } = await probeUpload({ base, token, timeoutMs });
  const known = sources.find((entry) => entry.id === source);
  if (known) return { base, sources, upload, pages: Number.isInteger(known.pages) ? known.pages : undefined };
  const registered = await registerSource({ base, token, source, title, url, timeoutMs }, log);
  return { base, sources: [...sources, { ...registered, pages: 0 }], upload, pages: 0 };
}

/* ---------------- sending ---------------- */

/**
 * Waits between attempts. The tail is only reached by a 429: an app that says
 * "busy" is alive, and on a CPU embedder its queue drains in minutes, not in
 * the twelve seconds that three attempts used to add up to.
 */
const BACKOFF = [1000, 3000, 8000, 15000, 30000, 60000, 60000, 60000];
/** Retries per kind of trouble; see `mayRetry`. */
export const RETRIES = { busy: BACKOFF.length, failing: 3 };
const DEFAULT_TIMEOUT_MS = 120_000;
/** One fingerprint check covers this many items at most, and this many bytes of their JSON. */
const CHECK_BATCH = 500;
const CHECK_BYTES = 8 * 1024 * 1024;
const NDJSON = 'application/x-ndjson';
const sleep = (ms) => delay(ms, undefined, { signal: interrupt.signal }).catch((err) => {
  if (!interrupted) throw err;
});

/**
 * Ctrl+C, and the signals a service manager or a closed terminal send. One
 * controller for the whole run: reading stops, in-flight requests are aborted,
 * and the summary so far is printed. Nothing is saved locally — the database
 * is the state, and a rerun resumes from it.
 */
const interrupt = new AbortController();
let interrupted = false;
/** The exit code of the signal that stopped the run: 128 + its number. */
let signalCode = 130;
const SIGNALS = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 };
/**
 * Installed by `main()`, not on import: a test process that imports this file
 * would otherwise swallow the SIGTERM its runner sends it. crawl.js and
 * upload-folder.js call it from their own `main()`; the state is this
 * module's, so their uploads stop through the same controller.
 */
export function onSignals() {
  for (const [name, code] of Object.entries(SIGNALS)) {
    process.once(name, () => {
      if (interrupted) return;
      interrupted = true; signalCode = code;
      interrupt.abort(new Error('interrupted'));
    });
  }
}

/** Whether a signal stopped the run, and the exit code it asks for (128 + n). */
export function interruption() {
  return { interrupted, code: signalCode, signal: interrupt.signal };
}

/** A plain deadline, for the short calls: the probe and the fingerprint check. */
const deadline = (timeoutMs) => AbortSignal.any([AbortSignal.timeout(timeoutMs), interrupt.signal]);

/**
 * A deadline on silence instead of on the whole request.
 *
 * The app streams an upload's outcome and sends a keep-alive line every 15 s
 * while it works, so a batch that embeds for an hour is healthy as long as
 * lines keep coming. `touch()` on every chunk received restarts the clock.
 * Against an app without streaming nothing arrives until the end, and this is
 * the deadline of the whole request, as before.
 */
export function idleDeadline(ms, outer = interrupt.signal) {
  const controller = new AbortController();
  let timer = null;
  const state = {
    fired: false,
    signal: AbortSignal.any([controller.signal, outer]),
    touch() {
      clearTimeout(timer);
      timer = setTimeout(() => { state.fired = true; controller.abort(new DOMException('idle', 'TimeoutError')); }, ms);
    },
    clear() { clearTimeout(timer); },
  };
  state.touch();
  return state;
}

/** Cancel a wait even when the underlying filesystem operation cannot stop. */
function abortable(work, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

/**
 * How long to wait before the next attempt: the app's `Retry-After` or the
 * backoff, whichever is *longer*.
 *
 * It used to be the header *instead of* the backoff, and the app always said 1
 * second: three retries in three seconds, then a whole batch failed under
 * exactly the load a 429 announces.
 */
export function retryDelay(res, attempt) {
  const value = res?.headers.get('retry-after');
  const seconds = value === null || value === undefined ? NaN : Number(value);
  const specified = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value ?? '') - Date.now();
  const backoff = BACKOFF[Math.min(attempt, BACKOFF.length - 1)];
  return Math.min(60_000, Math.max(backoff, Number.isFinite(specified) ? specified : 0)) + Math.random() * 100;
}

/**
 * Whether another attempt makes sense. `status` is null when no response came.
 * A 429 is an app that is alive and busy and gets the long tail; a 5xx or a
 * refused connection gets three tries, as before.
 */
export function mayRetry(status, attempt) {
  if (status === 429) return attempt < RETRIES.busy;
  if (status === null || status >= 500) return attempt < RETRIES.failing;
  return false;
}

/**
 * The error text of a non-2xx answer. The app's errors are `{ message, code }`;
 * Fastify's own are `{ error, message }`. Reading only `error` printed
 * "(no message)" for every error the app wrote itself.
 */
export function errorText(status, body) {
  const message = body?.error ?? body?.message;
  return `HTTP ${status}: ${typeof message === 'string' && message ? message : '(no message)'}`;
}

/**
 * `lastUpdated` as epoch milliseconds, the way the app reads it: a number is
 * milliseconds already, a string must be ISO-8601, and a date-time without a
 * zone is UTC. `null` when it is none of those.
 *
 * A copy of `parseIsoDate` in `src/upload.ts`, because this script imports
 * nothing from `src/`; `tests/upload.test.mts` feeds both the same strings. The
 * two used to differ at the edges (`t`, a decimal comma, `+0200`): the script
 * then read local time or NaN where the app read UTC, and the item counted as
 * changed on every run.
 */
const ISO_DATE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[Tt ](\d{2}):(\d{2})(?::(\d{2})(?:[.,](\d{1,9}))?)?(Z|z|[+-]\d{2}(?::?\d{2})?)?)?$/;
export function parseLastUpdated(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'number') return value;
  if (typeof value !== 'string') return null;
  const m = ISO_DATE.exec(value.trim());
  if (!m) return null;
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map((v) => Number(v ?? 0));
  // Same rules as the app's parseIsoDate: no year before 1000 (Date.UTC maps
  // 0–99 onto the 1900s), and the fraction is truncated, not rounded.
  if (year < 1000) return null;
  if (month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59 || second > 59) return null;
  const ms = Math.floor(Number(`0.${m[7] ?? '0'}`) * 1000);
  const utc = Date.UTC(year, month - 1, day, hour, minute, second, ms);
  if (new Date(utc).getUTCDate() !== day) return null;
  const zone = m[8];
  if (!zone || zone === 'Z' || zone === 'z') return utc;
  const sign = zone[0] === '-' ? -1 : 1;
  const digits = zone.slice(1).replace(':', '');
  const offsetHours = Number(digits.slice(0, 2));
  const offsetMinutes = Number(digits.slice(2) || '0');
  if (offsetHours > 23 || offsetMinutes > 59) return null;
  return utc - sign * (offsetHours * 60 + offsetMinutes) * 60_000;
}

export function fingerprint(item) {
  return createHash('sha256').update(JSON.stringify([1, item.title ?? null, item.format ?? null, item.body])).digest('hex');
}

/**
 * Reads an upload answer: a stream of lines from an app that streams, one JSON
 * document from one that does not. Every chunk counts as a sign of life.
 */
async function readAnswer(res, idle, onLine) {
  const streamed = (res.headers.get('content-type') ?? '').startsWith(NDJSON);
  const decoder = new TextDecoder();
  let text = '';
  for await (const chunk of res.body ?? []) {
    idle.touch();
    text += decoder.decode(chunk, { stream: true });
    if (!streamed) continue;
    let end;
    while ((end = text.indexOf('\n')) !== -1) {
      const line = text.slice(0, end).trim(); text = text.slice(end + 1);
      if (line) onLine(JSON.parse(line));
    }
  }
  text += decoder.decode();
  if (streamed) { if (text.trim()) onLine(JSON.parse(text)); return { streamed }; }
  try { return { streamed, body: JSON.parse(text) }; } catch { return { streamed, body: null }; }
}

/**
 * Sends one batch and returns one outcome per entry, in entry order.
 *
 * Outcome flags the caller acts on: `timedOut` (no sign of life for the
 * idle limit), `lost` (the connection broke after the request went out, so
 * the app may have stored part of it), `noResponse` (not even a status line),
 * `interrupted` plus `inFlight` (Ctrl+C, with or without a request out).
 * `onItem` hears each outcome the moment a streamed line brings it.
 */
export async function sendBatch(run, entries, onItem = () => {}) {
  const { base, source, token, force, timeoutMs, metrics } = run;
  const url = `${base}/api/upload/${encodeURIComponent(source)}${force ? '?force=1' : ''}`;
  const outcomes = entries.map(() => null);
  const index = new Map(entries.map((e, i) => [e.item.id, i]));
  let sent = false;
  const settle = (i, outcome) => { if (outcomes[i] === null) { outcomes[i] = outcome; onItem(entries[i], outcome); } };
  const rest = (outcome) => entries.map((e, i) => outcomes[i] ?? { id: e.item.id, status: 'failed', ...outcome });
  const stopped = () => rest({ reason: sent ? 'interrupted while the app was working on it' : 'interrupted before it was sent',
    interrupted: true, inFlight: sent });
  // Serialised once per item and kept on the entry, so the halves of a batch
  // split after a 413 do not serialise their items again.
  const json = (entry) => (entry.json ??= JSON.stringify(entry.item));
  const payload = entries.length === 1 ? json(entries[0]) : `[${entries.map(json).join(',')}]`;
  for (let attempt = 0; ; attempt++) {
    if (interrupted) return stopped();
    let res, answer, summary = null, stoppedBy = null;
    const idle = idleDeadline(timeoutMs);
    try {
      metrics.requests++; metrics.bytes += Buffer.byteLength(payload);
      sent = true;
      res = await fetch(url, {
        method: 'POST', headers: { 'content-type': 'application/json', accept: `${NDJSON}, application/json`,
          authorization: `Bearer ${token}` },
        body: payload, signal: idle.signal,
      });
      idle.touch();
      answer = await readAnswer(res, idle, (line) => {
        if (line.type === 'item') {
          // By id; a validation failure may have none, and then its position
          // in the request is what identifies it.
          const i = typeof line.id === 'string' ? index.get(line.id)
            : Number.isInteger(line.index) && line.index < entries.length ? line.index : undefined;
          if (i !== undefined) settle(i, line);
        } else if (line.type === 'summary') summary = line;
        else if (line.type === 'error') stoppedBy = line;
      });
    } catch (err) {
      if (interrupted) return stopped();
      if (idle.fired) {
        // The app may well have stored part of this batch; the caller checks.
        return rest({ reason: `no sign of life from the app for ${Math.round(timeoutMs / 1000)}s`, timedOut: true });
      }
      // A refused connection never reached the app: safe to send again.
      // Anything else may have died halfway, so the caller asks first.
      const refused = res === undefined && err?.cause?.code === 'ECONNREFUSED';
      // Refused, or turned away with a 429: nothing of it is in the app, so
      // Ctrl+C during the wait is "not sent", not "in flight".
      if (refused) sent = false;
      if (refused && mayRetry(null, attempt)) { metrics.retries++; await sleep(retryDelay(null, attempt)); continue; }
      return rest({ reason: `network or response error: ${describeNetworkError(err)}`, noResponse: res === undefined,
        lost: !refused });
    } finally { idle.clear(); }
    if (!res.ok) {
      if (res.status === 429) sent = false;
      if (mayRetry(res.status, attempt)) { metrics.retries++; await sleep(retryDelay(res, attempt)); continue; }
      if (res.status === 413) {
        if (entries.length > 1) {
          const half = Math.ceil(entries.length / 2);
          return [...await sendBatch(run, entries.slice(0, half), onItem), ...await sendBatch(run, entries.slice(half), onItem)];
        }
        return rest({ reason: 'item is larger than the app accepts (HTTP 413). Split it, or raise server.maxUploadBytes (bodyLimit) in the app.' });
      }
      return rest({ reason: errorText(res.status, answer.body), httpStatus: res.status });
    }
    if (answer.streamed) {
      metrics.queueMs += summary?.timings?.queueMs ?? 0;
      if (stoppedBy) return rest({ reason: `the app stopped this request: ${stoppedBy.message ?? '(no message)'}` });
      // A stream that ends without its summary is a connection that broke.
      if (!summary) return rest({ reason: 'the connection ended before the app finished this batch', lost: true });
      return rest({ reason: 'the app returned no outcome for this ID' });
    }
    const body = answer.body;
    metrics.queueMs += body?.timings?.queueMs ?? 0;
    for (const r of body?.results ?? []) {
      const i = typeof r?.id === 'string' ? index.get(r.id) : Number.isInteger(r?.index) && r.index < entries.length ? r.index : undefined;
      if (i !== undefined) settle(i, r);
    }
    if (entries.length === 1 && body?.results?.length === 1) settle(0, body.results[0]);
    return rest({ reason: 'the app returned no outcome for this ID' });
  }
}

/**
 * Asks which entries the app already holds. Returns `{ unchanged, exists }`
 * (id sets), or null when the app could not be asked — then sending the bodies
 * stays the authoritative path. A 429 is waited out like an upload's: falling
 * back to full bodies is exactly the extra load a busy app does not need.
 */
export async function checkBatch(run, entries) {
  const results = await askCheck(run, entries.map(({ item }) => ({ id: item.id, url: item.url,
    hash: fingerprint(item), lastUpdated: parseLastUpdated(item.lastUpdated) })));
  if (!results) return null;
  return { unchanged: new Set(results.filter((r) => r.needed === false).map((r) => r.id)),
    // An older app does not say; `undefined` then means "unknown".
    exists: new Map(results.filter((r) => typeof r.exists === 'boolean').map((r) => [r.id, r.exists])) };
}

/**
 * One `POST …/check` of ready-made fingerprints. The results with an id, in
 * the app's order (which is the request's), or null when the app could not
 * be asked.
 */
export async function askCheck(run, checks) {
  const { base, source, token, timeoutMs, metrics } = run;
  const payload = JSON.stringify(checks);
  for (let attempt = 0; ; attempt++) {
    if (interrupted) return null;
    let status = null, response;
    try {
      metrics.requests++; metrics.bytes += Buffer.byteLength(payload);
      response = await fetch(`${base}/api/upload/${encodeURIComponent(source)}/check`, {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: payload, signal: deadline(timeoutMs),
      });
      status = response.status;
      const body = await response.json();
      if (response.ok && Array.isArray(body.results)) return body.results.filter((r) => r && typeof r.id === 'string');
    } catch { /* retried below when it makes sense */ }
    if (interrupted || !mayRetry(status, attempt)) return null;
    metrics.retries++; await sleep(retryDelay(response, attempt));
  }
}

/** How many batches in a row may get no response at all before the run stops. */
export const UNREACHABLE_AFTER = 3;

/**
 * Whether the app has stopped answering, after one more batch came back.
 *
 * Each batch retries for about twelve seconds before its items count as
 * failed. With the app down, 200,000 items made 4,000 batches of that: some
 * three hours of failures, one after another, before the closing line said
 * what was obvious after the first minute. A batch with no HTTP response at
 * all adds to the streak; any batch the app answered — even with an error —
 * resets it; a batch cut short by Ctrl+C says nothing either way.
 */
export function reachability(streak, outcomes) {
  const answered = outcomes.filter((o) => !o.interrupted);
  if (!answered.length) return { streak, stop: streak >= UNREACHABLE_AFTER };
  const next = answered.every((o) => o.noResponse) ? streak + 1 : 0;
  return { streak: next, stop: next >= UNREACHABLE_AFTER };
}

/**
 * What a stored-but-unconfirmed item counts as, once the fingerprint check
 * has found it. `existed` is what was known before it was sent: from the
 * check's `exists`, or false for a source that was empty when the run began.
 * Unknown stays unknown — `recovered` — rather than a guess in either count.
 */
export function recoveredStatus(existed) {
  if (existed === true) return 'updated';
  if (existed === false) return 'new';
  return 'recovered';
}

/**
 * Slices of at most `size` items and `bytes` of JSON, in order. The check
 * buffer is ten times an upload batch; the items it finds changed go out in
 * the upload's own batch size.
 */
export function slices(entries, size, bytes) {
  const out = [];
  let slice = [], total = 2;
  for (const entry of entries) {
    const b = (entry.bytes ?? Buffer.byteLength(JSON.stringify(entry.item))) + 1;
    if (slice.length && (slice.length >= size || total + b > bytes)) { out.push(slice); slice = []; total = 2; }
    slice.push(entry); total += b;
  }
  if (slice.length) out.push(slice);
  return out;
}

/**
 * At most `concurrency` active batches plus one bounded buffer; never collect
 * all bodies. `flushMs` is how long a partial buffer waits for company.
 */
export class BatchUploader {
  buffer = [];
  bytes = 2;
  running = new Set();
  timer = null;
  stopped = false;
  constructor(options, processBatch) { this.options = { flushMs: 25, ...options }; this.processBatch = processBatch; }
  get full() { return this.buffer.length >= this.options.batchSize || this.bytes >= this.options.batchBytes; }
  async add(entry) {
    if (interrupted || this.stopped) return;
    // The scanner's count of the item's JSON, not a second serialisation. It
    // differs slightly from what is sent (indentation, a trimmed id, a
    // --format default), and that is harmless: a batch the app finds too
    // large comes back as a 413 and is split.
    const bytes = entry.bytes ?? Buffer.byteLength(JSON.stringify(entry.item));
    while (this.buffer.length && (this.buffer.length >= this.options.batchSize || this.bytes + bytes + 1 > this.options.batchBytes)) {
      if (!this.flush()) await Promise.race(this.running);
      if (interrupted || this.stopped) return;
    }
    this.buffer.push(entry); this.bytes += bytes + 1;
    if (this.full) this.flush();
    this.arm();
  }
  /** Flush partial batches even while the next file is slow (or a FIFO). */
  arm() {
    if (!this.timer && this.buffer.length) this.timer = setTimeout(() => { this.timer = null; this.flush(); }, this.options.flushMs);
  }
  /** Nothing new goes out after this; what is in flight settles. */
  stop() { this.stopped = true; this.flush(); }
  flush() {
    if (interrupted || this.stopped) {
      clearTimeout(this.timer); this.timer = null;
      this.buffer = []; this.bytes = 2;
      return true;
    }
    if (!this.buffer.length) return true;
    if (this.running.size >= this.options.concurrency) return false;
    clearTimeout(this.timer); this.timer = null;
    const batch = this.buffer; this.buffer = []; this.bytes = 2;
    // A freed slot sends a *full* buffer at once; a partial one gets its timer,
    // so a big check buffer is not sent off as a handful because a slot freed
    // up while the file was still being read.
    const work = this.processBatch(batch).finally(() => { this.running.delete(work); if (this.full) this.flush(); else this.arm(); });
    this.running.add(work);
    return true;
  }
  async finish() {
    clearTimeout(this.timer); this.timer = null;
    // After Ctrl+C nothing new goes out; only what is in flight gets to settle.
    if (interrupted || this.stopped) this.buffer = [];
    while (this.buffer.length || this.running.size) {
      this.flush();
      if (this.running.size) await Promise.race(this.running);
    }
  }
}

/**
 * The batching shared by this script, crawl.js and upload-folder.js: a
 * `BatchUploader` whose batches go past the fingerprint check (when
 * `checking`), are sent in upload-sized slices, and whose lost or timed-out
 * items are recovered through `/check`. `record(entry, outcome)` hears every
 * entry exactly once. An entry is `{ item, where?, bytes?, surveyed?, existed? }`.
 *
 * `state.unreachable` is set (and the uploader stopped) once `reachability`
 * says the app is gone; `state.authFailed` holds the reason of a 401/403, and
 * with `stopOnAuth` that stops the uploader too — every next batch would get
 * the same answer.
 */
export function uploadPipeline({ run, canVerify, checking = false, surveyed = false, sourcePages, concurrency,
  uploadSize, uploadBytes, checkSize = CHECK_BATCH, record, stopOnAuth = false }) {
  const state = { unanswered: 0, unreachable: false, timedOutBatch: false, authFailed: null };

  /**
   * Items whose answer was lost — a timeout, a broken connection — asked about
   * once the app answers again. Stored ones count as what they were; one that
   * is not there and whose connection broke is sent once more. A timed-out
   * one is not: the app may still be working on it, and the next run compares
   * anyway. This ran for timeouts only, so an app restart turned every item
   * it had stored into a failure.
   */
  const recover = async (slice, outcomes, complete) => {
    const unsure = slice.map((entry, i) => [entry, i]).filter(([, i]) => outcomes[i].timedOut || outcomes[i].lost);
    if (!unsure.length || interrupted || !canVerify) return outcomes;
    const known = await checkBatch(run, unsure.map(([entry]) => entry));
    if (!known) {
      for (const [, i] of unsure) outcomes[i] = { ...outcomes[i], reason: `${outcomes[i].reason}; the app may have stored it, a rerun verifies` };
      return outcomes;
    }
    const resend = [];
    for (const [entry, i] of unsure) {
      if (known.unchanged.has(entry.item.id)) {
        outcomes[i] = { id: entry.item.id, status: recoveredStatus(entry.existed), recovered: true,
          reason: `stored by the app before ${outcomes[i].timedOut ? 'the client timed out' : 'the connection broke'}; verified by fingerprint` };
      } else if (outcomes[i].lost) resend.push([entry, i]);
    }
    if (resend.length && !interrupted) {
      const again = await sendBatch(run, resend.map(([entry]) => entry), complete);
      resend.forEach(([, i], j) => { outcomes[i] = again[j]; });
    }
    return outcomes;
  };

  const uploader = new BatchUploader({ concurrency,
    // With the pre-check on, the buffer is a *check* batch: one request asks
    // about up to 500 items, and only the changed ones go out, in upload-sized
    // slices. Measured on a rerun of unchanged items: see CLAUDE.md.
    // Once the survey has answered for every item, only changed items reach
    // the uploader and they go out in upload batches straight away.
    batchSize: checking && !surveyed ? checkSize : uploadSize,
    batchBytes: checking && !surveyed ? CHECK_BYTES : uploadBytes,
    flushMs: checking && !surveyed ? 300 : 25,
  }, async (batch) => {
    const open = new Set(batch);
    const complete = (entry, outcome) => { if (open.delete(entry)) record(entry, outcome); };
    try {
      let needed = batch;
      // A source that was empty when the run began held none of these ids.
      if (sourcePages === 0) batch.forEach((e) => { e.existed = false; });
      // Items the survey already found changed are not asked about again.
      const unknown = checking ? batch.filter((e) => !e.surveyed) : [];
      if (unknown.length) {
        const known = await checkBatch(run, unknown);
        if (known) {
          unknown.forEach((e) => { e.existed = known.exists.get(e.item.id); });
          needed = batch.filter((e) => e.surveyed || !known.unchanged.has(e.item.id));
          unknown.filter((e) => known.unchanged.has(e.item.id)).forEach((e) => complete(e, { status: 'skipped', reason: 'unchanged: fingerprint matched' }));
        }
      }
      for (const slice of slices(needed, uploadSize, uploadBytes)) {
        if (interrupted || uploader.stopped) {
          slice.forEach((e) => complete(e, { status: 'failed', reason: 'not sent', notSent: true }));
          continue;
        }
        const outcomes = await recover(slice, await sendBatch(run, slice, complete), complete);
        if (slice.length > 1 && outcomes.some((o) => o.timedOut && o.status === 'failed')) state.timedOutBatch = true;
        slice.forEach((e, i) => complete(e, outcomes[i]));
        const denied = outcomes.find((o) => o.httpStatus === 401 || o.httpStatus === 403);
        if (denied && !state.authFailed) {
          state.authFailed = denied.reason;
          if (stopOnAuth) uploader.stop();
        }
        const verdict = reachability(state.unanswered, outcomes);
        state.unanswered = verdict.streak;
        if (verdict.stop && !state.unreachable) { state.unreachable = true; uploader.stop(); }
      }
    } catch (error) { open.forEach((e) => complete(e, { status: 'failed', reason: error.message })); }
  });
  return { uploader, state };
}

/* ---------------- reporting ---------------- */

/** One glyph per outcome, so a long run stays scannable. */
const MARK = { new: '+', updated: '~', skipped: '=', failed: '✗', recovered: '*' };

/**
 * The line after Ctrl+C (or SIGTERM/SIGHUP). It said "0 handled, 200 not
 * sent" when a hundred had gone out and seventy-two were stored: everything
 * without an answer counted as never sent. What was in flight is its own
 * number, because only a rerun can say what became of it.
 */
export function interruptLine({ handled, inFlight, notSent, total }) {
  const remaining = total === null ? `${notSent}+` : String(Math.max(notSent, total - handled - inFlight));
  return `  ${handled} item(s) handled, ${inFlight} in flight, ${remaining} not sent.` +
    (inFlight ? ` The app may have stored the ${inFlight} in flight; a rerun verifies.` : '') +
    ' Rerun the same command to resume; what is stored is skipped.';
}

/**
 * The advice after timeouts. A smaller batch only helps a batch: when a
 * single item ran out of time, raising the limit is the only knob, and
 * "lower --batch-size" sent people to a setting that could not help.
 */
export function timeoutHint({ timedOut, batched, batchSize, timeoutS, force }) {
  const knobs = batched ? `lower --batch-size (now ${batchSize}) or raise --timeout (now ${timeoutS}s)` : `raise --timeout (now ${timeoutS}s)`;
  return `  ${timedOut} item(s) timed out; completion could not be verified. The limit is on silence from the app: ` +
    `${knobs}, then rerun${force ? ' with --force' : ''}.`;
}

export function formatDuration(seconds) {
  let remaining = seconds;
  let result = '';
  for (const [unit, size] of [['d', 86400], ['h', 3600], ['m', 60]]) {
    const value = Math.floor(remaining / size);
    if (value) result += `${value}${unit}`;
    remaining %= size;
  }
  return `${result}${remaining}s`;
}

/**
 * Whether a progress snapshot is due. A terminal redraws its fixed area at
 * most ten times a second. Redirected output appends a line per snapshot, and
 * once a second made a log of 3,600 lines per hour of upload; there it is
 * every 10 seconds or every 5% of the total, whichever comes first.
 */
export function snapshotDue({ terminal, sinceMs, completed, lastCompleted, total }) {
  if (terminal) return sinceMs >= 100;
  if (sinceMs >= 10_000) return true;
  return Boolean(total) && completed - lastCompleted >= total / 20;
}

/**
 * Fixed terminal area; redirected output gets occasional plain-text snapshots.
 *
 * `stream` and `now` are parameters and not globals so a test can hand it a
 * buffer and a clock: without that, nothing about the bar is checkable.
 *
 * @param {boolean} quiet
 * @param {{ isTTY?: boolean, columns?: number, write: (text: string) => unknown }} [stream]
 * @param {() => number} [now]
 */
export function progress(quiet, stream = process.stdout, now = Date.now) {
  const terminal = Boolean(stream.isTTY) && process.env.TERM !== 'dumb';
  let previous = [], state = null, last = -Infinity, lastCompleted = 0, started = null;
  const clear = () => {
    if (!terminal || !previous.length) return;
    const width = Math.max(1, stream.columns || 80);
    const rows = previous.reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / width)), 0);
    stream.write('\r\x1b[2K' + '\x1b[1A\r\x1b[2K'.repeat(rows - 1));
    previous = [];
  };
  const wrap = (tokens, width) => {
    const lines = []; let line = '';
    for (const token of tokens) {
      if (line && line.length + token.length + 3 > width) { lines.push(line); line = ''; }
      line += (line ? '   ' : '') + token;
    }
    if (line) lines.push(line);
    // Very narrow terminals still must not wrap invisibly and break cursor movement.
    return lines.flatMap((text) => Array.from({ length: Math.ceil(text.length / width) }, (_, i) => text.slice(i * width, (i + 1) * width)));
  };
  const render = (force = false) => {
    if (quiet || !state) return;
    if (!force && !snapshotDue({ terminal, sinceMs: now() - last, completed: state.completed,
      lastCompleted, total: state.total })) return;
    last = now(); lastCompleted = state.completed;
    const width = Math.max(1, (stream.columns || 80) - 1);
    const { completed, total, counts, counting } = state;
    const known = total !== null;
    const percent = known ? (total ? Math.min(100, completed * 100 / total) : 100) : null;
    // Never round an unfinished upload up to 100%.
    const label = percent === null ? '--%' : `${Math.floor(percent)}%`;
    const suffix = ` ${label} (${completed} out of ${known ? total : '?'}${counting ? ' files' : ''})`;
    const size = Math.max(1, Math.min(36, width - suffix.length - 2));
    const filled = percent === null ? 0 : Math.floor(size * percent / 100);
    const bar = `[${'#'.repeat(filled)}${'-'.repeat(size - filled)}]`;
    const lines = counting ? wrap(['Counting items...'], width) : [];
    lines.push(...wrap([bar + suffix], width));
    if (counts) {
      const digits = String(total ?? completed).length;
      const number = (n) => String(n).padStart(digits);
      lines.push(...wrap([`Skipped: ${number(counts.skipped)}`, `Failed: ${number(counts.failed)}`, `Updated: ${number(counts.updated)}`, `New: ${number(counts.new)}`], width));
      const rate = completed / Math.max(0.001, (now() - started) / 1000);
      const eta = known && rate ? Math.ceil(Math.max(0, total - completed) / rate) : null;
      lines.push(...wrap([`${rate.toFixed(1)} items/s`, `ETA: ${eta === null ? '--' : `~${formatDuration(eta)}`}`], width));
    }
    clear();
    stream.write(lines.join('\n') + (terminal ? '' : '\n'));
    if (terminal) previous = lines;
  };
  return {
    counting(completed, total) { state = { completed, total, counting: true }; render(); },
    update(completed, total, counts) {
      const first = started === null;
      if (first) started = now();
      state = { completed, total, counts: { ...counts }, counting: false };
      render(first);
    },
    log(line) { if (!quiet) { clear(); stream.write(line + '\n'); render(true); } },
    finish() { render(true); if (!quiet && terminal) stream.write('\n'); previous = []; },
  };
}

export function report(status, where, item, detail) {
  return `   ${MARK[status] ?? '?'} ${status.padEnd(7)} ${item.id ? `${item.id}  ` : ''}${item.url}` +
    (detail ? `\n       ${detail}` : '') +
    (where && status === 'failed' ? `\n       in ${where}` : '');
}

/* ---------------- main ---------------- */

export async function main(argv = process.argv.slice(2)) {
  loadDotEnv();
  const args = parseArgs(argv);
  if (args.help) { console.log(USAGE); return 0; }
  onSignals();

  let base = args.url ?? process.env.SITEMIND_URL ?? '';
  if (!base) {
    base = interactive
      ? await ask('Address of the app', 'http://localhost:4173')
      : demand('The address of the app', '--url or SITEMIND_URL');
  }
  base = normalizeBase(base);

  let token = args.token ?? process.env.SITEMIND_ACCESS_TOKEN ?? '';
  if (!token) {
    token = interactive
      ? await askSecret('Access token')
      : demand('The access token', '--token or SITEMIND_ACCESS_TOKEN');
  }

  // Validates the token and returns the sources in one call. That way a wrong
  // token surfaces before you have filled everything in, instead of at item 1.
  let { sources, upload: capabilities } = await probeUpload({ base, token, timeoutMs: args.timeoutMs ?? DEFAULT_TIMEOUT_MS });
  if (!sources.length && !(args.source && args.title)) {
    throw new Error(`${base} has no sources yet. Register one with --source <id> --title <title>.`);
  }

  let source = args.source;
  if (!source) {
    if (!interactive) demand('The source', '--source');
    console.log('\n  Sources:');
    sources.forEach((s, i) => {
      console.log(`   ${String(i + 1).padStart(2)}. ${s.id}  —  ${s.title} (${s.pages} pages)`);
    });
    console.log('');
    for (;;) {
      const choice = await ask('Which source', sources.length === 1 ? sources[0].id : '');
      const gekozen = pickSource(choice, sources);
      if (gekozen) { source = gekozen; break; }
      console.log(`  "${choice}" is none of the sources above.`);
    }
  } else if (!sources.some((s) => s.id === source)) {
    const known = sources.length ? ` Known: ${sources.map((s) => s.id).join(', ')}.` : '';
    if (!args.title) {
      throw new Error(`"${source}" is not a source on ${base}.${known} ` +
        'To register it, pass --title <title> as well (POST /api/upload).');
    }
    if (args.dryRun) console.log(`  --dry-run: "${source}" would be registered as "${args.title}".`);
    else {
      const registered = await registerSource({ base, token, source, title: args.title, timeoutMs: args.timeoutMs ?? DEFAULT_TIMEOUT_MS },
        (line) => { if (!args.quiet) console.log(`  ${line}`); });
      sources = [...sources, { ...registered, pages: 0 }];
    }
  }

  // More requests than the app has embedding slots add no throughput: they
  // queue behind the model and spend the deadline waiting. Measured with one
  // slot: four concurrent batches of fifty pages all timed out while sixty
  // pages had in fact been stored. An explicit --concurrency still wins.
  let concurrencyNote = null;
  const slots = capabilities?.embedConcurrency;
  if (!args.concurrencyExplicit && Number.isInteger(slots) && slots > 0 && slots < args.concurrency) {
    args.concurrency = slots;
    concurrencyNote = `  Concurrency set to ${slots}: the app embeds ${slots} batch(es) at a time; more would only queue. Pass --concurrency to override.`;
  }

  let path = args.paths[0];
  if (!path) {
    if (!interactive) demand('The path to the items', 'a file or folder as an argument');
    path = await ask('File or folder with JSON items');
    if (!path) throw new Error('No path given.');
  }

  const { abs, files, countable } = await collectFiles(path);

  if (!files.length) {
    console.log(`\n  No .json files in ${abs}.\n`);
    return 1;
  }
  if (!args.quiet) console.log(`\n  ${files.length} file(s) found`);
  if (!args.quiet && concurrencyNote) console.log(concurrencyNote);

  if (interactive && !args.yes && !args.dryRun) {
    const yes = await ask(
      `\n  Send the items in ${files.length} file(s) to "${source}" on ${base}? [y/N]`,
      'N',
    );
    if (!/^y(es)?$/i.test(yes)) {
      console.log('  Aborted.\n');
      return 1;
    }
  }

  // Explicit flag, then the environment, then the default. `||` on the second
  // step on purpose: an empty or unparseable SITEMIND_TIMEOUT_MS should fall
  // through to the default rather than become NaN.
  const timeoutMs =
    args.timeoutMs ?? (Number(process.env.SITEMIND_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS);
  const started = Date.now();
  const counts = { new: 0, updated: 0, skipped: 0, failed: 0, recovered: 0 };
  // Items without an explicit "format" get one guessed by the app. Counting
  // them keeps that guess visible: reading text as html silently drops content,
  // so you want to know it happened.
  const guessed = {};
  const failures = [];
  const seen = newSeen();
  const display = progress(args.quiet);
  const fileErrors = new Map();
  const metrics = { requests: 0, bytes: 0, retries: 0, queueMs: 0, extractMs: 0, embedMs: 0, storeMs: 0, embeddedChunks: 0, reusedChunks: 0 };
  const run = { base, source, token, force: args.force, timeoutMs, metrics };
  const sourcePages = sources.find((s) => s.id === source)?.pages;
  // A fingerprint proves the content is present, but cannot prove --force
  // reprocessed it; so neither the pre-check nor the recovery runs with it.
  const canVerify = !args.force && capabilities?.fingerprintVersion === 1;
  const checking = args.check && canVerify && sourcePages > 0;
  const uploadSize = Math.min(args.batchSize, capabilities?.maxItems ?? 1000);
  const uploadBytes = Math.min(args.batchBytes, capabilities?.maxBytes ?? args.batchBytes);
  const checkSize = Math.min(CHECK_BATCH, capabilities?.maxItems ?? 1000);
  // With the pre-check on, counting asks the app about every item as it goes.
  const survey = checking && !args.dryRun
    ? new Survey({ size: checkSize, concurrency: args.concurrency, format: args.format }, (checks) => askCheck(run, checks))
    : null;
  const sizes = await countItems(files, countable, (done, total) => display.counting(done, total), fileErrors, survey);
  await survey?.finish();
  // Every file has its verdicts: the upload pass sends only what is needed,
  // so its batches are upload batches. A FIFO, or a check that failed, keeps
  // the check batches for the items without one.
  const surveyed = survey !== null && files.every((f) => fileErrors.has(f) ||
    survey.plans.get(f)?.verdicts.every((v) => v !== VERDICT.UNKNOWN));
  let totalItems = sizes.size === files.length ? [...sizes.values()].reduce((sum, n) => sum + n, 0) : null;
  let read = 0;
  let rejectedCount = 0;
  let defaulted = 0;
  let ownFormat = 0;
  let sharedUrls = 0;
  /** Read but never sent, because of Ctrl+C or an unreachable app; these are not failures. */
  let notSent = 0;
  /** Sent, then Ctrl+C before the answer: the app may have stored them. */
  let inFlight = 0;
  /** Unconfirmed items the fingerprint check found stored; see `recover` below. */
  let recovered = 0;
  /** Items that stayed failed because the request timed out; they steer the hint below. */
  let timedOut = 0;

  const handledCount = () => Object.values(counts).reduce((sum, n) => sum + n, 0);
  const tick = () => display.update(args.dryRun ? read + rejectedCount : handledCount(), totalItems, counts);
  tick();
  const record = ({ where, item }, outcome) => {
    if (outcome.interrupted || outcome.notSent) { if (outcome.inFlight) inFlight++; else notSent++; return; }
    const status = Object.hasOwn(counts, outcome.status) ? outcome.status : 'failed';
    counts[status]++;
    if (outcome.recovered) recovered++;
    if (outcome.timedOut && status === 'failed') timedOut++;
    if (status === 'failed') failures.push({ where, url: item.url, reason: outcome.reason ?? '(no reason given)' });
    if (outcome.detectedFormat) guessed[outcome.detectedFormat] = (guessed[outcome.detectedFormat] ?? 0) + 1;
    for (const key of ['extractMs', 'embedMs', 'storeMs']) metrics[key] += outcome.timings?.[key] ?? 0;
    for (const key of ['embeddedChunks', 'reusedChunks']) metrics[key] += outcome[key] ?? 0;
    tick();
    if (args.verbose) display.log(report(status, where, item, outcome.reason));
  };

  const { uploader, state } = uploadPipeline({
    run, canVerify, checking, surveyed, sourcePages, concurrency: args.concurrency,
    uploadSize, uploadBytes, checkSize, record,
  });
  for (const file of files) {
    if (interrupted || state.unreachable) break;
    let actual = 0;
    const plan = survey?.plans.get(file);
    const action = plan ? fileAction(plan, fileStamp(file)) : 'read';
    const entries = action === 'skip' ? replayFile(file, abs, seen, plan) : readOneFile(file, abs, seen, fileErrors.get(file));
    for await (const entry of entries) {
      if (interrupted || state.unreachable) break;
      actual++;
      if (entry.reason) {
        rejectedCount++; counts.failed++;
        failures.push({ where: entry.where, reason: entry.reason });
        if (args.verbose) display.log(`   ✗ ${entry.where}: ${entry.reason}`);
      } else {
        read++;
        if (entry.warning) {
          sharedUrls++;
          if (args.verbose) display.log(`   ! ${entry.where}: ${entry.item.id} ${entry.warning}`);
        }
        if (entry.item.format === undefined) {
          if (args.format) { entry.item.format = args.format; defaulted++; }
        } else if (args.format) ownFormat++;
        const verdict = action === 'read' ? VERDICT.UNKNOWN : plan.verdicts[entry.index] ?? VERDICT.UNKNOWN;
        if (verdict === VERDICT.UNCHANGED) record(entry, { status: 'skipped', reason: 'unchanged: fingerprint matched' });
        else if (!args.dryRun) {
          if (isNeeded(verdict)) { entry.surveyed = true; entry.existed = existedOf(verdict); }
          await uploader.add(entry);
        }
      }
      tick();
    }
    survey?.discard(file);
    if (interrupted || state.unreachable) break;
    if (totalItems !== null) totalItems += actual - sizes.get(file);
    sizes.set(file, actual);
    if (totalItems === null && sizes.size === files.length) totalItems = [...sizes.values()].reduce((sum, n) => sum + n, 0);
    tick();
  }
  await uploader.finish();
  const { unreachable, timedOutBatch } = state;
  tick();
  display.finish();

  if (!args.quiet && defaulted) {
    console.log(
      `  --format ${args.format} applied to ${defaulted} item(s)` +
        (ownFormat ? `; ${ownFormat} carried their own format` : ''),
    );
  }

  if (!read && !interrupted) {
    for (const f of failures) console.log(`   ✗ ${f.where}: ${f.reason}`);
    console.log(`\n  Nothing to send: ${files.length} file(s) held no usable item.\n`);
    return 1;
  }

  if (args.dryRun && !interrupted) {
    for (const f of failures) console.log(`   ✗ ${f.where}: ${f.reason}`);
    console.log(
      `\n  --dry-run: ${read} item(s) read and validated` +
        (rejectedCount ? `, ${rejectedCount} rejected` : '') +
        '; nothing was sent.\n',
    );
    return rejectedCount ? 1 : 0;
  }

  const elapsed = Math.max(0.001, (Date.now() - started) / 1000);
  const seconds = Math.round(elapsed);
  const handled = handledCount();
  console.log(
    `\n  ${interrupted ? 'Interrupted' : unreachable ? 'Stopped' : 'Done'} in ${seconds}s: ${counts.new} new, ${counts.updated} updated, ` +
      `${counts.skipped} skipped, ${counts.failed} failed` +
      (counts.recovered ? `, ${counts.recovered} recovered` : '') +
      (rejectedCount ? ` (${rejectedCount} rejected before sending)` : '') +
      '.',
  );
  if (interrupted) console.log(interruptLine({ handled, inFlight, notSent, total: totalItems }));
  if (unreachable && !interrupted) {
    const remaining = totalItems === null ? 'the rest' : String(Math.max(0, totalItems - handled));
    console.log(`  App unreachable at ${base}: ${UNREACHABLE_AFTER} batches in a row got no response, so reading stopped. ` +
      `${handled} item(s) handled, ${remaining} not sent. Items reported failed may already be stored by the app. ` +
      'Start the app or check the address, then rerun; what is stored is skipped.');
  }
  if (recovered) {
    console.log(`  ${recovered} item(s) lost their answer (timeout or broken connection) but were found stored by the app; ` +
      (counts.recovered ? `${counts.recovered} counted as recovered because the app could not say whether they were new.` : 'counted as new or updated.'));
  }
  // Measured: fifty Confluence-sized pages per request against a CPU embedder
  // need minutes. Say which knobs exist instead of leaving "timed out" as the
  // whole diagnosis.
  if (timedOut) {
    console.log(timeoutHint({ timedOut, batched: timedOutBatch, batchSize: args.batchSize, timeoutS: Math.round(timeoutMs / 1000), force: args.force }));
  }
  if (sharedUrls) {
    console.log(`  ${sharedUrls} item(s) share a URL with another id; each id is its own page. Check the export if that is not intended.`);
  }
  console.log(`  ${(handled / elapsed).toFixed(1)} items/s · ${metrics.requests} requests · ${(metrics.bytes / 1048576).toFixed(2)} MiB sent · ${metrics.retries} retries`);
  if (metrics.embeddedChunks || metrics.reusedChunks) {
    console.log(`  Chunks: ${metrics.embeddedChunks} embedded, ${metrics.reusedChunks} reused`);
    console.log(`  Cumulative server time: queue ${metrics.queueMs}ms · extract ${metrics.extractMs}ms · embed/wait ${metrics.embedMs}ms · store ${metrics.storeMs}ms (parallel work overlaps)`);
  }
  // Nothing new and nothing failed means this source was already complete. That
  // is not the same as "nothing happened", and the difference has to be visible
  // — otherwise a successful resume looks like an upload that does not work.
  if (counts.new === 0 && counts.updated === 0 && counts.failed === 0 && counts.skipped > 0 && !recovered) {
    console.log('  Everything was already there; nothing needed reprocessing.');
  }
  const guessedTotal = Object.values(guessed).reduce((a, b) => a + b, 0);
  if (guessedTotal) {
    const detail = Object.entries(guessed)
      .map(([f, n]) => `${n} ${f}`)
      .join(', ');
    console.log(
      `  ${guessedTotal} item(s) had no "format"; the app guessed: ${detail}. ` +
        `Set it explicitly if that is wrong.`,
    );
  }
  for (const f of failures) console.log(`   ✗ ${f.where}${f.url ? ` (${f.url})` : ''}: ${f.reason}`);
  console.log('');

  if (interrupted) return signalCode;
  return counts.failed || rejectedCount || unreachable ? 1 : 0;
}

/**
 * Only run when this file is the entry point. Without this guard `main()` also
 * runs when a test imports the file, and then not a single function in here can
 * be tested on its own. `import.meta.main` only exists from Node 24.2 onwards
 * and `engines` says 24, so we compare paths instead.
 */
function isEntrypoint() {
  const start = process.argv[1];
  if (!start) return false;
  try {
    return realpathSync(start) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntrypoint()) {
  main()
    .then((code) => {
      rl?.close();
      process.exit(code);
    })
    .catch((err) => {
      rl?.close();
      if (interrupted) {
        console.log('\n  Interrupted before uploading. Rerun the same command to resume.\n');
        process.exit(signalCode);
      }
      console.error(`\n  ${err.message}\n`);
      process.exit(1);
    });
}
