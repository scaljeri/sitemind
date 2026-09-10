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

import { readdir, readFile, stat } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline/promises';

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
  --timeout <s>    Seconds one item may take before it is given up on
                   (default 120). A failed item is retried by the next run.
  --format <f>     Default "format" for items that do not carry one themselves:
                   text, markdown or html. An item's own "format" always wins,
                   so a mixed batch still works. Without this and without a
                   format in the item, the app guesses and says what it guessed.
  --verbose        Print one line per item instead of only the changes.
  --quiet          Only the final summary.
  --yes            Do not ask for confirmation.

Resuming is not a flag: run the same command again. Anything already stored is
recognised by its content and skipped; anything that changed is reprocessed. So
an interrupted upload picks up where it left off.

Anything missing is asked for — except without a TTY (a cron job), where waiting
for input that never comes is not a question but a hang.

From .env or the environment: SITEMIND_URL, SITEMIND_ACCESS_TOKEN.
`.trim();

function parseArgs(argv) {
  const args = { paths: [], dryRun: false, force: false, yes: false, verbose: false, quiet: false };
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
    else if (arg === '--help' || arg === '-h') { console.log(USAGE); process.exit(0); }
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
function require_(value, field, how) {
  if (value) return value;
  throw new Error(`${field} is missing and there is no terminal to ask. Pass ${how}.`);
}

let rl = null;
function reader() {
  rl ??= createInterface({ input: process.stdin, output: process.stdout });
  return rl;
}

async function ask(text, fallback) {
  const suffix = fallback ? ` [${fallback}]` : '';
  const answer = (await reader().question(`${text}${suffix}: `)).trim();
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
  const promise = r.question(`${text}: `);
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

async function jsonFiles(dir, out) {
  const entries = await readdir(dir, { withFileTypes: true });
  // Sorted by name so two runs process items in the same order.
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name.startsWith('.')) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) await jsonFiles(path, out);
    else if (entry.name.toLowerCase().endsWith('.json')) out.push(path);
  }
}

/**
 * Finds the files, and does not open one of them. A folder is walked
 * recursively; a single file is the whole list.
 *
 * This is deliberately all that happens before the first request. Reading and
 * parsing every file up front made a folder of 200.000 items sit silently for
 * minutes after you pointed at it, and held every body in memory at once.
 * `readdir` is cheap, so the denominator is still exact from line one — it is
 * a count of files instead of items, and it never shifts along the way.
 *
 * The price: a typo in item 3000 now surfaces at item 3000 instead of before
 * anything was sent. That is what `--dry-run` is for — it reads and validates
 * everything and sends nothing, so the whole-batch check is one flag away.
 */
async function collectFiles(path) {
  const abs = resolve(process.cwd(), path);
  let info;
  try {
    info = await stat(abs);
  } catch (err) {
    throw new Error(`Cannot read ${abs}: ${err.message}`);
  }

  const files = [];
  if (info.isDirectory()) await jsonFiles(abs, files);
  else files.push(abs);
  return { abs, files };
}

/**
 * Two maps, because there are two identities and losing either one is silent.
 * `id` is what the app matches on, so two items sharing one collapse into a
 * single page — the first simply disappears, and the run still reports success.
 * `url` is unique per page in the database, so two items sharing one do the same
 * thing by a different route.
 *
 * They live for the whole run and not per file: the two halves of a duplicate
 * are usually in two different files. Only the keys are kept, never a body, so
 * this stays a few tens of megabytes at 200.000 items.
 */
function newSeen() {
  return { id: new Map(), url: new Map() };
}

/**
 * Reads one file. It may hold one object or an array of objects. Returns the
 * items that survived and the ones that did not, so the caller can send the
 * first group and print the second.
 */
async function readOneFile(file, abs, seen) {
  const name = file.startsWith(abs) ? file.slice(abs.length + 1) || file.split(sep).pop() : file;
  const items = [];
  const rejected = [];

  let raw;
  try {
    raw = await readFile(file, 'utf8');
  } catch (err) {
    return { items, rejected: [{ where: name, reason: `unreadable: ${err.message}` }] };
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    return { items, rejected: [{ where: name, reason: `not valid JSON (${err.message})` }] };
  }

  const list = Array.isArray(data) ? data : [data];
  list.forEach((item, i) => {
    // Include the index for arrays: without it you cannot tell which of a
    // thousand items was broken.
    const where = Array.isArray(data) ? `${name}#${i}` : name;
    const reason = validate(item);
    if (reason) {
      rejected.push({ where, reason });
      return;
    }
    const sameId = seen.id.get(item.id);
    if (sameId !== undefined) {
      rejected.push({ where, reason: `duplicate id "${item.id}", already seen in ${sameId}` });
      return;
    }
    const sameUrl = seen.url.get(item.url);
    if (sameUrl !== undefined) {
      rejected.push({ where, reason: `duplicate url, already seen in ${sameUrl}: ${item.url}` });
      return;
    }
    seen.id.set(item.id, where);
    seen.url.set(item.url, where);
    items.push({ where, item });
  });

  return { items, rejected };
}

