import '../scripts/isolate-fixture-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { authConfigFromEnv } from '../src/auth-config.js';

test('Keycloak test realm contains an enabled Alice account', () => {
  const realm = JSON.parse(readFileSync('keycloak/sitemind-realm.json', 'utf8'));
  const alice = realm.users.find((item: { username: string }) => item.username === 'alice');
  assert.equal(alice.enabled, true);
  assert.ok(alice.credentials.some((credential: { type: string; value: string; temporary: boolean }) =>
    credential.type === 'password' && credential.value === 'alice' && credential.temporary === false));
  // Keycloak's default user profile requires these; without them the first
  // login stops at an "update your account" form.
  assert.ok(alice.email && alice.firstName && alice.lastName && alice.emailVerified);
  assert.ok(!alice.requiredActions?.length);
});

test('host-gateway sits only in the Linux override, where Podman cannot refuse it', () => {
  // `podman-compose up` failed on a Mac: "unable to replace host-gateway ...
  // host containers internal IP address is empty". Podman and Docker Desktop
  // resolve host.docker.internal themselves; only Docker Engine on Linux needs it.
  for (const file of ['compose.yaml', 'compose.keycloak.yaml', 'compose.ca.yaml']) {
    assert.doesNotMatch(readFileSync(file, 'utf8'), /host-gateway/, file);
  }
  assert.match(readFileSync('compose.linux.yaml', 'utf8'), /^\s*- "host\.docker\.internal:host-gateway"$/m);
});

