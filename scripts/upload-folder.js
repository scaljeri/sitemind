#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { constants, realpathSync, statSync } from 'node:fs';
import { open, readdir, realpath, stat } from 'node:fs/promises';
import { extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import {
  loadDotEnv, describeNetworkError, ensureSource, interruptLine, interruption, normalizeBase, onSignals, progress, uploadPipeline,
} from './upload.js';
import { askSettings, expandHome, readRuns, saveRun, savedRun, sourceIdProblem, withPrompt } from './run-settings.js';

const RUNS_FILE = '.upload-folder.json';

const USAGE = `Usage: node scripts/upload-folder.js                       (asks the settings)
       node scripts/upload-folder.js --source <id>          (reuses saved settings)
       node scripts/upload-folder.js --source <id> <folder-path> [options]

Recursively upload .txt, .md, .markdown, .html, .htm, .pdf and .docx files.
Run npm ci first. Extraction is local; PDF requires searchable text, not OCR.
Old .doc files are skipped: export them as .docx, PDF or text first.

  --source <id>    Permanent source ID; new sources are registered automatically.
  --title <title>  Label for a new source (default: source ID).
  --url <url>      SiteMind address, not the folder; saved as the default
                   (default: url in .upload-folder.json, SITEMIND_URL or
                   http://127.0.0.1:4173).
  --timeout <s>    Upload silence limit (default SITEMIND_TIMEOUT_MS or 120 seconds).
  --help          Show this help.

Reads SITEMIND_ACCESS_TOKEN and SITEMIND_URL from .env or the environment.
Hidden entries, symbolic links and special files are ignored. Unsupported
extensions are counted as skipped. Files are read one at a time, at most 64 MiB
each. Text must be UTF-8 or BOM-marked UTF-16. Images and OCR are not supported.

Original absolute paths become file:// citations and stable item IDs. Browsers
may block these links, and other machines cannot open your local files.
Saves the settings of each source (folder, title, timeout) plus its latest
finished run to .upload-folder.json in the current directory, next to one
default SiteMind url for all sources, so a rerun needs only --source; flags
given on a rerun replace the saved values.
Tokens are never saved there. A rerun skips unchanged files and re-indexes
changed ones in place. Renaming or moving a file creates a new item; missing
files are never deleted. No file contents are sent to external services.
Files go out in batches, at most two requests at a time; on a rerun the app is
asked which files changed before their bodies are sent. Ctrl+C prints a
summary and saves the run as interrupted.`;

const FORMATS = new Map([
  ['.txt', 'text'], ['.md', 'markdown'], ['.markdown', 'markdown'],
  ['.html', 'html'], ['.htm', 'html'], ['.pdf', 'text'], ['.docx', 'html'],
]);
const MAX_FILE_BYTES = 64 * 1024 * 1024;
const MAX_TEXT_BYTES = 8 * 1024 * 1024;

async function* folderFiles(directory) {
  let entries;
  try { entries = await readdir(directory, { withFileTypes: true }); } catch (error) {
    yield { file: directory, error };
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
    const file = join(directory, entry.name);
    if (entry.isDirectory()) yield* folderFiles(file);
    else if (entry.isFile()) yield { file };
  }
}

function decodeText(buffer) {
  const encoding = buffer[0] === 0xff && buffer[1] === 0xfe ? 'utf-16le'
    : buffer[0] === 0xfe && buffer[1] === 0xff ? 'utf-16be' : 'utf-8';
  let text;
  try { text = new TextDecoder(encoding, { fatal: true }).decode(buffer); } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    throw new Error('Text is not valid UTF-8 or BOM-marked UTF-16; export it as UTF-8 and retry.');
  }
  if (text.includes('\0')) throw new Error('The file contains binary data; export it as text and retry.');
  return text;
}

/**
 * The PDF and Word readers are dependencies of this script alone, and the
 * container image leaves them out; say so instead of a bare module error.
 */
export async function optionalModule(name, load) {
  try { return await load(); } catch (error) {
    if (error?.code !== 'ERR_MODULE_NOT_FOUND') throw error;
    throw new Error(`${name} is not installed. Run npm ci in a SiteMind checkout; the container image leaves it out.`);
  }
}