/**
 * Local shape check. Deliberately brief: the server checks the same things and
 * is the authority. This only catches what you want to know now rather than
 * after three thousand requests.
 */
function validate(item) {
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

/* ---------------- sending ---------------- */

const BACKOFF = [1000, 3000];

/**
 * How long one item may take. Generous, because the app embeds synchronously
 * and a long page is several batches — but not unbounded: without a deadline a
 * cron job against a stalled model server waits for ever, which is worse than
 * failing.
 */
const DEFAULT_TIMEOUT_MS = 120_000;

/**
 * Retries on 5xx and network errors, never on 4xx: repeating a 400 gives the
 * same 400, and you only wait longer for the same answer.
 */
async function send(base, source, token, item, force, timeoutMs) {
  const url = `${base}/api/upload/${encodeURIComponent(source)}${force ? '?force=1' : ''}`;
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify(item),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      // A timeout is not retried. Three attempts at two minutes each is six
      // minutes spent on one item that is probably not coming back, and there
      // is no need: a failed item was never stored, so the next run picks it up
      // for free while everything around it is skipped as unchanged.
      if (err.name === 'TimeoutError' || err.name === 'AbortError') {
        return { status: 'failed', reason: `timed out after ${Math.round(timeoutMs / 1000)}s` };
      }
      if (attempt >= BACKOFF.length) return { status: 'failed', reason: `network error: ${err.message}` };
      await new Promise((r) => setTimeout(r, BACKOFF[attempt]));
      continue;
    }
    const body = await res.json().catch(() => null);
    if (res.status >= 500 && attempt < BACKOFF.length) {
      await new Promise((r) => setTimeout(r, BACKOFF[attempt]));
      continue;
    }
    if (res.status === 413) {
      return {
        status: 'failed',
        reason: `item is larger than the app accepts (HTTP 413). Split it, or raise bodyLimit in the app.`,
      };
    }
    if (!res.ok) {
      return { status: 'failed', reason: `HTTP ${res.status}: ${body?.error ?? '(no message)'}` };
    }
    return body?.results?.[0] ?? { status: 'failed', reason: 'the app returned no outcome' };
  }
}

/* ---------------- reporting ---------------- */

const STATUSES = ['new', 'updated', 'skipped', 'failed'];

/** One glyph per outcome, so a long run stays scannable. */
const MARK = { new: '+', updated: '~', skipped: '=', failed: '✗' };

/**
 * Two channels, like the app itself: on a TTY one line that overwrites itself,
 * without a TTY a line every 50 items. A single stream pretending to be both
 * gives you either an unreadable terminal or an unusable log.
 */
