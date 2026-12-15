#!/usr/bin/env node
// End-to-end check of the Compose stack: builds the images, starts the stack
// once without and once with the bundled Keycloak, runs
// tests/e2e/compose.e2e.mjs against each, and removes the containers and
// volumes again. Needs Docker (or Podman with CONTAINER_ENGINE=podman) and
// free ports 4173 and KEYCLOAK_PORT (8080). No model server is needed: the
// checks cover startup, health and the login flow, not answers.
//
// The stack runs as its own Compose project with an empty env file, so a
// developer's .env, data directory and running stack are never touched.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { connect } from 'node:net';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const engine = process.env.CONTAINER_ENGINE || 'docker';
const keycloakPort = process.env.KEYCLOAK_PORT || '8080';
const project = 'sitemind-e2e';
const startupMs = 240_000;

// Operator settings must not leak into the stack under test: compose.yaml
// passes several of them through from the shell.
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !/^(SITEMIND_|KEYCLOAK_|JIRA_|OLLAMA_HOST$|DOCKER_HOST$)/.test(key) || key === 'KEYCLOAK_PORT'));
if (engine === 'docker' && process.env.DOCKER_HOST) env.DOCKER_HOST = process.env.DOCKER_HOST;

function composeFiles(mode) {
  const files = ['compose.yaml'];
  if (mode === 'keycloak') files.push('compose.keycloak.yaml');
  // Podman's Compose provider does not pass build secrets; see start.sh.
  if (engine === 'docker' && existsSync(new URL('../ca-bundle.pem', import.meta.url))) files.push('compose.ca.yaml');
  return files.flatMap((file) => ['-f', file]);
}

function compose(mode, args, options = {}) {
  const result = spawnSync(engine, ['compose', '-p', project, '--env-file', '/dev/null', ...composeFiles(mode), ...args], {
    cwd: root, env, stdio: options.quiet ? 'pipe' : 'inherit', encoding: 'utf8',
  });
  if (result.error) throw new Error(`${engine} compose could not run: ${result.error.message}`);
  return result.status === 0;
}

function portInUse(port) {
  return new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port: Number(port) });
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', () => resolve(false));
  });
}

async function waitFor(url, label) {
  const deadline = Date.now() + startupMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(3000) });
      if (response.ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`${label} did not come up within ${startupMs / 1000} s (${url}).`);
}

async function run(mode) {
  console.log(`\n== Compose stack, ${mode} ==`);
  try {
    if (!compose(mode, ['up', '-d', '--build'])) throw new Error(`${engine} compose up failed.`);
    await waitFor('http://127.0.0.1:4173/api/health', 'SiteMind');
    if (mode === 'keycloak') {
      await waitFor(`http://127.0.0.1:${keycloakPort}/realms/sitemind/.well-known/openid-configuration`, 'Keycloak');
    }
    const test = spawnSync(process.execPath, ['--test', 'tests/e2e/compose.e2e.mjs'], {
      cwd: root, stdio: 'inherit', env: { ...env, SITEMIND_COMPOSE_MODE: mode, KEYCLOAK_PORT: keycloakPort },
    });
    return test.status === 0;
  } catch (error) {
    console.error(error.message);
    compose(mode, ['logs', '--tail', '40']);
    return false;
  } finally {
    compose(mode, ['down', '-v', '--remove-orphans'], { quiet: true });
  }
}

for (const port of ['4173', keycloakPort]) {
  if (await portInUse(port)) {
    console.error(`Port ${port} is in use. Stop whatever runs there (a running SiteMind stack?) and try again.`);
    process.exit(1);
  }
}

let ok = true;
for (const mode of ['plain', 'keycloak']) ok = (await run(mode)) && ok;
console.log(ok ? '\nEnd-to-end: passed.' : '\nEnd-to-end: FAILED.');
process.exit(ok ? 0 : 1);