test('Compose configurations and the Keycloak test realm agree', (t) => {
  const docker = spawnSync('docker', ['compose', 'version'], { encoding: 'utf8' });
  const standalone = docker.status === 0 ? undefined : spawnSync('docker-compose', ['version'], { encoding: 'utf8' });
  if (docker.status !== 0 && standalone?.status !== 0) {
    t.skip('Docker Compose is unavailable');
    return;
  }
  const config = (files: string[], env: NodeJS.ProcessEnv = {}) => {
    // `--env-file /dev/null`: otherwise Compose reads the developer's own .env,
    // and a KEYCLOAK_ENABLED=true in there decides what this test sees.
    const args = ['--env-file', '/dev/null', ...files.flatMap((file) => ['-f', file]), 'config', '--format', 'json'];
    const options = { encoding: 'utf8' as const, env: { ...process.env, ...env } };
    const result = docker.status === 0
      ? spawnSync('docker', ['compose', ...args], options)
      : spawnSync('docker-compose', args, options);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const plain = config(['compose.yaml']);
  assert.equal(authConfigFromEnv(plain.services.sitemind.environment), null);
  const partial = config(['compose.yaml'], { KEYCLOAK_ISSUER_URL: 'https://kc.example/realms/org' });
  assert.throws(() => authConfigFromEnv(partial.services.sitemind.environment), /KEYCLOAK_ENABLED is not/);
  assert.equal(plain.services.keycloak, undefined);
  // The models are passed only when set: a Compose default would override
  // sitemind.config.json, and an empty value would mean "discover the model".
  assert.equal(plain.services.sitemind.environment.SITEMIND_CHAT_MODEL ?? undefined, undefined);
  assert.equal(plain.services.sitemind.environment.SITEMIND_EMBED_MODEL ?? undefined, undefined);
  const models = config(['compose.yaml'], { SITEMIND_CHAT_MODEL: 'qwen3:8b', SITEMIND_EMBED_MODEL: 'nomic' })
    .services.sitemind.environment;
  assert.equal(models.SITEMIND_CHAT_MODEL, 'qwen3:8b');
  assert.equal(models.SITEMIND_EMBED_MODEL, 'nomic');
  // An external Keycloak is configured from .env, without the bundled one.
  const external = config(['compose.yaml'], {
    KEYCLOAK_ENABLED: 'true', KEYCLOAK_ISSUER_URL: 'https://kc.example/realms/org',
    KEYCLOAK_CLIENT_ID: 'sm', KEYCLOAK_CLIENT_SECRET: 's', KEYCLOAK_REDIRECT_URI: 'https://sm.example/auth/callback',
    SITEMIND_AUTH_SESSION_SECRET: 'x'.repeat(32),
  }).services.sitemind.environment;
  assert.equal(external.KEYCLOAK_ENABLED, 'true');
  assert.equal(external.KEYCLOAK_ISSUER_URL, 'https://kc.example/realms/org');
  assert.equal(external.KEYCLOAK_CLIENT_ID, 'sm');
  assert.equal(external.KEYCLOAK_CLIENT_SECRET, 's');
  assert.equal(external.KEYCLOAK_REDIRECT_URI, 'https://sm.example/auth/callback');
  assert.equal(external.SITEMIND_AUTH_SESSION_SECRET, 'x'.repeat(32));

  for (const files of [['compose.yaml'], ['compose.yaml', 'compose.keycloak.yaml']]) {
    const local = config(files, { SITEMIND_DATA_DIR: './data' }).services.sitemind;
    assert.ok(local.volumes.some((volume: { type: string; source: string; target: string }) =>
      volume.type === 'bind' && volume.source === resolve('data') && volume.target === '/data'));
    assert.equal(local.environment.SITEMIND_DB_PATH, '/data/index.db');
    const named = config(files, { SITEMIND_DATA_DIR: 'sitemind-data' }).services.sitemind;
    assert.ok(named.volumes.some((volume: { type: string; source: string; target: string }) =>
      volume.type === 'volume' && volume.source === 'sitemind-data' && volume.target === '/data'));
  }
  const secured = config(['compose.yaml', 'compose.keycloak.yaml']);
  const app = secured.services.sitemind;
  const keycloak = secured.services.keycloak;
  assert.equal(app.environment.KEYCLOAK_ENABLED, 'true');
  assert.equal(keycloak.network_mode, 'service:sitemind');
  const realm = JSON.parse(readFileSync('keycloak/sitemind-realm.json', 'utf8'));
  const client = realm.clients.find((item: { clientId: string }) => item.clientId === app.environment.KEYCLOAK_CLIENT_ID);
  assert.equal(app.environment.KEYCLOAK_ISSUER_URL, `http://127.0.0.1:8080/realms/${realm.realm}`);
  assert.equal(client.secret, app.environment.KEYCLOAK_CLIENT_SECRET);
  assert.ok(client.redirectUris.includes(app.environment.KEYCLOAK_REDIRECT_URI));
  assert.equal(client.attributes['pkce.code.challenge.method'], 'S256');
  assert.equal(keycloak.environment.KC_BOOTSTRAP_ADMIN_USERNAME, 'admin');
  assert.equal(keycloak.environment.KC_BOOTSTRAP_ADMIN_PASSWORD, 'admin');
  const moved = config(['compose.yaml', 'compose.keycloak.yaml'], { KEYCLOAK_PORT: '18080' }).services;
  assert.equal(moved.keycloak.environment.KC_HTTP_PORT, '18080');
  assert.equal(moved.sitemind.environment.KEYCLOAK_ISSUER_URL, 'http://127.0.0.1:18080/realms/sitemind');
  assert.ok(moved.sitemind.ports.some((p: { published: string; target: number }) => p.published === '18080' && p.target === 18080));
  assert.ok(moved.keycloak.volumes.some((v: { source: string; target: string }) =>
    v.source === 'keycloak-data' && v.target === '/opt/keycloak/data/h2'));
  const withCa = config(['compose.yaml', 'compose.keycloak.yaml', 'compose.ca.yaml']);
  assert.ok(withCa.services.sitemind.build.secrets.some((secret: { source: string }) => secret.source === 'npm_ca'));
  assert.ok(withCa.secrets.npm_ca.file.endsWith('/ca-bundle.pem'));
  assert.equal(withCa.services.sitemind.environment.NODE_TLS_REJECT_UNAUTHORIZED, undefined);
});

test('start.sh --build runs with and without a CA bundle', () => {
  // macOS ships bash 3.2, where an empty array is unbound under `set -u`.
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-start-'));
  try {
    copyFileSync('start.sh', join(dir, 'start.sh'));
    const log = join(dir, 'podman.log');
    writeFileSync(join(dir, 'podman'), `#!/bin/sh\necho "$*" >> '${log}'\n`);
    chmodSync(join(dir, 'podman'), 0o755);
    const run = () => {
      writeFileSync(log, '');
      const result = spawnSync('/bin/bash', [join(dir, 'start.sh'), '--build'], {
        encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
      });
      assert.equal(result.status, 0, result.stderr);
      return readFileSync(log, 'utf8').split('\n')[0];
    };
    assert.equal(run(), 'build -t localhost/sitemind:local .');
    writeFileSync(join(dir, 'ca-bundle.pem'), '');
    assert.equal(run(), 'build --secret id=npm_ca,src=ca-bundle.pem -t localhost/sitemind:local .');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