function progress(total, quiet) {
  let last = 0;
  return (n, counts) => {
    if (quiet) return;
    // Counted in files, not items: the file count is known before the first
    // request and the item count is not. A denominator that shifts along the
    // way is worse than one that counts something slightly coarser.
    const line =
      `  ${n}/${total} file(s) · ${counts.new} new · ${counts.updated} updated · ` +
      `${counts.skipped} skipped · ${counts.failed} failed`;
    if (interactive) process.stdout.write(`\r${line.padEnd(84)}`);
    else if (n - last >= 50 || n === total) {
      last = n;
      console.log(line);
    }
  };
}

/**
 * What happened to one item. On a TTY the progress line owns the cursor, so
 * clear it before writing a normal line — otherwise the two overwrite each other
 * and you get half a counter glued to half a URL.
 */
function report(status, where, item, detail) {
  const line = `   ${MARK[status] ?? '?'} ${status.padEnd(7)} ${item.id ? `${item.id}  ` : ''}${item.url}` +
    (detail ? `\n       ${detail}` : '') +
    (where && status === 'failed' ? `\n       in ${where}` : '');
  if (interactive) process.stdout.write(`\r${' '.repeat(84)}\r`);
  console.log(line);
}

/** Same trick for a line that is not about one item, such as a rejection. */
function note(line) {
  if (interactive) process.stdout.write(`\r${' '.repeat(84)}\r`);
  console.log(line);
}

/* ---------------- main ---------------- */

