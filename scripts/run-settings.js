// Per-source settings and latest-run statistics for the standalone upload
// scripts, kept in a JSON file in the current directory (`.crawl.json`,
// `.upload-folder.json`). Plain JavaScript without imports from `src/`, like
// the scripts that use it. Tokens never go in here: they stay in .env.
import { randomUUID } from 'node:crypto';
import { closeSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { setTimeout as wait } from 'node:timers/promises';

/**
 * `{ url, sources }`: the default SiteMind address for every source, and per
 * source its settings plus latest run. A file from before the default address
 * existed held the sources at the top level; that is read as `sources`.
 */
export function readRuns(file) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return { sources: {} };
    throw error;
  }
  const invalid = () => new Error(`Invalid run settings in ${file}; repair or move the file before retrying.`);
  let runs;
  try { runs = JSON.parse(text); } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw invalid();
  }
  const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  if (!isObject(runs)) throw invalid();
  if (!Object.hasOwn(runs, 'sources')) return { sources: runs };
  if (!isObject(runs.sources) || (runs.url !== undefined && typeof runs.url !== 'string')) throw invalid();
  return { ...(runs.url ? { url: runs.url } : {}), sources: runs.sources };
}

/**
 * Replaces one source's record, and the default address when `url` is given;
 * a lock keeps concurrent runs from losing each other's.
 * @param {string} file
 * @param {string} source
 * @param {object} record
 * @param {string} [url]
 */
export async function saveRun(file, source, record, url) {
  const lock = `${file}.lock`;
  const temporary = `${file}.${randomUUID()}.tmp`;
  const deadline = Date.now() + 5000;
  let descriptor;
  while (descriptor === undefined) {
    try { descriptor = openSync(lock, 'wx', 0o600); } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (Date.now() >= deadline) {
        throw new Error(`Run settings are locked by ${lock}; retry after the other run finishes. ` +
          'Remove the lock only if no other run is writing.');
      }
      await wait(25);
    }
  }
  try {
    const old = readRuns(file);
    const next = url ?? old.url;
    const runs = { ...(next ? { url: next } : {}), sources: { ...old.sources, [source]: record } };
    writeFileSync(temporary, `${JSON.stringify(runs, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    renameSync(temporary, file);
  } finally {
    closeSync(descriptor);
    try { rmSync(temporary, { force: true }); } finally { rmSync(lock, { force: true }); }
  }
}

/** The saved record of a source, or `{}`; never a prototype key. */
export function savedRun(runs, source) {
  const record = Object.hasOwn(runs, source) ? runs[source] : undefined;
  return record && typeof record === 'object' && !Array.isArray(record) ? record : {};
}

/**
 * Why `id` cannot be a source ID, or undefined when it can. The app's rule
 * (letters, digits, `.`, `_`, `-`; not `.` or `..`; at most 128 characters),
 * so a prompt refuses a bad ID before a whole run is set up behind it.
 */
export function sourceIdProblem(id) {
  if (!/^[A-Za-z0-9._-]+$/.test(id)) return 'A source ID uses only letters, digits, ".", "_" and "-".';
  if (id === '.' || id === '..') return 'A source ID cannot be "." or "..".';
  if (id.length > 128) return 'A source ID is at most 128 characters.';
  return undefined;
}

/** A prompt answer is not shell-expanded, so `~/notes` has to be done here. */
export function expandHome(path) {
  if (path === '~') return homedir();
  return path.startsWith('~/') ? join(homedir(), path.slice(2)) : path;
}

/**
 * Asks each question in turn. `fallback` may depend on earlier answers (the
 * saved record of the chosen source); `check` returns a problem or nothing,
 * and the question repeats until the answer passes.
 */
export async function askSettings(questions, ask, log = console.log) {
  const answers = {};
  for (const question of questions) {
    const fallback = String((typeof question.fallback === 'function' ? question.fallback(answers) : question.fallback) ?? '');
    for (;;) {
      const answer = (await ask(question.text, fallback)).trim() || fallback;
      const problem = answer ? question.check?.(answer, answers) : 'An answer is required.';
      if (!problem) {
        answers[question.key] = answer;
        break;
      }
      log(problem);
    }
  }
  return answers;
}

/** Never ask without a terminal: a cron job would wait on the prompt forever. */
export async function withPrompt(usage, run) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error(`No terminal to ask the settings; pass them as arguments.\n\n${usage}`);
  }
  const controller = new AbortController();
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  rl.on('SIGINT', () => controller.abort());
  rl.on('close', () => controller.abort());
  const ask = async (text, fallback) => {
    try {
      return await rl.question(`${text}${fallback ? ` [${fallback}]` : ''}: `, { signal: controller.signal });
    } catch (error) {
      if (error.name !== 'AbortError') throw error;
      throw new Error('Cancelled; nothing was saved.');
    }
  };
  try {
    return await run(ask);
  } finally {
    rl.close();
  }
}
