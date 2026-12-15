import { test } from 'node:test';
import assert from 'node:assert/strict';
import { authConfigFromEnv } from '../src/auth-config.js';
import { onOtherLoopbackHost, safeReturnTo, sameOriginPost } from '../src/auth.js';

test('Keycloak authentication configuration', async (t) => {
  await t.test('authentication is disabled by default', () => {
    assert.equal(authConfigFromEnv({}), null);
    assert.equal(authConfigFromEnv({ KEYCLOAK_ENABLED: 'false' }), null);
  });

  await t.test('an old SITEMIND_ name is refused and names its successor', () => {
    // Ignored, SITEMIND_AUTH_ENABLED=true would silently leave the site open.
    assert.throws(() => authConfigFromEnv({ SITEMIND_AUTH_ENABLED: 'true' }), /called KEYCLOAK_ENABLED now/);
    assert.throws(() => authConfigFromEnv({ SITEMIND_OIDC_CLIENT_SECRET: 's' }), /called KEYCLOAK_CLIENT_SECRET now/);
  });

  await t.test('enabled authentication requires complete OIDC settings', () => {
    assert.throws(
      () => authConfigFromEnv({ KEYCLOAK_ENABLED: 'true' }),
      /KEYCLOAK_ISSUER_URL/,
    );
    assert.throws(
      () => authConfigFromEnv({
        KEYCLOAK_ENABLED: 'true',
        KEYCLOAK_ISSUER_URL: 'https://keycloak.example/realms/site',
        KEYCLOAK_CLIENT_ID: 'sitemind',
        KEYCLOAK_CLIENT_SECRET: 'client-secret',
        KEYCLOAK_REDIRECT_URI: 'https://site.example/auth/callback',
      }),
      /SITEMIND_AUTH_SESSION_SECRET/,
    );
  });

  await t.test('enabled authentication returns validated OIDC settings', () => {
    assert.deepEqual(authConfigFromEnv({
      KEYCLOAK_ENABLED: 'true',
      KEYCLOAK_ISSUER_URL: 'https://keycloak.example/realms/site',
      KEYCLOAK_CLIENT_ID: 'sitemind',
      KEYCLOAK_CLIENT_SECRET: 'client-secret',
      KEYCLOAK_REDIRECT_URI: 'https://site.example/auth/callback',
      SITEMIND_AUTH_SESSION_SECRET: 'a'.repeat(32),
    }), {
      issuerUrl: 'https://keycloak.example/realms/site',
      clientId: 'sitemind',
      clientSecret: 'client-secret',
      redirectUri: 'https://site.example/auth/callback',
      sessionSecret: 'a'.repeat(32),
      secureCookies: true,
      requiredRoles: [],
      sourceRoles: {},
    });
  });

  await t.test('invalid enable flags and unsafe production callback settings fail closed', () => {
    assert.throws(() => authConfigFromEnv({ KEYCLOAK_ENABLED: 'yes' }), /true or false/);
    assert.throws(() => authConfigFromEnv({
      KEYCLOAK_ENABLED: 'true',
      KEYCLOAK_ISSUER_URL: 'http://keycloak.example/realms/site',
      KEYCLOAK_CLIENT_ID: 'sitemind',
      KEYCLOAK_CLIENT_SECRET: 'client-secret',
      KEYCLOAK_REDIRECT_URI: 'http://site.example/auth/callback',
      SITEMIND_AUTH_SESSION_SECRET: 'a'.repeat(32),
    }), /HTTPS/);
    assert.throws(() => authConfigFromEnv({
      KEYCLOAK_ENABLED: 'true',
      KEYCLOAK_ISSUER_URL: 'https://keycloak.example/realms/site',
      KEYCLOAK_CLIENT_ID: 'sitemind',
      KEYCLOAK_CLIENT_SECRET: 'client-secret',
      KEYCLOAK_REDIRECT_URI: 'https://site.example/other',
      SITEMIND_AUTH_SESSION_SECRET: 'a'.repeat(32),
    }), /\/auth\/callback/);
    assert.throws(() => authConfigFromEnv({
      KEYCLOAK_ENABLED: 'true',
      KEYCLOAK_ISSUER_URL: 'http://keycloak.example/realms/site',
      KEYCLOAK_CLIENT_ID: 'sitemind',
      KEYCLOAK_CLIENT_SECRET: 'client-secret',
      KEYCLOAK_REDIRECT_URI: 'https://site.example/auth/callback',
      SITEMIND_AUTH_SESSION_SECRET: 'a'.repeat(32),
    }), /KEYCLOAK_ISSUER_URL must use HTTPS/);
  });
});

