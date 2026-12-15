#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { load } from 'cheerio';
import {
  loadDotEnv, describeNetworkError, ensureSource, interruptLine, interruption, normalizeBase, onSignals, uploadPipeline,
} from './upload.js';
import { askSettings, readRuns, saveRun, savedRun, sourceIdProblem, withPrompt } from './run-settings.js';

const RUNS_FILE = '.crawl.json';

const USAGE = `Usage: node scripts/crawl.js                          (asks the settings)
       node scripts/crawl.js --source <id>             (reuses saved settings)
       node scripts/crawl.js --source <id> <site-url> [options]

Recursively upload HTML pages on the same origin and under the starting URL's
path. Run npm ci first. No JavaScript rendering or interactive login.

  --source <id>     Permanent SiteMind source ID; new sources are registered automatically.
  --title <title>   Label for a new source (default: source ID).
  --url <url>       SiteMind address, saved as the default (default: url in
                    .crawl.json, SITEMIND_URL or http://127.0.0.1:4173).
  --max-pages <n>   Maximum URLs to visit (default 500, maximum 10000).
  --timeout <s>     Fetch deadline per source page, including its body (default 30).
  --batch-size <n>  Pages per upload request (default 20, maximum 1000).
  --help           Show this help.

Reads SITEMIND_ACCESS_TOKEN and SITEMIND_URL from .env in the current directory
or the environment. The token is sent only to SiteMind, never to the source site.
Optional CRAWL_TOKEN supplies a separate Bearer token for the source
website only. Use the raw token without a "Bearer " prefix. No token refresh.
Upload silence is limited by SITEMIND_TIMEOUT_MS (default 120000); keepalives
allow slow embedding requests to continue. Reruns use stable page IDs and the
API's content hashes. Missing pages are never deleted.
Saves the settings of each source (starting URL, title, limits) plus its
latest finished run to .crawl.json in the current directory, next to one
default SiteMind url for all sources, so a rerun needs only --source; flags
given on a rerun replace the saved values.
Tokens are never saved there. Unchanged pages are skipped by the API; a
changed page is re-indexed in place.

Only crawl sites you have permission to copy. This script does not interpret
robots.txt. Source pages are fetched sequentially and limited to 2 MiB each;
uploads go out in batches, at most two at a time, and a rerun asks the app
which pages changed before sending their bodies. A page that fails is counted
and the crawl goes on; a refused upload token or an app that stops answering
ends it. Ctrl+C prints a summary and saves the run as interrupted.`;

const ASSET = /\.(?:pdf|png|jpe?g|gif|webp|svg|ico|avif|css|m?js|json|xml|zip|gz|tar|woff2?|ttf|eot|mp[34]|webm|wav|ogg)$/i;

function crawlCounts() {
  return { new: 0, updated: 0, skipped: 0, failed: 0, limited: false };
}

export function crawlHeaders(siteToken = '') {
  if (typeof siteToken !== 'string' || (siteToken.trim() && !/^[A-Za-z0-9._~+/-]+=*$/.test(siteToken.trim()))) {
    throw new Error('CRAWL_TOKEN must be the token value without a Bearer prefix, spaces or control characters.');
  }
  const token = siteToken.trim();
  return {
    'user-agent': 'SiteMind-Crawler/0.1',
    accept: 'text/html, application/xhtml+xml',
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  };
}

/**
 * The path prefix a crawl stays under. A start URL that names a file
 * (`/docs/index.html`) scopes to its directory (`/docs/`); `path + '/'` made
 * that `/docs/index.html/` and the crawl stopped at the first page. A last
 * segment without a dot (`/guide`) is taken as a directory, as before.
 */
export function scopePrefix(pathname) {
  if (pathname.endsWith('/')) return pathname;
  const slash = pathname.lastIndexOf('/');
  return pathname.slice(slash + 1).includes('.') ? pathname.slice(0, slash + 1) : `${pathname}/`;
}

/** Ignore fragments without collapsing query strings or distinct page paths. */
export function scopedUrl(href, base, root) {
  let url;
  try {
    url = new URL(href, base);
  } catch (error) {
    if (error instanceof TypeError) return null;
    throw error;
  }
  const prefix = scopePrefix(root.pathname);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      url.origin !== root.origin || (url.pathname !== root.pathname && !url.pathname.startsWith(prefix))) return null;
  url.hash = '';
  return url.href;
}

function crawlRoot(startUrl) {
  const root = new URL(startUrl);
  if (!scopedUrl(root.href, root, root)) {
    throw new Error('The starting URL must be an absolute HTTP(S) URL without credentials.');
  }
  return root;
}