async function pdfText(buffer) {
  const { getDocument } = await optionalModule('pdfjs-dist', () => import('pdfjs-dist/legacy/build/pdf.mjs'));
  const task = getDocument({
    data: new Uint8Array(buffer), isEvalSupported: false, disableFontFace: true,
    stopAtErrors: true, verbosity: 0,
  });
  try {
    const document = await task.promise;
    const pages = [];
    let bytes = 0;
    for (let number = 1; number <= document.numPages; number++) {
      const page = await document.getPage(number);
      const content = await page.getTextContent();
      const text = content.items.filter((item) => 'str' in item)
        .map((item) => item.str + (item.hasEOL ? '\n' : ' ')).join('').trim();
      bytes += Buffer.byteLength(text) + 2;
      if (bytes > MAX_TEXT_BYTES) throw new Error('Extracted text exceeds 8 MiB; split the document and retry.');
      pages.push(text);
      page.cleanup();
    }
    return pages.join('\n\n');
  } finally { await task.destroy(); }
}

export async function readDocument(file, root) {
  const extension = extname(file).toLowerCase();
  const format = FORMATS.get(extension);
  if (!format) throw new Error('Unsupported file type; use TXT, Markdown, HTML, searchable PDF or DOCX.');
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let buffer, info;
  try {
    info = await handle.stat();
    if (!info.isFile()) throw new Error('Not a regular file; symbolic links and special files are not uploaded.');
    // O_NOFOLLOW covers the last component only. A directory swapped for a
    // symlink after the walk listed it would otherwise be followed out of the
    // folder, so the opened file must be the one at a path inside the root.
    const real = await realpath(file);
    const realRoot = await realpath(root);
    const there = await stat(real);
    if ((real !== realRoot && !real.startsWith(realRoot + sep)) || there.ino !== info.ino || there.dev !== info.dev) {
      throw new Error('The file is outside the selected folder (a symbolic link in its path); it is not uploaded.');
    }
    if (info.size > MAX_FILE_BYTES) throw new Error('File exceeds 64 MiB; split it or export a smaller document.');
    const parts = [];
    let bytes = 0;
    for await (const part of handle.createReadStream({ autoClose: false })) {
      bytes += part.length;
      if (bytes > MAX_FILE_BYTES) throw new Error('File exceeds 64 MiB; split it or export a smaller document.');
      parts.push(part);
    }
    const after = await handle.stat();
    if (after.size !== info.size || after.mtimeMs !== info.mtimeMs) {
      throw new Error('The file changed while being read; rerun when it is no longer being edited.');
    }
    buffer = Buffer.concat(parts);
  } finally { await handle.close(); }
  let body, warnings = [];
  if (extension === '.pdf') {
    body = await pdfText(buffer);
    if (!body.trim()) throw new Error('No readable PDF text. Scanned pages require OCR; export searchable text and retry.');
  } else if (extension === '.docx') {
    const { default: mammoth } = await optionalModule('mammoth', () => import('mammoth'));
    const result = await mammoth.convertToHtml({ buffer }, {
      externalFileAccess: false, includeEmbeddedStyleMap: false,
      convertImage: mammoth.images.imgElement(async () => ({ src: '' })),
    });
    const errors = result.messages.filter((message) => message.type === 'error');
    if (errors.length) throw new Error(errors.map((message) => message.message).join('; '));
    body = result.value;
    warnings = result.messages.map((message) => message.message);
  } else body = decodeText(buffer);
  if (!body.trim()) throw new Error('No readable text in this file; export a document containing text and retry.');
  if (Buffer.byteLength(body) > MAX_TEXT_BYTES) throw new Error('Extracted text exceeds 8 MiB; split the document and retry.');
  const url = pathToFileURL(file).href;
  return {
    item: { id: createHash('sha256').update(url).digest('hex'), url,
      title: relative(root, file), body, format, lastUpdated: info.mtime.toISOString() },
    warnings,
  };
}

/**
 * Reads the folder one file at a time and hands each document to the shared
 * upload pipeline of upload.js: batches, a fingerprint pre-check on a rerun,
 * and `/check` recovery of answers lost to a timeout or a broken connection.
 * A refused upload token or an app that stops answering ends the run.
 */
