#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { readFileSync } from 'node:fs';
import tls from 'node:tls';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import {
  loadDotEnv, describeNetworkError, ensureSource, interruptLine, interruption, normalizeBase, onSignals, uploadPipeline,
} from './upload.js';
import { readRuns, saveRun, savedRun, sourceIdProblem } from './run-settings.js';

const RUNS_FILE = '.jira.json';

const USAGE = `Usage: node scripts/jira.js --project <KEY> [options]

Uploads every issue of one Jira Data Center/Server project to SiteMind: the
description and every comment, as Jira renders them, one item per issue.

  --project <KEY>   Jira project key (default: JIRA_PROJECT).
  --source <id>     Permanent SiteMind source ID (default: jira-<key>); a new
                    source is registered automatically.
  --title <title>   Label for a new source (default: "Jira <KEY>").
  --url <url>       SiteMind address, saved as the default (default: url in
                    .jira.json, SITEMIND_URL or http://127.0.0.1:4173).
  --full            Fetch every issue, not only those updated since the last
                    completed run of this source.
  --ca <file>       Also trust the CA certificate(s) in this PEM file, for a
                    Jira behind an internal CA (default: JIRA_CA_FILE).
  --timeout <s>     Deadline per Jira request (default 60).
  --batch-size <n>  Issues per upload request (default 20, maximum 1000).
  --help            Show this help.

Reads from .env in the current directory or from the environment:
  JIRA_URL                Base URL of Jira, e.g. https://jira.example.com
  JIRA_TOKEN              Personal access token (raw, without "Bearer ").
  JIRA_PROJECT            Default for --project.
  JIRA_CA_FILE            Default for --ca.
  SITEMIND_ACCESS_TOKEN   The app's upload token.
  SITEMIND_URL            The app's address.
The Jira token is sent only to JIRA_URL, the upload token only to SiteMind.

A rerun uses the last completed run for the same Jira and SiteMind endpoints
(with an hour of overlap). An empty source always gets a full import. An issue deleted
or moved out of the project in Jira is never deleted from SiteMind; use
DELETE /api/upload/<source>/<issue id> for that. Settings and the latest run
per source are saved in .jira.json; tokens are never saved there.`;

/** What an issue is built from; change history, watchers and votes answer no question. */
export const FIELDS = ['summary', 'description', 'issuetype', 'status', 'resolution', 'priority', 'labels',
  'components', 'fixVersions', 'updated', 'comment'];
const PAGE_SIZE = 100;
const RETRY_STATUS = new Set([429, 502, 503, 504]);
const MAX_ATTEMPTS = 5;

function jiraCounts() {
  return { new: 0, updated: 0, skipped: 0, failed: 0, fetched: 0 };
}

/** The Jira base URL: absolute http(s), no credentials, no trailing slash. */
export function jiraBase(raw) {
  if (!raw?.trim()) throw new Error('Set JIRA_URL in .env to the base URL of Jira, e.g. https://jira.example.com.');
  let url;
  try { url = new URL(raw.trim()); } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    throw new Error(`JIRA_URL is not a URL: ${JSON.stringify(raw.trim())} (check .env for stray characters after the address)`);
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('JIRA_URL must be an http(s) URL without credentials, query or fragment.');
  }
  return url.href.replace(/\/+$/, '');
}

export function jiraHeaders(token) {
  const value = typeof token === 'string' ? token.trim() : '';
  if (!value) throw new Error('Set JIRA_TOKEN in .env to a Jira personal access token.');
  // Never echo the value: it is a secret, and a pasted "Bearer x" is still one.
  if (!/^[A-Za-z0-9._~+/-]+=*$/.test(value)) {
    throw new Error('JIRA_TOKEN must be the token value without a Bearer prefix, spaces or control characters.');
  }
  return { authorization: `Bearer ${value}`, accept: 'application/json', 'user-agent': 'SiteMind-Jira/0.1' };
}

/** Jira project keys: a letter, then letters, digits or underscores. Upper case. */
export function projectKey(raw) {
  const key = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
  if (!key) throw new Error(`Pass --project with a Jira project key, or set JIRA_PROJECT.\n\n${USAGE}`);
  if (!/^[A-Z][A-Z0-9_]{0,254}$/.test(key)) {
    throw new Error(`"${raw.trim()}" is not a Jira project key (a letter, then letters, digits or underscores).`);
  }
  return key;
}