/** A `TextDecoder` for `label`, or null when the label is unknown (it throws then). */
function decoderFor(label) {
  try { return new TextDecoder(label.trim().replace(/^["']|["']$/g, '')); } catch { return null; }
}

/**
 * The text of an HTML body in its declared encoding: a byte order mark, then
 * the Content-Type charset, then a `<meta charset>` or `http-equiv` in the
 * first 1024 bytes, then UTF-8. An unknown label falls through to the next
 * step rather than failing the page.
 */
export function decodeHtml(bytes, contentType = '') {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const bom = view[0] === 0xef && view[1] === 0xbb && view[2] === 0xbf ? 'utf-8'
    : view[0] === 0xfe && view[1] === 0xff ? 'utf-16be'
    : view[0] === 0xff && view[1] === 0xfe ? 'utf-16le' : null;
  const header = /charset\s*=\s*("[^"]*"|'[^']*'|[^\s;]+)/i.exec(contentType)?.[1];
  const head = Buffer.from(view.subarray(0, 1024)).toString('latin1');
  const meta = /<meta[^>]+charset\s*=\s*["']?\s*([\w.:-]+)/i.exec(head)?.[1];
  for (const label of [bom, header, meta]) {
    const decoder = label ? decoderFor(label) : null;
    if (decoder) return decoder.decode(view);
  }
  return new TextDecoder().decode(view);
}

async function fetchPage(start, root, timeoutMs, maxBytes, headers) {
  // The interrupt aborts a page fetch as well, so Ctrl+C does not wait for a slow site.
  const signal = AbortSignal.any([AbortSignal.timeout(timeoutMs), interruption().signal]);
  let url = start;
  for (let redirects = 0; redirects <= 10; redirects++) {
    const response = await fetch(url, {
      redirect: 'manual', signal,
      headers,
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel();
      const location = response.headers.get('location');
      if (!location) throw new Error('Redirect has no Location header.');
      const next = scopedUrl(location, url, root);
      if (!next) return { skipped: 'redirect outside crawl scope' };
      url = next;
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 401 || response.status === 403) {
        throw new Error(`HTTP ${response.status}: check CRAWL_TOKEN and website permissions; replace an expired token.`);
      }
      throw new Error(`HTTP ${response.status}`);
    }
    const contentType = response.headers.get('content-type') ?? '';
    const type = contentType.split(';', 1)[0]?.trim().toLowerCase();
    if (type !== 'text/html' && type !== 'application/xhtml+xml') {
      await response.body?.cancel();
      return { skipped: `not HTML (${type || 'no content type'})` };
    }
    if (!response.body) throw new Error('The source returned no body.');
    const reader = response.body.getReader();
    const chunks = [];
    let bytes = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > maxBytes) {
          await reader.cancel();
          throw new Error(`Page exceeds the ${maxBytes}-byte source limit.`);
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    return { url, body: decodeHtml(Buffer.concat(chunks), contentType) };
  }
  throw new Error('Too many redirects (maximum 10).');
}

/**
 * Crawls and uploads. Pages are fetched one at a time; finished pages go to the
 * shared upload pipeline of upload.js, which batches them, checks fingerprints
 * on a rerun, and recovers answers lost to a timeout or a broken connection.
 * One failed page is one `failed`; a refused upload token or an app that stops
 * answering ends the crawl. `pending` receives what an interrupt left
 * unanswered (`inFlight`) or unsent (`notSent`).
 */
export async function crawl({
  startUrl, source, sourceTitle = source, base, token, siteToken = '', maxPages = 500, timeoutMs = 30_000,
  maxBytes = 2 * 1024 * 1024, uploadTimeoutMs = 120_000, counts = crawlCounts(), batchSize = 20, concurrency = 2,
  pending = { inFlight: 0, notSent: 0 },
}, log = console.log) {
  const root = crawlRoot(startUrl);
  const seed = scopedUrl(root.href, root, root);
  if (!source?.trim()) throw new Error('Pass --source with a permanent source ID.');
  if (!token?.trim()) throw new Error('Set SITEMIND_ACCESS_TOKEN in .env to the app upload token.');
  const headers = crawlHeaders(siteToken);
  const target = await ensureSource({ base, source, title: sourceTitle, url: seed, token, timeoutMs }, log);
  base = target.base;
  const capabilities = target.upload;

  const run = { base, source, token, timeoutMs: uploadTimeoutMs,
    metrics: { requests: 0, bytes: 0, retries: 0, queueMs: 0 } };
  const canVerify = capabilities?.fingerprintVersion === 1;
  const slots = Number.isInteger(capabilities?.embedConcurrency) && capabilities.embedConcurrency > 0
    ? capabilities.embedConcurrency : concurrency;
  const { uploader, state } = uploadPipeline({
    run, canVerify, checking: canVerify && target.pages > 0, sourcePages: target.pages,
    concurrency: Math.max(1, Math.min(concurrency, slots)),
    uploadSize: Math.min(batchSize, capabilities?.maxItems ?? 1000),
    uploadBytes: Math.min(1024 * 1024, capabilities?.maxBytes ?? 1024 * 1024),
    stopOnAuth: true,
    record: ({ item }, outcome) => {
      if (outcome.interrupted || outcome.notSent) { if (outcome.inFlight) pending.inFlight++; else pending.notSent++; return; }
      const status = outcome.status === 'recovered' ? 'updated'
        : ['new', 'updated', 'skipped'].includes(outcome.status) ? outcome.status : 'failed';
      counts[status]++;
      log(status === 'failed' ? `failed ${item.url}: ${outcome.reason || 'unexpected API outcome'}` : `${status} ${item.url}`);
    },
  });

  const queue = [seed];
  const discovered = new Set(queue);
  const uploaded = new Set();
  let overflow = false;
  const stopped = () => interruption().interrupted || state.unreachable || state.authFailed;
  for (let index = 0; index < queue.length && index < maxPages && !stopped(); index++) {
    const requested = queue[index];
    let page;
    try {
      page = await fetchPage(requested, root, timeoutMs, maxBytes, headers);
    } catch (error) {
      if (interruption().interrupted) break;
      counts.failed++;
      log(`failed ${requested}: ${describeNetworkError(error)}`);
      continue;
    }
    if (page.skipped || uploaded.has(page.url)) {
      counts.skipped++;
      log(`skipped ${requested}: ${page.skipped || 'redirect to an already uploaded page'}`);
      continue;
    }
    uploaded.add(page.url);
    // Links first: the body goes to the uploader, which may hold it in a batch.
    const $ = load(page.body);
    let documentBase = page.url;
    const declaredBase = $('base[href]').first().attr('href');
    if (declaredBase) {
      try {
        documentBase = new URL(declaredBase, page.url).href;
      } catch (error) {
        if (!(error instanceof TypeError)) throw error;
        log(`Ignored invalid <base href> on ${page.url}.`);
      }
    }
    $('a[href], area[href]').each((_index, element) => {
      if ($(element).attr('download') !== undefined) return;
      const next = scopedUrl($(element).attr('href'), documentBase, root);
      if (!next || ASSET.test(new URL(next).pathname) || discovered.has(next) || uploaded.has(next)) return;
      if (queue.length >= maxPages + 1) { overflow = true; return; }
      discovered.add(next);
      queue.push(next);
    });
    const item = { id: createHash('sha256').update(page.url).digest('hex'),
      url: page.url, body: page.body, format: 'html' };
    await uploader.add({ item, where: page.url });
  }
  await uploader.finish();
  if (state.authFailed) {
    throw new Error(`The app refused the upload (${state.authFailed}). Check SITEMIND_ACCESS_TOKEN, then rerun to resume.`);
  }
  if (state.unreachable) {
    log(`App unreachable at ${base}: several upload batches in a row got no response, so the crawl stopped. ` +
      'Start the app or check the address, then rerun; what is stored is skipped.');
  }
  counts.limited = !stopped() && (overflow || queue.length > maxPages);
  if (counts.limited) log(`Stopped at --max-pages ${maxPages}; some links were not visited. Raise the limit to cover more pages.`);
  return counts;
}

const apiDefault = () => process.env.SITEMIND_URL ?? 'http://127.0.0.1:4173';

function problem(check) {
  try { check(); } catch (error) { return error.message; }
  return undefined;
}

function checkMaxPages(maxPages) {
  if (!Number.isSafeInteger(maxPages) || maxPages < 1 || maxPages > 10_000) {
    throw new Error('--max-pages must be an integer from 1 to 10000.');
  }
}

/** Flags beat the saved record of the source, which beats the defaults. */
export function crawlSettings(values, positionals, saved = {}) {
  if (positionals.length > 1) throw new Error(`Give one starting URL.\n\n${USAGE}`);
  const source = values.source?.trim();
  if (!source) throw new Error(`Pass --source with a permanent source ID, or run without arguments to be asked.\n\n${USAGE}`);
  // `url` is the starting URL in a .crawl.json written before settings were saved.
  const startUrl = positionals[0] ?? saved.startUrl ?? (typeof saved.url === 'string' ? saved.url : undefined);
  if (!startUrl) {
    throw new Error(`No saved starting URL for source "${source}" in ${RUNS_FILE}. ` +
      'Pass it after --source, or run without arguments to be asked.');
  }
  const root = crawlRoot(startUrl);
  const maxPages = Number(values['max-pages'] ?? saved.maxPages ?? 500);
  const timeout = Number(values.timeout ?? saved.timeout ?? 30);
  checkMaxPages(maxPages);
  if (!Number.isSafeInteger(timeout * 1000) || timeout * 1000 < 1 || timeout > 3600) {
    throw new Error('--timeout must be a positive number of seconds, at most 3600.');
  }
  return { source, title: values.title ?? saved.title ?? source, startUrl: scopedUrl(root.href, root, root), maxPages, timeout };
}

async function askCrawl(runs, ask) {
  const known = Object.keys(runs.sources);
  console.log(`Answers are saved per source in ${RUNS_FILE}; next time run: node scripts/crawl.js --source <id>`);
  if (known.length) console.log(`Saved sources: ${known.join(', ')}`);
  const saved = (answers) => savedRun(runs.sources, answers.source);
  const answers = await askSettings([
    { key: 'api', text: 'SiteMind URL', fallback: runs.url ?? apiDefault(),
      check: (url) => { try { normalizeBase(url); } catch (error) { return error.message; } } },
    { key: 'source', text: 'Source ID', fallback: known.length === 1 ? known[0] : '',
      check: sourceIdProblem },
    { key: 'title', text: 'Title', fallback: (a) => saved(a).title ?? a.source },
    { key: 'startUrl', text: 'Starting URL', fallback: (a) => saved(a).startUrl ?? saved(a).url,
      check: (url) => problem(() => crawlRoot(url)) },
    { key: 'maxPages', text: 'Maximum pages', fallback: (a) => saved(a).maxPages ?? 500,
      check: (n) => problem(() => checkMaxPages(Number(n))) },
  ], ask);
  return { values: { source: answers.source, title: answers.title, 'max-pages': answers.maxPages,
    url: answers.api }, positionals: [answers.startUrl] };
}

async function main() {
  loadDotEnv();
  const argv = process.argv.slice(2);
  let { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { source: { type: 'string' }, title: { type: 'string' }, url: { type: 'string' },
      'max-pages': { type: 'string' }, timeout: { type: 'string' }, 'batch-size': { type: 'string' },
      help: { type: 'boolean', short: 'h' } },
  });
  if (values.help) { console.log(USAGE); return; }
  const runs = readRuns(RUNS_FILE);
  if (!argv.length) ({ values, positionals } = await withPrompt(USAGE, (ask) => askCrawl(runs, ask)));
  const settings = crawlSettings(values, positionals, savedRun(runs.sources, values.source?.trim() ?? ''));
  const batchSize = Number(values['batch-size'] ?? 20);
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 1000) {
    throw new Error('--batch-size must be an integer from 1 to 1000.');
  }
  const url = values.url === undefined ? undefined : normalizeBase(values.url);
  const base = url ?? normalizeBase(runs.url ?? apiDefault());
  const uploadTimeoutMs = Number(process.env.SITEMIND_TIMEOUT_MS ?? 120_000);
  if (!Number.isSafeInteger(uploadTimeoutMs) || uploadTimeoutMs < 1) {
    throw new Error('SITEMIND_TIMEOUT_MS must be a positive integer in milliseconds.');
  }
  // After the prompts: a signal ends a prompt the ordinary way.
  onSignals();
  const counts = crawlCounts();
  const pending = { inFlight: 0, notSent: 0 };
  const startedAt = new Date();
  const started = performance.now();
  let failed = false;
  let failure;
  try {
    await crawl({ startUrl: settings.startUrl, source: settings.source, sourceTitle: settings.title,
      base,
      token: process.env.SITEMIND_ACCESS_TOKEN, siteToken: process.env.CRAWL_TOKEN,
      maxPages: settings.maxPages, timeoutMs: settings.timeout * 1000, uploadTimeoutMs, counts, batchSize, pending });
  } catch (error) {
    failed = true;
    failure = error;
  }
  try {
    const { source: _source, ...kept } = settings;
    await saveRun(RUNS_FILE, settings.source, {
      ...kept,
      lastRun: {
        startedAt: startedAt.toISOString(),
        finishedAt: new Date().toISOString(),
        durationMs: Math.round(performance.now() - started),
        status: interruption().interrupted ? 'interrupted'
          : failed || counts.failed ? 'failed' : counts.limited ? 'limited' : 'completed',
        ...counts,
      },
    }, url);
  } catch (error) {
    if (failed) console.error(describeNetworkError(failure));
    throw error;
  }
  const { interrupted, code } = interruption();
  if (failed && !interrupted) throw failure;
  console.log(`${interrupted ? 'Interrupted: ' : ''}${counts.new} new, ${counts.updated} updated, ` +
    `${counts.skipped} skipped, ${counts.failed} failed.`);
  if (interrupted) {
    const handled = counts.new + counts.updated + counts.skipped + counts.failed;
    console.log(interruptLine({ handled, ...pending, total: null }).replace(/ not sent\./, ' not sent; unvisited pages were not fetched.'));
    process.exitCode = code;
  } else if (counts.failed || counts.limited) process.exitCode = 1;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(describeNetworkError(error));
    process.exitCode = 1;
  });
}