export async function uploadFolder({
  directory, source, sourceTitle = source, base, token, timeoutMs = 120_000, batchSize = 20, concurrency = 2,
  onProgress = (_completed, _total, _counts) => {},
}, log = console.log) {
  const root = await realpath(directory);
  if (!(await stat(root)).isDirectory()) throw new Error('Pass a folder, not a file.');
  const target = await ensureSource({ base, source, title: sourceTitle, token, timeoutMs }, log);
  base = target.base;
  const capabilities = target.upload;
  log(`Scanning ${root}...`);
  const files = [];
  for await (const entry of folderFiles(root)) files.push(entry);
  const counts = { new: 0, updated: 0, skipped: 0, failed: 0 };
  const run = { base, source, token, timeoutMs,
    metrics: { requests: 0, bytes: 0, retries: 0, queueMs: 0 } };
  let completed = 0, supported = 0, inFlight = 0;
  const done = () => onProgress(++completed, files.length, counts);
  const canVerify = capabilities?.fingerprintVersion === 1;
  const slots = Number.isInteger(capabilities?.embedConcurrency) && capabilities.embedConcurrency > 0
    ? capabilities.embedConcurrency : concurrency;
  const { uploader, state } = uploadPipeline({
    run, canVerify, checking: canVerify && target.pages > 0, sourcePages: target.pages,
    concurrency: Math.max(1, Math.min(concurrency, slots)),
    uploadSize: Math.min(batchSize, capabilities?.maxItems ?? 1000),
    uploadBytes: Math.min(1024 * 1024, capabilities?.maxBytes ?? 1024 * 1024),
    stopOnAuth: true,
    record: ({ where }, outcome) => {
      if (outcome.interrupted || outcome.notSent) { if (outcome.inFlight) inFlight++; return; }
      const status = outcome.status === 'recovered' ? 'updated'
        : ['new', 'updated', 'skipped'].includes(outcome.status) ? outcome.status : 'failed';
      counts[status]++;
      log(status === 'failed' ? `failed ${where}: ${outcome.reason ?? 'unexpected API outcome'}` : `${status} ${where}`);
      done();
    },
  });
  onProgress(completed, files.length, counts);
  for (const { file, error } of files) {
    if (interruption().interrupted || state.unreachable || state.authFailed) break;
    const name = relative(root, file) || '.';
    if (!error && !FORMATS.has(extname(file).toLowerCase())) {
      counts.skipped++;
      log(`skipped ${name}: unsupported file type${extname(file).toLowerCase() === '.doc' ? '; export as .docx first' : ''}`);
      done();
      continue;
    }
    supported++;
    let document;
    try {
      if (error) throw error;
      document = await readDocument(file, root);
    } catch (failure) {
      counts.failed++;
      log(`failed ${name}: ${describeNetworkError(failure)}`);
      done();
      continue;
    }
    for (const warning of document.warnings) log(`warning ${name}: ${warning}`);
    await uploader.add({ item: document.item, where: name });
  }
  await uploader.finish();
  if (state.authFailed) {
    throw new Error(`The app refused the upload (${state.authFailed}). Check SITEMIND_ACCESS_TOKEN, then rerun to resume.`);
  }
  if (state.unreachable) log(`App unreachable at ${base}. Stopping; failed items may already be stored. Rerun to resume.`);
  if (!supported && !interruption().interrupted) log('No supported documents found. Use TXT, Markdown, HTML, searchable PDF or DOCX.');
  return { ...counts, total: files.length, notSent: files.length - completed - inFlight, empty: supported === 0,
    ...(inFlight ? { inFlight } : {}) };
}

const apiDefault = () => process.env.SITEMIND_URL ?? 'http://127.0.0.1:4173';

function folderProblem(path) {
  let info;
  try { info = statSync(resolve(expandHome(path))); } catch { return `Cannot read folder ${path}.`; }
  return info.isDirectory() ? undefined : `${path} is not a folder.`;
}

/** Flags beat the saved record of the source, which beats the defaults. */
export function folderSettings(values, positionals, saved = {}, env = process.env) {
  if (positionals.length > 1) throw new Error(`Give one folder path.\n\n${USAGE}`);
  const source = values.source?.trim();
  if (!source) throw new Error(`Pass --source with a permanent source ID, or run without arguments to be asked.\n\n${USAGE}`);
  const folder = positionals[0] ?? saved.folder;
  if (!folder) {
    throw new Error(`No saved folder for source "${source}" in ${RUNS_FILE}. ` +
      'Pass the folder path after --source, or run without arguments to be asked.');
  }
  const timeout = values.timeout ?? saved.timeout;
  const timeoutMs = timeout === undefined ? Number(env.SITEMIND_TIMEOUT_MS ?? 120_000) : Number(timeout) * 1000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw new Error('--timeout must be positive seconds; SITEMIND_TIMEOUT_MS must be positive milliseconds.');
  }
  return { source, title: values.title ?? saved.title ?? source, folder: resolve(expandHome(folder)),
    ...(timeout === undefined ? {} : { timeout: Number(timeout) }), timeoutMs };
}