async function main() {
  const args = parseArgs(process.argv.slice(2));

  let base = args.url ?? process.env.SITEMIND_URL ?? '';
  if (!base) {
    base = interactive
      ? await ask('Address of the app', 'http://localhost:4173')
      : require_('', 'The address of the app', '--url or SITEMIND_URL');
  }
  base = base.replace(/\/+$/, '');
  try {
    new URL(base);
  } catch {
    throw new Error(`Not a valid address: ${JSON.stringify(base)}`);
  }

  let token = args.token ?? process.env.SITEMIND_ACCESS_TOKEN ?? '';
  if (!token) {
    token = interactive
      ? await askSecret('Access token')
      : require_('', 'The access token', '--token or SITEMIND_ACCESS_TOKEN');
  }

  // Validates the token and returns the sources in one call. That way a wrong
  // token surfaces before you have filled everything in, instead of at item 1.
  let sources;
  try {
    const res = await fetch(`${base}/api/upload`, { headers: { authorization: `Bearer ${token}` } });
    if (res.status === 401) throw new Error('the token is not accepted');
    if (res.status === 404) {
      throw new Error(
        'the app does not know /api/upload. Is an older version running, or is ' +
          'SITEMIND_ACCESS_TOKEN unset on the app? Without that token the routes do not exist.',
      );
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    sources = (await res.json()).sources ?? [];
  } catch (err) {
    throw new Error(`Cannot reach ${base}: ${err.message}`);
  }
  if (!sources.length) throw new Error(`${base} has no sources configured.`);

  let source = args.source;
  if (!source) {
    if (!interactive) require_('', 'The source', '--source');
    console.log('\n  Sources:');
    sources.forEach((s, i) => {
      console.log(`   ${String(i + 1).padStart(2)}. ${s.id}  —  ${s.title} (${s.pages} pages)`);
    });
    console.log('');
    for (;;) {
      const choice = await ask('Which source', sources.length === 1 ? sources[0].id : '');
      const byNumber = sources[Number(choice) - 1];
      const byId = sources.find((s) => s.id === choice);
      if (byNumber || byId) {
        source = (byNumber ?? byId).id;
        break;
      }
      console.log(`  "${choice}" is none of the sources above.`);
    }
  } else if (!sources.some((s) => s.id === source)) {
    throw new Error(
      `"${source}" is not a source on ${base}. Known: ${sources.map((s) => s.id).join(', ')}.`,
    );
  }

  let path = args.paths[0];
  if (!path) {
    if (!interactive) require_('', 'The path to the items', 'a file or folder as an argument');
    path = await ask('File or folder with JSON items');
    if (!path) throw new Error('No path given.');
  }

  // Only the file list, and no file is opened yet. Pointing at a folder of
  // 200.000 items has to come back immediately.
  const { abs, files } = await collectFiles(path);

  if (!files.length) {
    console.log(`\n  No .json files in ${abs}.\n`);
    return 1;
  }
  if (!args.quiet) console.log(`\n  ${files.length} file(s) found`);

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
  const tick = progress(files.length, args.quiet);
  let read = 0;
  let rejectedCount = 0;
  let defaulted = 0;
  let ownFormat = 0;

  for (const [f, file] of files.entries()) {
    const { items, rejected } = await readOneFile(file, abs, seen);
    read += items.length;
    rejectedCount += rejected.length;
    for (const r of rejected) note(`   ✗ ${r.where}: ${r.reason}`);

    for (const { where, item } of items) {
      // --format is a default, not an override. An upload is usually all one
      // shape, so setting it once beats repeating it in every file — but an
      // item that states its own format knows better than the command line
      // does, and a mixed batch has to keep working.
      if (item.format === undefined) {
        if (args.format) {
          item.format = args.format;
          defaulted += 1;
        }
      } else if (args.format) ownFormat += 1;

      if (args.dryRun) continue;

      const outcome = await send(base, source, token, item, args.force, timeoutMs);
      const status = STATUSES.includes(outcome.status) ? outcome.status : 'failed';
      counts[status] += 1;
      if (status === 'failed') {
        failures.push({ where, url: item.url, reason: outcome.reason ?? '(no reason given)' });
      }
      if (outcome.detectedFormat) {
        guessed[outcome.detectedFormat] = (guessed[outcome.detectedFormat] ?? 0) + 1;
      }

      // What gets a line of its own. Everything with --verbose; otherwise only
      // what changed on this run. Listing every skip would bury the two updates
      // you actually want to see under four thousand lines of "unchanged".
      if (!args.quiet && (args.verbose || status === 'updated' || status === 'failed')) {
        report(status, where, item, outcome.reason);
      }
    }
    tick(f + 1, counts);
  }
  if (interactive && !args.quiet) process.stdout.write('\n');

  if (!args.quiet && defaulted) {
    console.log(
      `  --format ${args.format} applied to ${defaulted} item(s)` +
        (ownFormat ? `; ${ownFormat} carried their own format` : ''),
    );
  }

  if (!read) {
    console.log(`\n  Nothing to send: ${files.length} file(s) held no usable item.\n`);
    return 1;
  }

  if (args.dryRun) {
    console.log(
      `\n  --dry-run: ${read} item(s) read and validated` +
        (rejectedCount ? `, ${rejectedCount} rejected` : '') +
        '; nothing was sent.\n',
    );
    return rejectedCount ? 1 : 0;
  }

  const seconds = Math.round((Date.now() - started) / 1000);
  console.log(
    `\n  Done in ${seconds}s: ${counts.new} new, ${counts.updated} updated, ` +
      `${counts.skipped} skipped, ${counts.failed} failed` +
      (rejectedCount ? `, ${rejectedCount} rejected before sending` : '') +
      '.',
  );
  // Nothing new and nothing failed means this source was already complete. That
  // is not the same as "nothing happened", and the difference has to be visible
  // — otherwise a successful resume looks like an upload that does not work.
  if (counts.new === 0 && counts.updated === 0 && counts.failed === 0 && counts.skipped > 0) {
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
  for (const f of failures) console.log(`   ✗ ${f.where} (${f.url}): ${f.reason}`);
  console.log('');

  return counts.failed || rejectedCount ? 1 : 0;
}

main()
  .then((code) => {
    rl?.close();
    process.exit(code);
  })
  .catch((err) => {
    rl?.close();
    console.error(`\n  ${err.message}\n`);
    process.exit(1);
  });