/**
 * Keyset paging: `key > last ORDER BY key` instead of `startAt`. An issue
 * updated during the run moves in an `updated` order and shifts every later
 * offset, which silently skips one; and the server caps `maxResults` without
 * saying so, which an offset pager has to notice. Key order has neither.
 * `since` is relative (`-90m`), so the server's timezone does not matter.
 * @param {string} project
 * @param {{ after?: string | null, sinceMinutes?: number | null }} [options]
 */
export function buildJql(project, { after = null, sinceMinutes = null } = {}) {
  const parts = [`project = "${project}"`];
  if (sinceMinutes !== null) parts.push(`updated >= -${sinceMinutes}m`);
  if (after) parts.push(`key > "${after}"`);
  return `${parts.join(' AND ')} ORDER BY key ASC`;
}

/**
 * Minutes since `syncedAt` — the start of the last completed run — plus an
 * hour of overlap, or null for a full run.
 */
export function sinceMinutes(syncedAt, now = Date.now(), full = false) {
  if (full || typeof syncedAt !== 'string') return null;
  const started = Date.parse(syncedAt);
  if (!Number.isFinite(started) || started > now) return null;
  return Math.ceil((now - started) / 60_000) + 60;
}

const escapeHtml = (text) => String(text).replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** Raw wiki markup when Jira rendered nothing: escaped, one paragraph per blank line. */
function plainHtml(text) {
  return String(text).split(/\n[ \t]*\n/).map((p) => p.trim()).filter(Boolean)
    .map((p) => `<p>${escapeHtml(p).replace(/\n/g, '<br>')}</p>`).join('\n');
}

const names = (list) => (Array.isArray(list) ? list.map((x) => (typeof x === 'string' ? x : x?.name)).filter(Boolean) : []);

/**
 * One SiteMind item per issue, as docs/JIRA.md describes: the key in the
 * title, one compact metadata line, and a heading above the description and
 * above every comment — with the comment id as its anchor, so a citation
 * lands on that comment. HTML, because Jira renders its own wiki markup.
 */
export function issueToItem(issue, jiraUrl, comments) {
  const f = issue.fields ?? {};
  const key = issue.key;
  const meta = [key, f.issuetype?.name, f.status?.name, f.resolution?.name ?? 'Unresolved', f.priority?.name]
    .filter(Boolean);
  const labels = names(f.labels);
  const components = names(f.components);
  const fixVersions = names(f.fixVersions);
  if (labels.length) meta.push(`labels: ${labels.join(', ')}`);
  if (components.length) meta.push(`components: ${components.join(', ')}`);
  if (fixVersions.length) meta.push(`fix: ${fixVersions.join(', ')}`);
  const parts = [`<p>${escapeHtml(meta.join(' · '))}</p>`];
  const description = issue.renderedFields?.description || (f.description ? plainHtml(f.description) : '');
  if (description.trim()) parts.push(`<h2>Description</h2>\n${description}`);
  for (const c of comments) {
    const html = c.html || (c.body ? plainHtml(c.body) : '');
    if (!html.trim()) continue;
    const date = typeof c.created === 'string' ? c.created.slice(0, 10) : '';
    const label = [c.author || 'Unknown', date].filter(Boolean).join(', ');
    parts.push(`<h2 id="comment-${escapeHtml(c.id)}">Comment — ${escapeHtml(label)}</h2>\n${html}`);
  }
  return {
    id: String(issue.id),
    url: `${jiraUrl}/browse/${encodeURIComponent(key)}`,
    title: f.summary ? `${key} — ${f.summary}` : key,
    ...(typeof f.updated === 'string' && f.updated ? { lastUpdated: f.updated } : {}),
    format: 'html',
    body: parts.join('\n'),
  };
}

/** The comments carried by a search hit, rendered body paired by index. */
function searchComments(issue) {
  const raw = issue.fields?.comment?.comments ?? [];
  const rendered = issue.renderedFields?.comment?.comments ?? [];
  return raw.map((c, i) => ({ id: c.id, author: c.author?.displayName ?? c.author?.name, created: c.created,
    body: c.body, html: rendered[i]?.body }));
}

function jiraError(status, body, url) {
  if (status === 401 || status === 403) {
    return new Error(`Jira refused the request (HTTP ${status}). Check JIRA_TOKEN — replace an expired token — ` +
      'and that its user may browse the project.');
  }
  let detail = '';
  try {
    const parsed = JSON.parse(body);
    detail = [...(parsed.errorMessages ?? []), ...Object.values(parsed.errors ?? {})].join(' ');
  } catch { /* not JSON */ }
  return new Error(`Jira answered HTTP ${status} for ${new URL(url).pathname}${detail ? `: ${detail}` : ''}`);
}