test('Keycloak settings without KEYCLOAK_ENABLED fail instead of leaving the site open', () => {
  const settings = {
    KEYCLOAK_ISSUER_URL: 'https://keycloak.example/realms/site',
    KEYCLOAK_CLIENT_ID: 'sitemind',
    KEYCLOAK_CLIENT_SECRET: 'client-secret',
    KEYCLOAK_REDIRECT_URI: 'https://site.example/auth/callback',
    SITEMIND_AUTH_SESSION_SECRET: 'a'.repeat(32),
  };
  assert.throws(() => authConfigFromEnv(settings), /KEYCLOAK_ENABLED is not.*KEYCLOAK_ENABLED=true.*KEYCLOAK_ENABLED=false/);
  assert.throws(() => authConfigFromEnv({ KEYCLOAK_ENABLED: '', KEYCLOAK_CLIENT_ID: 'x' }), /KEYCLOAK_CLIENT_ID is set/);
  assert.throws(() => authConfigFromEnv({ SITEMIND_AUTH_SESSION_SECRET: 'x' }), /SITEMIND_AUTH_SESSION_SECRET/);
  // Deliberately off stays possible with the settings still present.
  assert.equal(authConfigFromEnv({ ...settings, KEYCLOAK_ENABLED: 'false' }), null);
  // An empty placeholder (as in a copied .env.example) is not a setting.
  assert.equal(authConfigFromEnv({ KEYCLOAK_ISSUER_URL: '', KEYCLOAK_CLIENT_ID: '  ' }), null);
});

test('safeReturnTo re-encodes a local path and refuses everything else', () => {
  // Raw non-ASCII in a Location header made Node throw: a 500 after a good login.
  assert.equal(safeReturnTo('/\u00e9?q=\u00e9#\u00e9'), '/%C3%A9?q=%C3%A9#%C3%A9');
  assert.equal(safeReturnTo('/a b?x="y"'), '/a%20b?x=%22y%22');
  assert.equal(safeReturnTo('/?q=plugins&lang=fr'), '/?q=plugins&lang=fr');
  for (const value of ['https://evil.example', '//evil.example', '/\\evil.example', '/.//evil.example',
    '/a/..//evil.example', '/auth/login', '/%61uth/callback', '/auth', 'relative', '/x\ny', 42]) {
    assert.equal(safeReturnTo(value), '/', String(value));
  }
});

test('onOtherLoopbackHost: localhost against a 127.0.0.1 callback moves first, a proxy never does', () => {
  // Starting on localhost and returning on 127.0.0.1 lost the login cookie:
  // "Sign-in could not be completed" after a correct password.
  const local = new URL('http://127.0.0.1:4173/auth/callback');
  assert.equal(onOtherLoopbackHost('localhost:4173', local), true);
  assert.equal(onOtherLoopbackHost('[::1]:4173', local), true);
  assert.equal(onOtherLoopbackHost('127.0.0.1:8000', local), true);
  assert.equal(onOtherLoopbackHost('127.0.0.1:4173', local), false);
  assert.equal(onOtherLoopbackHost(undefined, local), false);
  // Behind a proxy the Host header differs from the public callback; a
  // redirect there would loop.
  assert.equal(onOtherLoopbackHost('sitemind:4173', local), false);
  assert.equal(onOtherLoopbackHost('localhost:4173', new URL('https://site.example/auth/callback')), false);
});

test('sameOriginPost accepts Sec-Fetch-Site same-origin and nothing cross-site', () => {
  const site = 'https://site.example';
  // Referrer-Policy: no-referrer makes Chrome send Origin: null on our own form.
  assert.equal(sameOriginPost({ origin: 'null', 'sec-fetch-site': 'same-origin' }, site), true);
  assert.equal(sameOriginPost({ 'sec-fetch-site': 'same-origin' }, site), true);
  assert.equal(sameOriginPost({ origin: site }, site), true);
  assert.equal(sameOriginPost({ origin: 'null' }, site), false);
  assert.equal(sameOriginPost({}, site), false);
  assert.equal(sameOriginPost({ origin: 'null', 'sec-fetch-site': 'cross-site' }, site), false);
  assert.equal(sameOriginPost({ origin: 'https://site.example.evil', 'sec-fetch-site': 'same-site' }, site), false);
  assert.equal(sameOriginPost({ origin: site, 'sec-fetch-site': 'cross-site' }, site), false);
  assert.equal(sameOriginPost({ origin: 'https://evil.example', 'sec-fetch-site': 'same-origin' }, site), false);
});

