// First-time setup: writes .env for `npm start`, Docker Compose and the scripts.
// Plain JavaScript without dependencies, like the other client scripts.
import { randomBytes } from 'node:crypto';
import { closeSync, constants, fchmodSync, openSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { parseEnv } from 'node:util';
import { fileURLToPath } from 'node:url';

/** Where each way of running reaches a model server on this machine. */
export const LOCAL_MODEL_HOST = {
  compose: 'http://host.docker.internal:11434',
  node: 'http://127.0.0.1:11434',
};

export function normalizeModelHost(value) {
  const input = value.trim();
  if (!input || /[\s#'"\\$`]/.test(input)) {
    throw new Error('Enter an IP address, hostname or HTTP(S) URL without whitespace.');
  }
  const explicitProtocol = input.includes('://');
  const url = new URL(explicitProtocol ? input : `http://${input}`);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Use an HTTP(S) model URL without credentials, a query or a fragment.');
  }
  if (!explicitProtocol && !/:\d+(?:\/|$)/.test(input)) url.port = '11434';
  return url.toString().replace(/\/+$/, '');
}

export function runMode(value) {
  const answer = value.trim().toLowerCase();
  if (['compose', 'c', 'docker', 'podman'].includes(answer)) return 'compose';
  if (['node', 'n', 'npm'].includes(answer)) return 'node';
  throw new Error('Answer compose or node.');
}

const ACTIVE = /^[ \t]*(?:export[ \t]+)?([A-Z][A-Z0-9_]*)[ \t]*=/;
const COMMENTED = /^[ \t]*#[ \t]*(?:export[ \t]+)?([A-Z][A-Z0-9_]*)[ \t]*=/;

/**
 * Sets `values` in an .env text. An active line is replaced and its
 * duplicates dropped; without one, the first commented-out `# KEY=` line
 * (as in .env.example) becomes the value, so it stays next to its
 * explanation; otherwise it is appended. Every other line is left alone.
 */
export function updateEnvironment(text, values) {
  const newline = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  const wanted = (pattern, line) => {
    const key = line.match(pattern)?.[1];
    return key && Object.hasOwn(values, key) ? key : undefined;
  };
  const active = new Set(lines.map((line) => wanted(ACTIVE, line)).filter(Boolean));
  const seen = new Set();
  const out = [];
  for (const line of lines) {
    const key = wanted(ACTIVE, line);
    if (key) {
      if (!seen.has(key)) out.push(`${key}=${values[key]}`);
      seen.add(key);
      continue;
    }
    const commented = wanted(COMMENTED, line);
    if (commented && !active.has(commented) && !seen.has(commented)) {
      seen.add(commented);
      out.push(`${commented}=${values[commented]}`);
      continue;
    }
    out.push(line);
  }
  for (const [key, value] of Object.entries(values)) {
    if (!seen.has(key)) out.push(`${key}=${value}`);
  }
  return `${out.join(newline)}${newline}`;
}

function readText(path) {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  }
}

async function main() {
  const current = readText('.env');
  const original = current ?? readText('.env.example') ?? '';
  const existing = parseEnv(current ?? '');
  const readline = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const answers = readline[Symbol.asyncIterator]();
  async function ask(label, fallback, parse) {
    for (;;) {
      process.stdout.write(`${label} [${fallback}]: `);
      const answer = await answers.next();
      if (answer.done) throw new Error('No answer received. The .env file was not changed.');
      try {
        return parse(answer.value.trim() || fallback);
      } catch (error) {
        console.error(error.message);
      }
    }
  }
  try {
    console.log(current === undefined ? 'Creating .env from .env.example.' : 'Updating .env; other settings are kept.');
    const savedChat = existing.SITEMIND_CHAT_HOST;
    const guess = !savedChat || savedChat.includes('host.docker.internal') ? 'compose' : 'node';
    const mode = await ask('Run SiteMind with Docker Compose or Node (compose/node)', guess, runMode);
    console.log(mode === 'compose'
      ? 'Model servers as the container reaches them: host.docker.internal is this machine, localhost is not.'
      : 'Model servers as this machine reaches them.');
    console.log('A bare IP gets Ollama\'s port 11434; include :port for other servers.');
    const chat = await ask('LLM IP or URL', savedChat || LOCAL_MODEL_HOST[mode], normalizeModelHost);
    const embed = await ask('Embedding IP or URL', existing.SITEMIND_EMBED_HOST || chat, normalizeModelHost);
    const values = { SITEMIND_CHAT_HOST: chat, SITEMIND_EMBED_HOST: embed };
    const newToken = !existing.SITEMIND_ACCESS_TOKEN?.trim();
    if (newToken) values.SITEMIND_ACCESS_TOKEN = randomBytes(32).toString('hex');
    let fd;
    try {
      fd = openSync('.env', constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o600);
    } catch (error) {
      if (error?.code === 'ELOOP') throw new Error('Refusing to write .env: it is a symbolic link.');
      throw error;
    }
    try {
      writeFileSync(fd, updateEnvironment(original, values));
      // `mode` only applies when the file is created; an existing .env keeps its own.
      fchmodSync(fd, 0o600);
    } finally {
      closeSync(fd);
    }
    console.log('Saved the model servers in .env.');
    if (newToken) console.log('Generated SITEMIND_ACCESS_TOKEN (enables uploads); the scripts read it from .env.');
    console.log('Models: mistral-small:24b and bge-m3, unless SITEMIND_CHAT_MODEL / SITEMIND_EMBED_MODEL in .env say otherwise.');
    console.log(mode === 'compose' ? 'Start with: docker compose up --build' : 'Start with: npm ci && npm start');
  } finally {
    readline.close();
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
