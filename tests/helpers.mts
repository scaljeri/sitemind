/**
 * What every test file needs. This lived in five copies (`run`), three
 * (`listen` and `close`) and three (the fake model server), and copies drift:
 * one suite got a cancellable stub, another did not.
 *
 * Not a test file itself (no `.test.` in the name), so `npm test` does not run
 * it. The databases deliberately stay per test: test data belongs in tmp and
 * belongs apart. Only the tooling around it is shared.
 */
import '../scripts/isolate-fixture-env.mjs';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { loadConfig, type AppConfig } from '../src/config.js';

/** One named yes/no outcome; `detail` is what a failure prints. */
export type Check = (name: string, ok: boolean, detail?: string) => void;

/**
 * A test written as a list of named checks. Every `check(name, ok)` becomes a
 * subtest of its own, so each keeps its name and its count, and a failing one
 * does not stop the ones after it.
 */
export function checkedTest(name: string, fn: (check: Check, t: TestContext) => void | Promise<void>): void {
  test(name, async (t) => {
    const pending: Promise<void>[] = [];
    const check: Check = (checkName, ok, detail = '') => {
      pending.push(t.test(checkName, () => {
        if (!ok) assert.fail(detail ? `${checkName}\n${detail}` : checkName);
      }));
    };
    try {
      await fn(check, t);
    } finally {
      // A subtest still outstanding when its parent returns is cancelled.
      await Promise.all(pending);
    }
  });
}

/**
 * The config the tests start from, apart from `sitemind.config.json`. Earlier
 * every test loaded the project config, and then a test failed as soon as
 * someone changed `chunk.minChars` in their own config — for a reason that has
 * nothing to do with the code.
 */
