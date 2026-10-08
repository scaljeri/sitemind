/**
 * The built-in help: SiteMind's own documentation as a hidden source.
 *
 * The one exception to "the app does not fetch content, it receives it". The
 * files in `help/*.md` ship with the app (and in the image), and the app
 * indexes them itself at startup as the source `sitemind-help`, through the
 * very path an upload takes — `ingestItem`: markdown → extract → chunk →
 * embed → store. Nothing is fetched from anywhere; these are the app's own
 * files.
 *
 * What makes it a different kind of source is decided elsewhere and named here
 * so it can be found: it is searched whatever the visitor selected
 * (`withHelpSource` in `auth.ts`), it is readable by everyone because it has
 * no roles (`canRead`), and it has no row in the picker or the statistics
 * (`hidden` in `Store.setSources`).
 *
 * Decisions are functions with an input and an outcome; the timer loop at the
 * bottom is the only wiring.
 */
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HELP_SOURCE_ID, type AppConfig } from './config.js';
import type { Store } from './store.js';
import { ingestItem } from './ingest.js';
import { markdownAsHtml, readItem, type UploadItem } from './upload.js';

/** Where the shipped help lives: next to `src/`, copied into the image by the Dockerfile. */
export const HELP_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'help');

/**
 * The stored url of a help page: `sitemind:help/<name>`.
 *
 * An item url has to be absolute — extraction resolves links and anchors
 * against it — but the app does not know its own public origin (`publicUrl`
 * exists only with Keycloak, and a `Host` header is not to be trusted). So a
 * scheme of its own, like `obsidian://` for a second brain, and the browser
 * turns it into `/help/<name>` on the app's own origin (`safeSourceHref` in
 * `public/view-state.js`), where `GET /help/:name` serves the rendered file.
 * MCP clients and `/api/search` get the identifier as is.
 */
export const HELP_URL_PREFIX = 'sitemind:help/';

/** A help file name: lowercase, digits and dashes — it is both an item id and a URL path segment. */
const HELP_NAME = /^[a-z0-9][a-z0-9-]*$/;

export function helpName(file: string): string | null {
  if (!file.endsWith('.md')) return null;
  const name = file.slice(0, -3);
  return HELP_NAME.test(name) ? name : null;
}

/** Is this a name `GET /help/:name` may serve? Anything else is a 404, never a path. */
export function isHelpName(raw: unknown): raw is string {
  return typeof raw === 'string' && HELP_NAME.test(raw);
}

