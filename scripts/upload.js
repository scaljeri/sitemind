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
 * This file is English while the rest of the codebase is Dutch. That is not an
 * oversight: this tool is distributed on its own, and so is the HTTP contract it
 * speaks. What the application says in its own terminal and UI stays Dutch.
 */

import { readdir, stat } from 'node:fs/promises';
import { createReadStream, realpathSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline/promises';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

// `.env` is optional: everything can also come from a flag or the environment.
// The `?.` only covers an old Node without this function — a missing file throws
// ENOENT, and that must not take the script down.
try {
  process.loadEnvFile?.('.env');
} catch {
  /* no .env; then everything comes from the command line or the environment */
}

/** The formats the app understands; --format has to be one of these. */
const FORMATS = ['text', 'markdown', 'html'];

/* ---------------- arguments ---------------- */

const USAGE = `
Usage: node scripts/upload.js [--source <id>] [path] [options]

  --source <id>    The source the items belong to.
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
  --timeout <s>    Seconds one request may take before it is given up on
                   (default 120). A failed item is retried by the next run.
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
    if (entry.name.startsWith('.')) continue;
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

export async function* jsonItems(file) {
  interrupt.signal.throwIfAborted();
  const stream = createReadStream(file, { encoding: 'utf8', highWaterMark: 64 * 1024 });
  const iterator = stream[Symbol.asyncIterator]();
  async function* chunks() {
    for (;;) {
      // destroy() alone cannot unblock a FIFO still waiting in open/read.
      // Stop waiting ourselves so main can print its summary and exit.
      const next = await abortable(iterator.next(), interrupt.signal);
      if (next.done) return;
      yield next.value;
    }
  }
  try { yield* parseJsonItems(chunks()); } finally { stream.destroy(); }
}

/** Count entries, not files; discard each document immediately after counting. */
export async function countItems(files, countable, onProgress, errors = new Map()) {
  const sizes = new Map();
  let next = 0, scanned = 0;
  onProgress(0, files.length);
  await Promise.all(Array.from({ length: Math.min(4, files.length) }, async () => {
    while (next < files.length && !interrupted) {
      const file = files[next++];
      if (countable.has(file)) {
        try {
          let count = 0;
          for await (const _item of jsonItems(file)) count++;
          sizes.set(file, count);
        } catch (err) {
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
 * Streams one object or array, yielding a validated item or rejection at a time.
 * Malformed regular files found during counting are rejected before any upload.
 */
export async function* readOneFile(file, abs, seen, priorError) {
  const name = file.startsWith(abs) ? file.slice(abs.length + 1) || file.split(sep).pop() : file;
  if (priorError) { yield { where: name, reason: priorError }; return; }
  try {
    for await (const frame of jsonItems(file)) {
      const where = frame.array ? `${name}#${frame.index}` : name;
      const item = frame.value;
      const reason = frame.error ?? validate(item);
      if (reason) { yield { where, reason }; continue; }
      item.id = item.id.trim();
      const sameId = seen.id.get(item.id);
      if (sameId !== undefined) {
        yield { where, reason: `duplicate id "${item.id}", already seen in ${sameId}` };
        continue;
      }
      seen.id.set(item.id, where);
      // Two ids on one URL are accepted (the URL is metadata), but it is the
      // one way duplicate content gets in, so say so instead of staying quiet.
      const sameUrl = seen.url.get(item.url);
      if (sameUrl === undefined) seen.url.set(item.url, { id: item.id, where });
      yield { where, item, bytes: frame.bytes, warning: sameUrl && sameUrl.id !== item.id
        ? `shares its URL with id "${sameUrl.id}" (${sameUrl.where}); both become separate pages` : undefined };
    }
  } catch (err) {
    if (!interrupted) yield { where: name, reason: `cannot read JSON: ${err.message}` };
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
    if (!Number.isFinite(new Date(item.lastUpdated).getTime())) {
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

/* ---------------- sending ---------------- */

const BACKOFF = [1000, 3000, 8000];
const DEFAULT_TIMEOUT_MS = 120_000;
const sleep = (ms) => delay(ms, undefined, { signal: interrupt.signal }).catch((err) => {
  if (!interrupted) throw err;
});

/**
 * Ctrl+C. One controller for the whole run: reading stops, in-flight requests
 * are aborted, and the summary so far is printed. Nothing is saved locally —
 * the database is the state, and a rerun resumes from it.
 */
const interrupt = new AbortController();
let interrupted = false;
process.once('SIGINT', () => { interrupted = true; interrupt.abort(new Error('interrupted')); });

/** A per-request deadline that also ends on Ctrl+C. */
const deadline = (timeoutMs) => AbortSignal.any([AbortSignal.timeout(timeoutMs), interrupt.signal]);

/** Cancel a wait even when the underlying filesystem operation cannot stop. */
function abortable(work, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

export function retryDelay(res, attempt) {
  const value = res?.headers.get('retry-after');
  const seconds = value === null || value === undefined ? NaN : Number(value);
  const specified = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value ?? '') - Date.now();
  return Math.min(60_000, Math.max(0, Number.isFinite(specified) ? specified : BACKOFF[attempt])) + Math.random() * 100;
}

export function fingerprint(item) {
  return createHash('sha256').update(JSON.stringify([1, item.title ?? null, item.format ?? null, item.body])).digest('hex');
}

async function sendBatch(base, source, token, entries, force, timeoutMs, metrics) {
  const url = `${base}/api/upload/${encodeURIComponent(source)}${force ? '?force=1' : ''}`;
  const failed = (reason, extra = {}) => entries.map(({ item }) => ({ id: item.id, status: 'failed', reason, ...extra }));
  // Serialised once per item and kept on the entry, so the halves of a batch
  // split after a 413 do not serialise their items again.
  const json = (entry) => (entry.json ??= JSON.stringify(entry.item));
  const payload = entries.length === 1 ? json(entries[0]) : `[${entries.map(json).join(',')}]`;
  for (let attempt = 0; ; attempt++) {
    if (interrupted) return failed('interrupted before the app answered', { interrupted: true });
    let res, body;
    try {
      metrics.requests++; metrics.bytes += Buffer.byteLength(payload);
      res = await fetch(url, {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: payload, signal: deadline(timeoutMs),
      });
      // The deadline also covers a response that sends headers and then stalls.
      const raw = await res.text();
      try { body = JSON.parse(raw); } catch { body = null; }
    } catch (err) {
      if (interrupted) return failed('interrupted before the app answered', { interrupted: true });
      if (err.name === 'TimeoutError' || err.name === 'AbortError') {
        // The app may well have stored part of this batch; the caller checks.
        return failed(`timed out after ${Math.round(timeoutMs / 1000)}s; rerun to resume completed items`, { timedOut: true });
      }
      // `noResponse`: not even a status line came back. That is what tells an
      // app that is down apart from one that is slow or refusing.
      if (attempt >= BACKOFF.length) return failed(`network or response error: ${describeNetworkError(err)}`, { noResponse: res === undefined });
      metrics.retries++; await sleep(retryDelay(null, attempt)); continue;
    }
    if ((res.status === 429 || res.status >= 500) && attempt < BACKOFF.length) {
      metrics.retries++; await sleep(retryDelay(res, attempt)); continue;
    }
    if (res.status === 413) {
      if (entries.length > 1) {
        const half = Math.ceil(entries.length / 2);
        return [...await sendBatch(base, source, token, entries.slice(0, half), force, timeoutMs, metrics),
          ...await sendBatch(base, source, token, entries.slice(half), force, timeoutMs, metrics)];
      }
      return failed('item is larger than the app accepts (HTTP 413). Split it, or raise server.maxUploadBytes (bodyLimit) in the app.');
    }
    if (!res.ok) return failed(`HTTP ${res.status}: ${body?.error ?? '(no message)'}`);
    metrics.queueMs += body?.timings?.queueMs ?? 0;
    const results = new Map((body?.results ?? []).filter((r) => typeof r.id === 'string').map((r) => [r.id, r]));
    return entries.map(({ item }) => results.get(item.id) ??
      (entries.length === 1 && body?.results?.length === 1 ? body.results[0] :
        { id: item.id, status: 'failed', reason: 'the app returned no outcome for this ID' }));
  }
}

async function checkBatch(base, source, token, entries, timeoutMs, metrics) {
  const payload = JSON.stringify(entries.map(({ item }) => ({ id: item.id, url: item.url,
    hash: fingerprint(item), lastUpdated: item.lastUpdated == null ? null : new Date(item.lastUpdated).getTime() })));
  try {
    metrics.requests++; metrics.bytes += Buffer.byteLength(payload);
    const response = await fetch(`${base}/api/upload/${encodeURIComponent(source)}/check`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: payload, signal: deadline(timeoutMs),
    });
    const body = await response.json();
    if (!response.ok || !Array.isArray(body.results)) return new Set();
    return new Set(body.results.filter((r) => r.needed === false).map((r) => r.id));
  } catch { return new Set(); } // Optional optimization: a full upload remains authoritative.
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

/** At most concurrency active batches plus one bounded buffer; never collect all bodies. */
export class BatchUploader {
  buffer = [];
  bytes = 2;
  running = new Set();
  timer = null;
  stopped = false;
  constructor(options, processBatch) { this.options = options; this.processBatch = processBatch; }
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
    if (this.buffer.length >= this.options.batchSize || this.bytes >= this.options.batchBytes) this.flush();
    // Flush partial batches even while the next file is slow (or a FIFO).
    if (!this.timer && this.buffer.length) this.timer = setTimeout(() => { this.timer = null; this.flush(); }, 25);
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
    const work = this.processBatch(batch).finally(() => { this.running.delete(work); this.flush(); });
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

/* ---------------- reporting ---------------- */

const STATUSES = ['new', 'updated', 'skipped', 'failed'];

/** One glyph per outcome, so a long run stays scannable. */
const MARK = { new: '+', updated: '~', skipped: '=', failed: '✗' };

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
  const args = parseArgs(argv);
  if (args.help) { console.log(USAGE); return 0; }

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
  let sources, capabilities;
  try {
    const res = await fetch(`${base}/api/upload`, { headers: { authorization: `Bearer ${token}` }, signal: deadline(args.timeoutMs ?? DEFAULT_TIMEOUT_MS) });
    const fout = probeError(res.status);
    if (fout) throw new Error(fout);
    const info = await res.json();
    sources = info.sources ?? [];
    capabilities = info.upload;
  } catch (err) {
    throw new Error(`Cannot reach ${base}: ${describeNetworkError(err)}`);
  }
  if (!sources.length) throw new Error(`${base} has no sources configured.`);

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
    throw new Error(
      `"${source}" is not a source on ${base}. Known: ${sources.map((s) => s.id).join(', ')}.`,
    );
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
  const counts = { new: 0, updated: 0, skipped: 0, failed: 0 };
  // Items without an explicit "format" get one guessed by the app. Counting
  // them keeps that guess visible: reading text as html silently drops content,
  // so you want to know it happened.
  const guessed = {};
  const failures = [];
  const seen = newSeen();
  const display = progress(args.quiet);
  const fileErrors = new Map();
  const sizes = await countItems(files, countable, (done, total) => display.counting(done, total), fileErrors);
  let totalItems = sizes.size === files.length ? [...sizes.values()].reduce((sum, n) => sum + n, 0) : null;
  let read = 0;
  let rejectedCount = 0;
  let defaulted = 0;
  let ownFormat = 0;
  let sharedUrls = 0;
  /** Read but never answered because of Ctrl+C; these are not failures. */
  let notSent = 0;
  let recovered = 0;
  /** Items that stayed failed because the request timed out; they steer the hint below. */
  let timedOut = 0;
  /** Batches in a row that got no response at all; see `reachability`. */
  let unanswered = 0;
  let unreachable = false;

  const tick = () => display.update(args.dryRun ? read + rejectedCount : STATUSES.reduce((sum, key) => sum + counts[key], 0), totalItems, counts);
  tick();
  const metrics = { requests: 0, bytes: 0, retries: 0, queueMs: 0, extractMs: 0, embedMs: 0, storeMs: 0, embeddedChunks: 0, reusedChunks: 0 };
  const record = ({ where, item }, outcome) => {
    if (outcome.interrupted) { notSent++; return; }
    const status = STATUSES.includes(outcome.status) ? outcome.status : 'failed';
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
  const uploader = new BatchUploader({ ...args,
    batchSize: Math.min(args.batchSize, capabilities?.maxItems ?? 1000),
    batchBytes: Math.min(args.batchBytes, capabilities?.maxBytes ?? args.batchBytes),
  }, async (batch) => {
    const unfinished = new Set(batch);
    const complete = (entry, outcome) => { record(entry, outcome); unfinished.delete(entry); };
    try {
      const skipped = args.check && !args.force && capabilities?.fingerprintVersion === 1 && sources.find((s) => s.id === source)?.pages > 0
        ? await checkBatch(base, source, token, batch, timeoutMs, metrics) : new Set();
      const needed = batch.filter((e) => !skipped.has(e.item.id));
      batch.filter((e) => skipped.has(e.item.id)).forEach((e) => complete(e, { status: 'skipped', reason: 'unchanged: fingerprint matched' }));
      if (needed.length) {
        const outcomes = await sendBatch(base, source, token, needed, args.force, timeoutMs, metrics);
        // Items may have committed before cancellation. A fingerprint proves
        // the content is present, but cannot prove --force reprocessed it.
        const timedOut = needed.filter((_e, i) => outcomes[i].timedOut);
        if (timedOut.length && !args.force && !interrupted && capabilities?.fingerprintVersion === 1) {
          const stored = await checkBatch(base, source, token, timedOut, timeoutMs, metrics);
          needed.forEach((e, i) => {
            if (outcomes[i].timedOut && stored.has(e.item.id)) {
              outcomes[i] = { id: e.item.id, status: 'skipped', recovered: true,
                reason: 'stored by the app before the client timed out; verified by fingerprint' };
            }
          });
        }
        needed.forEach((e, i) => complete(e, outcomes[i]));
        const verdict = reachability(unanswered, outcomes);
        unanswered = verdict.streak;
        if (verdict.stop && !unreachable) { unreachable = true; uploader.stop(); }
      }
    } catch (error) { unfinished.forEach((e) => complete(e, { status: 'failed', reason: error.message })); }
  });
  for (const file of files) {
    if (interrupted || unreachable) break;
    let actual = 0;
    for await (const entry of readOneFile(file, abs, seen, fileErrors.get(file))) {
      if (interrupted || unreachable) break;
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
        if (!args.dryRun) await uploader.add(entry);
      }
      tick();
    }
    if (interrupted || unreachable) break;
    if (totalItems !== null) totalItems += actual - sizes.get(file);
    sizes.set(file, actual);
    if (totalItems === null && sizes.size === files.length) totalItems = [...sizes.values()].reduce((sum, n) => sum + n, 0);
    tick();
  }
  await uploader.finish();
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
  const handled = STATUSES.reduce((sum, key) => sum + counts[key], 0);
  console.log(
    `\n  ${interrupted ? 'Interrupted' : unreachable ? 'Stopped' : 'Done'} in ${seconds}s: ${counts.new} new, ${counts.updated} updated, ` +
      `${counts.skipped} skipped, ${counts.failed} failed` +
      (rejectedCount ? ` (${rejectedCount} rejected before sending)` : '') +
      '.',
  );
  if (interrupted) {
    const remaining = totalItems === null ? `${notSent}+` : String(Math.max(notSent, totalItems - handled));
    console.log(`  ${handled} item(s) handled, ${remaining} not sent. Rerun the same command to resume; what is stored is skipped.`);
  }
  if (unreachable && !interrupted) {
    const remaining = totalItems === null ? 'the rest' : String(Math.max(0, totalItems - handled));
    console.log(`  App unreachable at ${base}: ${UNREACHABLE_AFTER} batches in a row got no response, so reading stopped. ` +
      `${handled} item(s) handled, ${remaining} not sent. Start the app or check the address, then rerun; what is stored is skipped.`);
  }
  if (recovered) {
    console.log(`  ${recovered} item(s) had timed out on the client but were stored by the app; counted as skipped.`);
  }
  // Measured: fifty Confluence-sized pages per request against a CPU embedder
  // need minutes, and the deadline is per request. Say which knobs exist
  // instead of leaving "timed out" as the whole diagnosis.
  if (timedOut) {
    console.log(`  ${timedOut} item(s) timed out; completion could not be verified. The deadline is per request: lower --batch-size (now ${args.batchSize}) or raise --timeout (now ${Math.round(timeoutMs / 1000)}s), then rerun${args.force ? ' with --force' : ''}.`);
  }
  if (sharedUrls) {
    console.log(`  ${sharedUrls} item(s) share a URL with another id; each id is its own page. Check the export if that is not intended.`);
  }
  console.log(`  ${(STATUSES.reduce((sum, key) => sum + counts[key], 0) / elapsed).toFixed(1)} items/s · ${metrics.requests} requests · ${(metrics.bytes / 1048576).toFixed(2)} MiB sent · ${metrics.retries} retries`);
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

  if (interrupted) return 130;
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
        process.exit(130);
      }
      console.error(`\n  ${err.message}\n`);
      process.exit(1);
    });
}