export async function baseConfig(): Promise<AppConfig> {
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-testconfig-'));
  try {
    const path = join(dir, 'config.json');
    writeFileSync(path, JSON.stringify({ sources: [{ id: 'example', title: 'Example' }] }));
    return await loadConfig(path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const CHROME_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
];

/**
 * The headless Chrome the browser tests run in, or `null` to skip them.
 * `CHROME_PATH` is checked too: a path that does not exist should make the
 * suite skip and not fall over an ENOENT out of execFile.
 */
export function findChrome(): string | null {
  const candidates = process.env.CHROME_PATH ? [process.env.CHROME_PATH] : CHROME_CANDIDATES;
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

/**
 * How long one Chrome launch may take, start to exit. Generous on purpose and
 * separate from the page's `--virtual-time-budget`: the fixtures' own timers
 * run on virtual time and do not stretch under load, but starting the
 * browser does. On a Pi 5 under a load of ~30 an empty page took 13-18 s and
 * a fixture past 60 s.
 */
export const CHROME_LAUNCH_MS = 240_000;

/**
 * Loads `url` in headless Chrome and returns the text the page put in
 * `<pre id="out">` (entities decoded; empty when the page wrote nothing).
 *
 * The launch is retried once when Chrome itself failed — it did not exit in
 * time, exited non-zero, or dumped no page at all — and never when the page
 * ran and its outcome is wrong: that is what the test is for.
 *
 * SIGKILL and not execFile's default SIGTERM: Chrome traps SIGTERM, shuts
 * down cleanly and exits 0 with nothing on stdout. The 60 s timeout this
 * replaced therefore did not look like a timeout at all, but like a page that
 * wrote nothing — "no output from Chrome" — on a machine that was simply busy.
 */
export async function chromeOutput(chrome: string, url: string, budgetMs: number): Promise<string> {
  const args = ['--headless', '--disable-gpu', '--no-sandbox', `--virtual-time-budget=${budgetMs}`,
    '--allow-file-access-from-files', '--dump-dom', url];
  let failure = '';
  for (let attempt = 1; attempt <= 2; attempt++) {
    const started = Date.now();
    const { error, stdout, stderr } = await new Promise<{ error: (Error & { killed?: boolean }) | null; stdout: string; stderr: string }>(
      (resolve) => execFile(chrome, args, { timeout: CHROME_LAUNCH_MS, killSignal: 'SIGKILL', maxBuffer: 32 * 1024 * 1024 },
        (err, out, errOut) => resolve({ error: err, stdout: String(out), stderr: String(errOut) })));
    const match = /<pre id="out">([\s\S]*?)<\/pre>/.exec(stdout);
    if (!error && match) {
      return match[1]!.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
    }
    const seconds = ((Date.now() - started) / 1000).toFixed(1);
    failure = error?.killed
      ? `Chrome did not exit within ${CHROME_LAUNCH_MS / 1000} s (attempt ${attempt})`
      : error
        ? `Chrome failed after ${seconds} s (attempt ${attempt}): ${error.message.split('\n')[0]}`
        : `Chrome exited after ${seconds} s without a page (attempt ${attempt}):\n${stdout.slice(0, 300)}`;
    failure += `\n${stderr.slice(-500)}`;
  }
  throw new Error(failure);
}

/**
 * CPU milliseconds a synchronous call takes. CPU time, not wall time: test
 * files run side by side, and a loaded machine stretches the wall clock of a
 * linear call past any bound while its CPU time stays put. That makes these
 * bounds about linearity only — a quadratic regression still costs seconds.
 */
export function cpuMs(fn: () => unknown): number {
  const before = process.cpuUsage();
  fn();
  const used = process.cpuUsage(before);
  return (used.user + used.system) / 1000;
}

/** Asserts that `fn` stays under `ms` of CPU time; see `cpuMs`. */
export function assertCpuWithin(ms: number, fn: () => unknown, label = ''): void {
  const took = cpuMs(fn);
  assert(took < ms, `${label ? `${label}: ` : ''}took ${Math.round(took)} ms of CPU, bound ${ms} ms`);
}

/** A port nothing listens on: bound by the OS, then released again. */
/**
 * Waits until `condition` holds, instead of sleeping a fixed time and hoping
 * the other side was fast enough. The bound only decides how long a broken
 * test takes to go red; a passing test never waits for it.
 */
export async function until(condition: () => boolean, label: string, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${label}`);
    await delay(5);
  }
}

/** `promise`, or a failure naming `label` if it has not settled within `ms`. */
export async function settlesWithin<T>(promise: Promise<T>, label: string, ms = 10_000): Promise<T> {
  const timer = new AbortController();
  try {
    return await Promise.race([
      promise,
      // Aborted once `promise` won: that rejection must not surface as unhandled.
      delay(ms, undefined, { signal: timer.signal }).then(
        () => { throw new Error(`did not settle within ${ms} ms: ${label}`); },
        () => new Promise<never>(() => {}),
      ),
    ]);
  } finally { timer.abort(); }
}

/**
 * A preload for a client script (`node --import <path> script.js`) that makes
 * its waits between attempts a thousand times shorter. The scripts take their
 * only `node:timers/promises` timer, `sleep()`, for those waits; request
 * deadlines use plain timers and keep their length. So the retry logic runs
 * exactly as shipped, in milliseconds instead of seconds. Returns its path.
 */
export function fastBackoffPreload(dir: string): string {
  const path = join(dir, 'fast-backoff.mjs');
  writeFileSync(path, `
import { createRequire, syncBuiltinESMExports } from 'node:module';
const timers = createRequire(import.meta.url)('node:timers/promises');
const original = timers.setTimeout;
timers.setTimeout = (ms, value, options) => original(Math.ceil(ms / 1000), value, options);
syncBuiltinESMExports();
`);
  return path;
}

export async function closedPort(): Promise<number> {
  const server = http.createServer();
  const port = await listen(server);
  await close(server);
  return port;
}

export async function listen(server: http.Server, port = 0): Promise<number> {
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  return (server.address() as { port: number }).port;
}

export async function close(server: http.Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

interface FakeModelOptions {
  /** Delay per response, for cancellation and deadline tests. */
  slowMs?: number;
  /** Does this text produce an HTTP 400? For splitting embed batches. */
  poisonous?: (text: string) => boolean;
}

/**
 * An OpenAI-compatible model server that does just enough to run the app:
 * `/v1/models` and `/v1/embeddings` with vectors that sort by index, so a test
 * can verify that the wiring is right.
 */
export function fakeModel(options: FakeModelOptions = {}): http.Server {
  return http.createServer((req, res) => {
    const url = req.url ?? '';
    res.setHeader('content-type', 'application/json');
    if (url === '/v1/models') {
      return void res.end(JSON.stringify({ data: [{ id: 'embed' }, { id: 'chat' }] }));
    }
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const parsed = JSON.parse(body || '{}') as { input?: string[] };
      const input = parsed.input ?? [];
      if (options.poisonous && input.some(options.poisonous)) {
        res.statusCode = 400;
        return void res.end(JSON.stringify({ error: { message: 'input too long' } }));
      }
      const respond = () => res.end(JSON.stringify({
        data: input.map((text, index) => ({ index, embedding: [text.length % 7, 1, 0] })),
      }));
      if (options.slowMs) setTimeout(respond, options.slowMs);
      else respond();
    });
  });
}

/**
 * Is `got` the same top-K as the full-sort `reference`, up to float noise?
 *
 * The wasm kernel sums in f32 and a reference in f64, so scores differ in the
 * last bits and two hits that are nearly tied may swap. What must *not* happen
 * is a missing hit: so every position has to carry a score within `eps` of the
 * reference at that position, and the id there has to be one whose own
 * reference score is that close too. A dropped correct hit fails both.
 */
export function assertSameTopK(
  got: readonly { id: number; score: number }[],
  reference: readonly { id: number; score: number }[],
  limit: number,
  eps = 1e-5,
  message = '',
): void {
  const byId = new Map(reference.map((hit) => [hit.id, hit.score]));
  const sorted = [...reference].sort((a, b) => b.score - a.score).slice(0, limit);
  if (got.length !== sorted.length) throw new Error(`${message}: ${got.length} hits, expected ${sorted.length}`);
  if (new Set(got.map((hit) => hit.id)).size !== got.length) throw new Error(`${message}: an id appears twice`);
  got.forEach((hit, i) => {
    const want = sorted[i]!.score;
    const own = byId.get(hit.id);
    if (own === undefined || Math.abs(own - want) > eps || Math.abs(hit.score - want) > eps) {
      throw new Error(`${message}: position ${i} holds ${hit.id} (${own}), expected ${sorted[i]!.id} (${want})`);
    }
  });
}

/**
 * Deterministic tag soup for extraction: every selector `extractPage` uses
 * (furniture, noise, roles, classes, ids, `head > meta`, links in headings and
 * code, templates, unclosed tags) in random nesting. A change to the extractor
 * that claims to change nothing is checked against a hash of what these give.
 * xorshift32, so a seed is the same corpus on every machine.
 */
export function randomHtmlDocuments(count: number, seed = 0x9e3779b9): { url: string; html: string; stripTopLevelChrome: boolean }[] {
  let s = seed >>> 0;
  const rnd = () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
  const pick = <T,>(list: readonly T[]): T => list[Math.floor(rnd() * list.length)]!;
  const tags = ['div', 'p', 'span', 'b', 'i', 'a', 'ul', 'ol', 'li', 'dl', 'dd', 'dt', 'table', 'tr', 'td', 'th', 'tbody',
    'thead', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'pre', 'code', 'blockquote', 'figure', 'figcaption', 'summary', 'details',
    'section', 'article', 'main', 'aside', 'header', 'footer', 'nav', 'br', 'script', 'style', 'noscript', 'template',
    'svg', 'form', 'iframe', 'title', 'meta', 'link', 'em', 'strong', 'label', 'button', 'select', 'option', 'img', 'hr',
    'font', 'center', 'caption'];
  const attrs = ['', '', '', ' class="content"', ' class="sidebar"', ' class="toc x"', ' class="cookie"',
    ' class="markdown-body"', ' id="content"', ' id="h-1"', ' role="main"', ' role="navigation"', ' role="banner"',
    ' role="search"', ' role="contentinfo"', ' aria-hidden="true"', ' aria-hidden="TRUE"', ' class="skip-link"',
    ' class="breadcrumb"', ' class="advertisement"', ' href="/x(1)|y"', ' href="#frag"', ' href="https://e.test/a"',
    ' href="javascript:void(0)"', ' href="mailto:a@b"', ' colspan="2"', ' rowspan="2"', ' rowspan="0"', ' ROLE="Main"',
    ' class="Content"', ' property="og:title" content="OG"', ' name="description" content="Desc"', ' id="anchor"',
    ' lang="nl-BE"'];
  const words = ['alpha', 'beta', 'gamma', 'x', '&amp;', '&nbsp;', 'a|b', '[c]', '  ', '\n', 'Plugins', 'δ', '`code`', '\t'];
  const node = (depth: number): string => {
    if (depth > 9 || rnd() < 0.3) return pick(words) + (rnd() < 0.5 ? ' ' : '');
    const tag = pick(tags);
    const attr = pick(attrs) + (rnd() < 0.2 ? pick(attrs) : '');
    let inner = '';
    const n = Math.floor(rnd() * 5);
    for (let i = 0; i < n; i++) inner += node(depth + 1);
    return `<${tag}${attr}>${inner}${rnd() < 0.85 ? `</${tag}>` : ''}`;
  };
  return Array.from({ length: count }, (_, i) => {
    let body = '';
    const n = 1 + Math.floor(rnd() * 8);
    for (let j = 0; j < n; j++) body += node(0);
    const meta = (rnd() < 0.3 ? '<meta property="og:title" content="OG">' : '') +
      (rnd() < 0.3 ? '<meta name="description" content="D">' : '');
    const head = rnd() < 0.5 ? `<head><title>T${i}</title>${meta}</head>` : '';
    const lang = rnd() < 0.3 ? ' lang="en-GB"' : '';
    const html = rnd() < 0.3 ? body
      : `<!doctype html><html${lang}>${head}<body>${rnd() < 0.7 ? `<main>${body}</main>` : body}</body></html>`;
    return { url: 'https://x.test/p/q', html, stripTopLevelChrome: rnd() >= 0.2 };
  });
}