export async function readHelpFiles(dir: string): Promise<{ name: string; body: string }[]> {
  let files: string[];
  try {
    files = await readdir(dir);
  } catch (err) {
    // No directory is no help, not a crash: a checkout without it (or an
    // image built before it existed) still starts.
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  const names = files.map(helpName).filter((n): n is string => n !== null).sort();
  return Promise.all(names.map(async (name) => ({ name, body: await readFile(join(dir, `${name}.md`), 'utf8') })));
}

/**
 * One help file as an upload item, through the same `readItem` an upload
 * goes through — so a help file that would be refused as an upload is refused
 * here too, by the same rules.
 *
 * No `title`: the file's `# Heading` is its title. No `lastUpdated`: a file
 * date is the build date in an image, and a dated help page would get the
 * recency boost over every undated page of the visitor's own content.
 */
export function helpItem(name: string, body: string): UploadItem {
  const item = readItem({ id: name, url: HELP_URL_PREFIX + name, format: 'markdown', body }, 0);
  if ('reason' in item) throw new Error(`help/${name}.md: ${item.reason}`);
  return item;
}

/** Stored help pages that are no longer shipped: removed, like a deleted item. */
export function staleHelpIds(stored: readonly string[], shipped: readonly string[]): string[] {
  const keep = new Set(shipped);
  return stored.filter((id) => !keep.has(id));
}

export interface HelpRun {
  new: number;
  updated: number;
  skipped: number;
  removed: number;
  failed: { id: string; reason: string }[];
  /** The first error that may pass (a model that is not up yet); `null` when the run is complete. */
  retry: string | null;
}

/**
 * One pass over the help files.
 *
 * Unchanged files are skipped by the content hash, exactly as a repeated
 * upload is; a changed file is indexed again; a page whose file is gone is
 * removed. Writes go wherever the store writes — the writer thread when the
 * app takes uploads, the main connection otherwise — because `ingestItem` and
 * `removePageAsync` already choose.
 *
 * A file that throws (the embedding model is not up yet, a full queue) keeps
 * whatever version the index has, and the run says `retry`. Storing it without
 * vectors meanwhile was considered and left out: a question is embedded too, so
 * while the embedder is down no search runs at all, and keyword-only help pages
 * would buy nothing.
 */
export async function indexHelpOnce(
  deps: { cfg: AppConfig; store: Store; dir: string; signal?: AbortSignal },
): Promise<HelpRun> {
  const { cfg, store, dir, signal } = deps;
  const run: HelpRun = { new: 0, updated: 0, skipped: 0, removed: 0, failed: [], retry: null };
  const files = await readHelpFiles(dir);
  for (const { name, body } of files) {
    signal?.throwIfAborted();
    let item: UploadItem;
    try {
      item = helpItem(name, body);
    } catch (err) {
      run.failed.push({ id: name, reason: (err as Error).message });
      continue;
    }
    try {
      const outcome = await ingestItem(item, HELP_SOURCE_ID, cfg, store, false, signal);
      if (outcome.status === 'failed') run.failed.push({ id: name, reason: outcome.reason });
      else run[outcome.status]++;
    } catch (err) {
      if (signal?.aborted) throw err;
      run.retry ??= (err as Error).message;
    }
  }
  // Only after every file was read: a directory that could not be listed threw
  // above, and must never read as "no files, remove everything".
  for (const id of staleHelpIds(store.externalIds(HELP_SOURCE_ID), files.map((f) => f.name))) {
    signal?.throwIfAborted();
    if (await store.removePageAsync({ source: HELP_SOURCE_ID, externalId: id })) run.removed++;
  }
  return run;
}

/**
 * 5 s, 10 s, 20 s, 40 s, then every minute: an embedder that takes minutes to
 * load is normal, and a retry costs one probe while it is down.
 */
export function helpRetryDelayMs(attempt: number): number {
  return Math.min(60_000, 5_000 * 2 ** Math.max(0, attempt));
}

/** The one line a run leaves in the log; `null` when there is nothing worth a line. */
export function helpLogLine(run: HelpRun, attempt: number): string | null {
  const counts = `${run.new} new, ${run.updated} updated, ${run.skipped} unchanged` +
    (run.removed ? `, ${run.removed} removed` : '');
  const failed = run.failed.length
    ? `; ${run.failed.length} failed (${run.failed.map((f) => `${f.id}: ${f.reason}`).join('; ')})` : '';
  if (run.retry) {
    // Logged on the first attempt only: the retries are quiet, the outcome is not.
    if (attempt > 0) return null;
    return `  ⚠️  Help not fully indexed yet (${run.retry}); retrying in the background${failed}.`;
  }
  return `  Help → ${counts}${failed}${attempt > 0 ? ` (after ${attempt} retr${attempt === 1 ? 'y' : 'ies'})` : ''}`;
}

/**
 * Indexes the help in the background and retries until a run is complete.
 *
 * Never awaited by the startup: the server is listening before this starts,
 * and a model that takes minutes to come up must not hold the site back.
 * `stop()` aborts the run in flight and waits for it, so the store is not
 * closed under a write.
 */
export function startHelpIndexing(
  deps: { cfg: AppConfig; store: Store; dir: string },
  options: { log?: (line: string) => void; delayMs?: (attempt: number) => number } = {},
): { done: Promise<HelpRun | null>; stop: () => Promise<void> } {
  const log = options.log ?? ((line: string) => console.log(line));
  const delayMs = options.delayMs ?? helpRetryDelayMs;
  const controller = new AbortController();
  let timer: NodeJS.Timeout | null = null;
  let wake: (() => void) | null = null;

  const done = (async (): Promise<HelpRun | null> => {
    for (let attempt = 0; ; attempt++) {
      let run: HelpRun;
      try {
        run = await indexHelpOnce({ ...deps, signal: controller.signal });
      } catch (err) {
        if (controller.signal.aborted) return null;
        // Reading the directory or removing a page failed: worth a retry as
        // well, and worth the line with the reason.
        run = { new: 0, updated: 0, skipped: 0, removed: 0, failed: [], retry: (err as Error).message };
      }
      const line = helpLogLine(run, attempt);
      if (line) log(line);
      if (!run.retry) return run;
      await new Promise<void>((resolve) => {
        wake = resolve;
        timer = setTimeout(resolve, delayMs(attempt));
        timer.unref?.();
      });
      if (controller.signal.aborted) return null;
    }
  })();

  return {
    done,
    stop: async () => {
      controller.abort();
      if (timer) clearTimeout(timer);
      (wake as (() => void) | null)?.();
      await done.catch(() => null);
    },
  };
}

/**
 * A help file as a page of its own, for the citation link. The same markdown
 * rendering the index saw, so a `{#anchor}` deep link lands on its heading.
 * The content is the app's own file, not an upload; the CSP still allows
 * nothing but this origin's stylesheet.
 */
export function helpPageHtml(body: string): string {
  const heading = /^#[ \t]+(.+?)(?:[ \t]*\{#[^}]*\})?[ \t]*$/m.exec(body)?.[1] ?? 'SiteMind help';
  const title = heading.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
  return '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    `<title>${title}</title><link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/page.css"></head>` +
    `<body><article class="doc">${markdownAsHtml(body)}</article></body></html>`;
}