/**
 * GET with the token, retrying 429 and 5xx-gateway answers (Retry-After or
 * a backoff). A redirect is an error: Jira behind an SSO proxy redirects to a
 * login page, and following it would send the token elsewhere.
 */
function abortableSleep(ms, signal) {
  if (signal?.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function jiraGet(url, { headers, timeoutMs = 60_000, signal: stop = interruption().signal, sleep = abortableSleep }) {
  for (let attempt = 1; ; attempt++) {
    const signal = AbortSignal.any([AbortSignal.timeout(timeoutMs), stop]);
    const response = await fetch(url, { headers, redirect: 'manual', signal });
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      throw new Error(`Jira redirected to ${response.headers.get('location') ?? 'another page'}. ` +
        'Set JIRA_URL to the address Jira itself answers on, and use a personal access token, not a login.');
    }
    if (response.ok) {
      const text = await response.text();
      try { return JSON.parse(text); } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        throw new Error(`Jira did not answer JSON for ${new URL(url).pathname}; check JIRA_URL.`);
      }
    }
    const body = await response.text();
    if (!RETRY_STATUS.has(response.status) || attempt >= MAX_ATTEMPTS) throw jiraError(response.status, body, url);
    const after = Number(response.headers.get('retry-after'));
    await sleep(Number.isFinite(after) && after > 0 ? Math.min(after, 300) * 1000 : 1000 * 2 ** (attempt - 1), stop);
  }
}

/** Every comment of an issue whose search hit carried only some of them. */
async function allComments(issue, jira) {
  const comments = [];
  for (let startAt = 0; ;) {
    const page = await jiraGet(`${jira.url}/rest/api/2/issue/${encodeURIComponent(issue.id)}/comment?` +
      new URLSearchParams({ startAt: String(startAt), maxResults: '100', expand: 'renderedBody' }), jira);
    const list = page.comments ?? [];
    for (const c of list) {
      comments.push({ id: c.id, author: c.author?.displayName ?? c.author?.name, created: c.created,
        body: c.body, html: c.renderedBody });
    }
    startAt += list.length;
    if (!list.length || startAt >= (page.total ?? 0)) return comments;
  }
}

/** Yields every issue of the project in key order, with all its comments. */
export async function* jiraIssues(jira, project, since = /** @type {number | null} */ (null), startedAt = Date.now()) {
  let after = null;
  const cutoff = since === null ? null : startedAt - since * 60_000;
  for (;;) {
    const page = await jiraGet(`${jira.url}/rest/api/2/search?` + new URLSearchParams({
      jql: buildJql(project, { after, sinceMinutes: cutoff === null ? null : Math.ceil((Date.now() - cutoff) / 60_000) }),
      fields: FIELDS.join(','), expand: 'renderedFields', maxResults: String(PAGE_SIZE), startAt: '0',
    }), jira);
    const issues = page.issues ?? [];
    if (!issues.length) return;
    for (const issue of issues) {
      const comment = issue.fields?.comment;
      const partial = comment && (comment.comments?.length ?? 0) < (comment.total ?? 0);
      yield { issue, comments: partial ? await allComments(issue, jira) : searchComments(issue) };
      if (interruption().interrupted) return;
    }
    after = issues[issues.length - 1].key;
  }
}

/**
 * Fetches and uploads. Issues come from Jira one page at a time and go to the
 * shared upload pipeline of upload.js (batches, the rerun pre-check, recovery
 * of lost answers, reachability, stop on a refused token). A Jira error ends
 * the run: paging cannot skip over it.
 */
