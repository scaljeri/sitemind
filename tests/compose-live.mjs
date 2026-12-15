import { test } from 'node:test';
import assert from 'node:assert/strict';

const site = 'http://127.0.0.1:4173';
const keycloakPort = process.env.KEYCLOAK_PORT || '8080';
const mode = process.env.SITEMIND_COMPOSE_MODE;

test('running Compose stack', async () => {
  assert.ok(mode === 'plain' || mode === 'keycloak', 'Set SITEMIND_COMPOSE_MODE to plain or keycloak.');
  const cookies = new Map();
  async function request(url, options = {}) {
    const target = new URL(url, site);
    assert.equal(target.hostname, '127.0.0.1');
    assert.ok(target.port === '4173' || target.port === keycloakPort);
    const headers = new Headers(options.headers);
    const applicable = [...cookies.values()]
      .filter((entry) => target.pathname === entry.path || target.pathname.startsWith(entry.path.endsWith('/') ? entry.path : `${entry.path}/`))
      .map((entry) => `${entry.name}=${entry.value}`);
    if (applicable.length) headers.set('cookie', applicable.join('; '));
    const response = await fetch(target, { ...options, headers, redirect: 'manual', signal: AbortSignal.timeout(10_000) });
    for (const raw of response.headers.getSetCookie()) {
      const [pair, ...attributes] = raw.split(';');
      const equals = pair.indexOf('=');
      const name = pair.slice(0, equals);
      const value = pair.slice(equals + 1);
      const path = attributes.map((part) => part.trim()).find((part) => part.toLowerCase().startsWith('path='))?.slice(5) ?? '/';
      const key = `${name}:${path}`;
      if (attributes.some((part) => part.trim().toLowerCase() === 'max-age=0')) cookies.delete(key);
      else cookies.set(key, { name, value, path });
    }
    return response;
  }
  async function follow(response) {
    for (let count = 0; count < 10 && response.status >= 300 && response.status < 400; count++) {
      const location = response.headers.get('location');
      assert.ok(location, 'Redirect must include a location.');
      response = await request(new URL(location, response.url));
    }
    return response;
  }

  assert.equal((await request('/api/health')).status, 200);
  const home = await request('/');
  if (mode === 'plain') {
    assert.equal(home.status, 200);
    assert.equal((await request('/api/config')).status, 200);
    return;
  }

  assert.equal(home.status, 302);
  assert.equal((await request('/api/config')).status, 401);
  const login = await follow(home);
  assert.equal(login.status, 200);
  assert.equal(new URL(login.url).port, keycloakPort);
  const html = await login.text();
  const form = html.match(/<form\b[^>]*\bid="kc-form-login"[^>]*>/i)?.[0];
  assert.ok(form, 'Keycloak login form was not found.');
  const action = form.match(/\baction="([^"]+)"/i)?.[1]?.replaceAll('&amp;', '&');
  assert.ok(action, 'Keycloak login form has no action.');
  const authenticated = await follow(await request(new URL(action, login.url), {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ username: 'alice', password: 'alice', credentialId: '' }),
  }));
  assert.equal(new URL(authenticated.url).origin, site);
  assert.equal(authenticated.status, 200);
  assert.equal((await request('/api/config')).status, 200);
  assert.equal((await request('/auth/logout', { method: 'POST', headers: { origin: site } })).status, 303);
  assert.equal((await request('/api/config')).status, 401);
});