async function askFolder(runs, ask) {
  const known = Object.keys(runs.sources);
  console.log(`Answers are saved per source in ${RUNS_FILE}; next time run: node scripts/upload-folder.js --source <id>`);
  if (known.length) console.log(`Saved sources: ${known.join(', ')}`);
  const saved = (answers) => savedRun(runs.sources, answers.source);
  const answers = await askSettings([
    { key: 'api', text: 'URL', fallback: runs.url ?? apiDefault(),
      check: (url) => { try { normalizeBase(url); } catch (error) { return error.message; } } },
    { key: 'source', text: 'Source ID', fallback: known.length === 1 ? known[0] : '',
      check: sourceIdProblem },
    { key: 'title', text: 'Title', fallback: (a) => saved(a).title ?? a.source },
    { key: 'folder', text: 'Folder path', fallback: (a) => saved(a).folder, check: folderProblem },
  ], ask);
  return { values: { source: answers.source, title: answers.title, url: answers.api }, positionals: [answers.folder] };
}

async function main() {
  loadDotEnv();
  const argv = process.argv.slice(2);
  let { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { source: { type: 'string' }, title: { type: 'string' }, url: { type: 'string' },
      timeout: { type: 'string' }, help: { type: 'boolean', short: 'h' } },
  });
  if (values.help) { console.log(USAGE); return; }
  const runs = readRuns(RUNS_FILE);
  if (!argv.length) ({ values, positionals } = await withPrompt(USAGE, (ask) => askFolder(runs, ask)));
  const settings = folderSettings(values, positionals, savedRun(runs.sources, values.source?.trim() ?? ''));
  const url = values.url === undefined ? undefined : normalizeBase(values.url);
  const base = url ?? normalizeBase(runs.url ?? apiDefault());
  // After the prompts: a signal ends a prompt the ordinary way.
  onSignals();
  const startedAt = new Date();
  const started = performance.now();
  const bar = progress(false);
  let result, failure;
  try {
    result = await uploadFolder({ directory: settings.folder, source: settings.source,
      sourceTitle: settings.title, base,
      token: process.env.SITEMIND_ACCESS_TOKEN, timeoutMs: settings.timeoutMs,
      onProgress: (done, total, counts) => bar.update(done, total, counts) },
    (line) => bar.log(line));
  } catch (error) {
    failure = error;
  } finally { bar.finish(); }
  const { source: _source, timeoutMs: _timeoutMs, ...kept } = settings;
  const { interrupted, code } = interruption();
  const failed = failure || result.failed || result.notSent || result.empty;
  try {
    await saveRun(RUNS_FILE, settings.source, {
      ...kept,
      lastRun: {
        startedAt: startedAt.toISOString(),
        finishedAt: new Date().toISOString(),
        durationMs: Math.round(performance.now() - started),
        status: interrupted ? 'interrupted' : failed ? 'failed' : 'completed',
        ...(result ? { new: result.new, updated: result.updated, skipped: result.skipped,
          failed: result.failed, notSent: result.notSent, total: result.total } : {}),
      },
    }, url);
  } catch (error) {
    if (failure) console.error(describeNetworkError(failure));
    throw error;
  }
  if (failure && !interrupted) throw failure;
  if (!result) {
    console.log('Interrupted before uploading. Rerun the same command to resume.');
    process.exitCode = code;
    return;
  }
  console.log(`${interrupted ? 'Interrupted: ' : ''}${result.new} new, ${result.updated} updated, ` +
    `${result.skipped} skipped, ${result.failed} failed, ${result.notSent} not sent.`);
  if (interrupted) {
    const handled = result.new + result.updated + result.skipped + result.failed;
    console.log(interruptLine({ handled, inFlight: result.inFlight ?? 0, notSent: result.notSent, total: result.total }));
    process.exitCode = code;
  } else if (failed) process.exitCode = 1;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(describeNetworkError(error));
    process.exitCode = 1;
  });
}