export async function importJira({
  project, source = `jira-${project.toLowerCase()}`, sourceTitle = `Jira ${project}`, base, token,
  jiraUrl, jiraToken, since = /** @type {number | null} */ (null), startedAt = Date.now(), onEmptySource = async () => {},
  timeoutMs = 60_000, uploadTimeoutMs = 120_000, counts = jiraCounts(),
  batchSize = 20, concurrency = 2, pending = { inFlight: 0, notSent: 0 }, sleep = /** @type {((ms: number) => Promise<void>) | undefined} */ (undefined),
}, log = console.log) {
  const jira = { url: jiraBase(jiraUrl), headers: jiraHeaders(jiraToken), timeoutMs, ...(sleep ? { sleep } : {}) };
  if (!token?.trim()) throw new Error('Set SITEMIND_ACCESS_TOKEN in .env to the app upload token.');
  // Ask Jira first: a wrong project or token should not register a source.
  await jiraGet(`${jira.url}/rest/api/2/project/${encodeURIComponent(project)}`, jira);
  const target = await ensureSource({ base, source, title: sourceTitle, url: `${jira.url}/projects/${project}`,
    token, timeoutMs: uploadTimeoutMs }, log);
  if (target.pages === 0) {
    since = null;
    await onEmptySource();
  }
  const capabilities = target.upload;
  const run = { base: target.base, source, token, timeoutMs: uploadTimeoutMs,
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
    record: ({ item, where }, outcome) => {
      if (outcome.interrupted || outcome.notSent) { if (outcome.inFlight) pending.inFlight++; else pending.notSent++; return; }
      const status = outcome.status === 'recovered' ? 'updated'
        : ['new', 'updated', 'skipped'].includes(outcome.status) ? outcome.status : 'failed';
      counts[status]++;
      if (status === 'failed') log(`failed ${where}: ${outcome.reason || 'unexpected API outcome'}`);
      else if (status !== 'skipped') log(`${status} ${where} ${item.url}`);
    },
  });
  if (since !== null) log(`Fetching ${project} issues updated in the last ${since} minutes (--full fetches all).`);
  const stopped = () => interruption().interrupted || state.unreachable || state.authFailed;
  let failure;
  try {
    for await (const { issue, comments } of jiraIssues(jira, project, since, startedAt)) {
      if (stopped()) break;
      counts.fetched++;
      let item;
      try {
        item = issueToItem(issue, jira.url, comments);
      } catch (error) {
        counts.failed++;
        log(`failed ${issue.key}: ${error.message}`);
        continue;
      }
      await uploader.add({ item, where: issue.key });
    }
  } catch (error) {
    if (!interruption().interrupted) failure = error;
  }
  await uploader.finish();
  if (state.authFailed) {
    throw new Error(`The app refused the upload (${state.authFailed}). Check SITEMIND_ACCESS_TOKEN, then rerun to resume.`);
  }
  if (failure) throw failure;
  if (state.unreachable) {
    log(`App unreachable at ${run.base}: several upload batches in a row got no response, so the import stopped. ` +
      'Start the app or check the address, then rerun; what is stored is skipped.');
  }
  return counts;
}

/** Flags beat the saved record of the source, which beats the defaults. */
export function jiraSettings(values, env = process.env, savedFor = () => ({})) {
  const project = projectKey(values.project ?? env.JIRA_PROJECT);
  const source = values.source?.trim() || `jira-${project.toLowerCase()}`;
  const problem = sourceIdProblem(source);
  if (problem) throw new Error(`--source: ${problem}`);
  const saved = savedFor(source);
  if (saved.project && saved.project !== project) {
    throw new Error(`Source "${source}" holds Jira project ${saved.project}, not ${project}. ` +
      'Pass another --source for this project.');
  }
  const timeout = Number(values.timeout ?? 60);
  if (!Number.isSafeInteger(timeout * 1000) || timeout <= 0 || timeout > 3600) {
    throw new Error('--timeout must be a positive number of seconds, at most 3600.');
  }
  const batchSize = Number(values['batch-size'] ?? 20);
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 1000) {
    throw new Error('--batch-size must be an integer from 1 to 1000.');
  }
  const base = normalizeBase(values.url ?? env.SITEMIND_URL ?? 'http://127.0.0.1:4173');
  const target = new URL(base);
  if (target.username || target.password || target.search || target.hash) {
    throw new Error('Use a SiteMind base URL without credentials, query or fragment.');
  }
  const jiraUrl = env.JIRA_URL ? jiraBase(env.JIRA_URL) : undefined;
  const sameIndex = saved.project === project && saved.base === base && jiraUrl && saved.jiraUrl === jiraUrl;
  return { project, source, title: values.title ?? saved.title ?? `Jira ${project}`, timeout, batchSize, base, jiraUrl,
    full: Boolean(values.full), syncedAt: sameIndex && typeof saved.syncedAt === 'string' ? saved.syncedAt : undefined };
}

/**
 * Adds the PEM certificates in `file` to the CAs this process trusts, next to
 * the built-in ones. Process-wide, but it only adds trust; it never turns
 * verification off. Node's fetch has no per-request CA, and
 * NODE_EXTRA_CA_CERTS is read before .env is.
 */
export function trustCaFile(file, read = readFileSync, target = tls) {
  let pem;
  try { pem = read(file, 'utf8'); } catch (error) {
    throw new Error(`--ca: cannot read ${file} (${error.code ?? error.message}).`);
  }
  const certs = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) ?? [];
  if (!certs.length) throw new Error(`--ca: ${file} holds no PEM certificate (-----BEGIN CERTIFICATE-----).`);
  if (typeof target.setDefaultCACertificates !== 'function') {
    throw new Error(`--ca needs Node 24.5 or newer; run with NODE_EXTRA_CA_CERTS=${file} instead.`);
  }
  try {
    target.setDefaultCACertificates([...target.getCACertificates('default'), ...certs]);
  } catch (error) {
    throw new Error(`--ca: ${file} holds a certificate Node cannot read (${error.message}).`);
  }
  return certs.length;
}

async function main() {
  loadDotEnv();
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: { project: { type: 'string' }, source: { type: 'string' }, title: { type: 'string' },
      url: { type: 'string' }, full: { type: 'boolean' }, timeout: { type: 'string' },
      'batch-size': { type: 'string' }, ca: { type: 'string' }, help: { type: 'boolean', short: 'h' } },
  });
  if (values.help) { console.log(USAGE); return; }
  if (positionals.length) throw new Error(`Unexpected argument: ${positionals[0]}\n\n${USAGE}`);
  const ca = values.ca ?? process.env.JIRA_CA_FILE;
  if (ca?.trim()) trustCaFile(ca.trim());
  const runs = readRuns(RUNS_FILE);
  const url = values.url === undefined ? undefined : normalizeBase(values.url);
  const settings = jiraSettings({ ...values, url: url ?? runs.url }, process.env, (source) => savedRun(runs.sources, source));
  const { base, jiraUrl } = settings;
  const uploadTimeoutMs = Number(process.env.SITEMIND_TIMEOUT_MS ?? 120_000);
  if (!Number.isSafeInteger(uploadTimeoutMs) || uploadTimeoutMs < 1) {
    throw new Error('SITEMIND_TIMEOUT_MS must be a positive integer in milliseconds.');
  }
  onSignals();
  const counts = jiraCounts();
  const pending = { inFlight: 0, notSent: 0 };
  const startedAt = new Date();
  const started = performance.now();
  let failure;
  try {
    await importJira({ project: settings.project, source: settings.source, sourceTitle: settings.title, base,
      token: process.env.SITEMIND_ACCESS_TOKEN, jiraUrl, jiraToken: process.env.JIRA_TOKEN,
      since: sinceMinutes(settings.syncedAt, startedAt.getTime(), settings.full),
      startedAt: startedAt.getTime(), onEmptySource: async () => {
        if (!settings.syncedAt) return;
        // Clear it before the first upload: after a crash this source may
        // already contain a few pages, but it still needs a full import.
        settings.syncedAt = undefined;
        const { syncedAt: _, ...previous } = savedRun(runs.sources, settings.source);
        await saveRun(RUNS_FILE, settings.source, previous);
      },
      timeoutMs: settings.timeout * 1000, uploadTimeoutMs, counts, batchSize: settings.batchSize, pending });
  } catch (error) {
    failure = error;
  }
  const { interrupted, code } = interruption();
  const status = interrupted ? 'interrupted' : failure || counts.failed ? 'failed' : 'completed';
  try {
    await saveRun(RUNS_FILE, settings.source, {
      project: settings.project, base, jiraUrl,
      title: settings.title,
      // Only a completed run moves the "updated since" mark: a failed issue
      // stays inside the next run's window and is fetched again.
      ...(status === 'completed' ? { syncedAt: startedAt.toISOString() }
        : settings.syncedAt ? { syncedAt: settings.syncedAt } : {}),
      lastRun: {
        startedAt: startedAt.toISOString(),
        finishedAt: new Date().toISOString(),
        durationMs: Math.round(performance.now() - started),
        status,
        ...counts,
      },
    }, url);
  } catch (error) {
    if (failure) console.error(describeNetworkError(failure));
    throw error;
  }
  if (failure && !interrupted) throw failure;
  console.log(`${interrupted ? 'Interrupted: ' : ''}${counts.fetched} issue(s) fetched: ${counts.new} new, ` +
    `${counts.updated} updated, ${counts.skipped} skipped, ${counts.failed} failed.`);
  if (interrupted) {
    const handled = counts.new + counts.updated + counts.skipped + counts.failed;
    console.log(interruptLine({ handled, ...pending, total: null }).replace(/ not sent\./, ' not sent; unfetched issues were not read.'));
    process.exitCode = code;
  } else if (counts.failed) process.exitCode = 1;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(describeNetworkError(error));
    process.exitCode = 1;
  });
}
