import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import http from 'node:http';
import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { close, closedPort, fakeModel, listen } from './helpers.mjs';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';
import { securityHeaders } from '../src/app.js';
import { MAX_PENDING_LOGINS, registerAuthentication } from '../src/auth.js';
import type { AuthConfig } from '../src/auth-config.js';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/app.js';

test('Keycloak login protects the site and completes an OIDC code flow', async (t) => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test-key', use: 'sig', alg: 'RS256' };
  let issuer = '';
  let challenge = '';
  let nonce = '';
  let tokenRequests = 0;
  const provider = http.createServer(async (req, res) => {
    if (req.url === '/.well-known/openid-configuration') {
      res.setHeader('content-type', 'application/json');
      return res.end(JSON.stringify({
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        jwks_uri: `${issuer}/jwks`,
        end_session_endpoint: `${issuer}/logout`,
        response_types_supported: ['code'],
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'],
        grant_types_supported: ['authorization_code'],
        token_endpoint_auth_methods_supported: ['client_secret_post'],
        code_challenge_methods_supported: ['S256'],
      }));
    }
    if (req.url === '/jwks') {
      res.setHeader('content-type', 'application/json');
      return res.end(JSON.stringify({ keys: [jwk] }));
    }
    if (req.url === '/token' && req.method === 'POST') {
      tokenRequests++;
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = new URLSearchParams(raw);
      assert.equal(body.get('client_id'), 'sitemind-test');
      assert.equal(body.get('client_secret'), 'client-secret');
      assert.equal(
        createHash('sha256').update(body.get('code_verifier')!).digest('base64url'),
        challenge,
        'the authorization code must be bound to the PKCE verifier',
      );
      const now = Math.floor(Date.now() / 1000);
      const idToken = signedIdToken(privateKey, {
        iss: issuer, aud: 'sitemind-test', sub: 'user-123', iat: now, exp: now + 600, nonce,
      });
      res.setHeader('content-type', 'application/json');
      return res.end(JSON.stringify({ access_token: 'access-token', token_type: 'Bearer', expires_in: 600, id_token: idToken }));
    }
    res.statusCode = 404;
    res.end();
  });
  issuer = `http://127.0.0.1:${await listen(provider)}`;

  const app = Fastify();
  const auth: AuthConfig = {
    issuerUrl: issuer,
    clientId: 'sitemind-test',
    clientSecret: 'client-secret',
    redirectUri: 'https://site.example/auth/callback',
    sessionSecret: 'session-signing-secret-that-is-long-enough',
    secureCookies: true,
    requiredRoles: [],
    sourceRoles: {},
  };
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-sessions-'));
  const sessionsPath = join(dir, 'sessions.db');
  await registerAuthentication(app, auth, sessionsPath);
  app.get('/', async () => ({ page: 'private' }));
  app.get('/api/private', async () => ({ api: 'private' }));
  app.get('/api/upload', async () => ({ machine: 'token-guarded' }));
  app.get('/api/health', async () => ({ ok: true }));

  try {
    await t.test('anonymous site requests redirect to login; APIs receive JSON 401', async () => {
      const page = await app.inject('/');
      assert.equal(page.statusCode, 302);
      assert.equal(page.headers.location, '/auth/login?returnTo=%2F');
      const api = await app.inject('/api/private');
      assert.equal(api.statusCode, 401);
      assert.equal(api.json().code, 'auth.required');
      assert.equal((await app.inject('/api/health')).statusCode, 200);
      assert.equal((await app.inject('/api/upload')).statusCode, 200);
    });

    await t.test('callback requires the browser state cookie before exchanging a code', async () => {
      const login = await app.inject('/auth/login?returnTo=https%3A%2F%2Fevil.example');
      assert.equal(login.statusCode, 302, login.body);
      assert.equal(login.headers['cache-control'], 'no-store');
      const authorization = new URL(login.headers.location!);
      const state = authorization.searchParams.get('state')!;
      const stateCookie = cookiePair(login.headers['set-cookie'], `sitemind_oidc_${state}`);
      assert.equal((await app.inject(`/auth/callback?code=code&state=${state}`)).statusCode, 400);
      assert.equal((await app.inject({
        url: `/auth/callback?code=code&state=${state}`,
        headers: { cookie: `${stateCookie.header}x` },
      })).statusCode, 400);
      assert.equal(tokenRequests, 0);
    });

    await t.test('PKCE and ID-token validation establish a session; logout removes it', async () => {
      const login = await app.inject('/auth/login?returnTo=%2F');
      assert.equal(login.statusCode, 302, login.body);
      const authorization = new URL(login.headers.location!);
      assert.equal(authorization.origin, issuer);
      assert.equal(authorization.pathname, '/authorize');
      assert.equal(authorization.searchParams.get('client_id'), 'sitemind-test');
      assert.equal(authorization.searchParams.get('redirect_uri'), auth.redirectUri);
      assert.equal(authorization.searchParams.get('response_type'), 'code');
      assert.equal(authorization.searchParams.get('scope'), 'openid profile email');
      challenge = authorization.searchParams.get('code_challenge')!;
      nonce = authorization.searchParams.get('nonce')!;
      assert.equal(authorization.searchParams.get('code_challenge_method'), 'S256');

      const state = authorization.searchParams.get('state')!;
      const stateCookie = cookiePair(login.headers['set-cookie'], `sitemind_oidc_${state}`);
      assert.notEqual(stateCookie.value, state, 'the transaction cookie must not expose the PKCE verifier');
      assert.match(stateCookie.setCookie, /HttpOnly/);
      assert.match(stateCookie.setCookie, /SameSite=Lax/);
      const callback = await app.inject({
        url: `/auth/callback?code=valid-code&state=${encodeURIComponent(state)}`,
        headers: { cookie: stateCookie.header },
      });
      assert.equal(callback.statusCode, 303, callback.body);
      assert.equal(callback.headers['cache-control'], 'no-store');
      assert.equal(callback.headers.location, '/');
      assert.equal(tokenRequests, 1);
      const sessionCookie = cookiePair(callback.headers['set-cookie'], 'sitemind_session');
      assert.match(sessionCookie.setCookie, /HttpOnly/);
      assert.match(sessionCookie.setCookie, /SameSite=Lax/);
      assert.match(sessionCookie.setCookie, /Secure/);
      assert.match(sessionCookie.setCookie, /Max-Age=28800/);
      assert.deepEqual((await app.inject({ url: '/', headers: { cookie: sessionCookie.header } })).json(), { page: 'private' });
      assert.deepEqual((await app.inject({ url: '/api/private', headers: { cookie: sessionCookie.header } })).json(), { api: 'private' });
      const [payload, signature] = sessionCookie.value.split('.');
      const tampered = `${payload}.${signature![0] === 'A' ? 'B' : 'A'}${signature!.slice(1)}`;
      assert.equal((await app.inject({ url: '/', headers: { cookie: `sitemind_session=${tampered}` } })).statusCode, 302);

      const logout = await app.inject({
        method: 'POST',
        url: '/auth/logout',
        headers: { cookie: sessionCookie.header, origin: 'https://attacker.example' },
      });
      assert.equal(logout.statusCode, 403);
      const validLogout = await app.inject({
        method: 'POST',
        url: '/auth/logout',
        headers: { cookie: sessionCookie.header, origin: 'https://site.example' },
      });
      assert.equal(validLogout.statusCode, 303);
      // Our cookie alone was no logout: Keycloak's SSO session signed the user
      // straight back in. The browser goes to the provider's logout, with the
      // ID token as hint so Keycloak does not ask for confirmation.
      const endSession = new URL(validLogout.headers.location!);
      assert.equal(`${endSession.origin}${endSession.pathname}`, `${issuer}/logout`);
      assert.equal(endSession.searchParams.get('client_id'), 'sitemind-test');
      assert.equal(endSession.searchParams.get('post_logout_redirect_uri'), 'https://site.example/');
      assert.equal(endSession.searchParams.get('id_token_hint')?.split('.').length, 3);
      const clearedCookie = cookiePair(validLogout.headers['set-cookie'], 'sitemind_session');
      assert.match(clearedCookie.setCookie, /Max-Age=0/);
      assert.equal((await app.inject({ url: '/', headers: { cookie: clearedCookie.header } })).statusCode, 302);
    });

    /** A full sign-in against the stub provider; returns the session cookie pair. */
    const signIn = async (returnTo = '/') => {
      const login = await app.inject(`/auth/login?returnTo=${encodeURIComponent(returnTo)}`);
      assert.equal(login.statusCode, 302, login.body);
      const authorization = new URL(login.headers.location!);
      challenge = authorization.searchParams.get('code_challenge')!;
      nonce = authorization.searchParams.get('nonce')!;
      const state = authorization.searchParams.get('state')!;
      const callback = await app.inject({
        url: `/auth/callback?code=valid-code&state=${encodeURIComponent(state)}`,
        headers: { cookie: cookiePair(login.headers['set-cookie'], `sitemind_oidc_${state}`).header },
      });
      assert.equal(callback.statusCode, 303, callback.body);
      return { session: cookiePair(callback.headers['set-cookie'], 'sitemind_session'), location: callback.headers.location };
    };

    await t.test('logout accepts Sec-Fetch-Site same-origin with Origin: null, and refuses cross-site', async () => {
      // Every page carries Referrer-Policy: no-referrer, so Chrome's own Sign out form sends Origin: null.
      const { session } = await signIn();
      const crossSite = await app.inject({
        method: 'POST', url: '/auth/logout',
        headers: { cookie: session.header, origin: 'null', 'sec-fetch-site': 'cross-site' },
      });
      assert.equal(crossSite.statusCode, 403);
      assert.equal((await app.inject({
        method: 'POST', url: '/auth/logout', headers: { cookie: session.header, origin: 'null' },
      })).statusCode, 403, 'Origin: null alone proves nothing');
      const sameOrigin = await app.inject({
        method: 'POST', url: '/auth/logout',
        // What the HTML form sends: an empty urlencoded body (was a 415).
        headers: { cookie: session.header, origin: 'null', 'sec-fetch-site': 'same-origin',
          'content-type': 'application/x-www-form-urlencoded' },
        payload: '',
      });
      assert.equal(sameOrigin.statusCode, 303, sameOrigin.body);
    });

    await t.test('a session cookie copied before logout no longer opens the site', async () => {
      const { session } = await signIn();
      assert.equal((await app.inject({ url: '/api/private', headers: { cookie: session.header } })).statusCode, 200);
      const other = await signIn();
      const logout = await app.inject({
        method: 'POST', url: '/auth/logout', headers: { cookie: session.header, origin: 'https://site.example' },
      });
      assert.equal(logout.statusCode, 303);
      assert.equal((await app.inject({ url: '/api/private', headers: { cookie: session.header } })).statusCode, 401);
      assert.equal((await app.inject({ url: '/api/private', headers: { cookie: other.session.header } })).statusCode, 200,
        'only the signed-out session is revoked');
      const reopened = Fastify();
      try {
        await registerAuthentication(reopened, auth, sessionsPath);
        reopened.get('/api/private', async () => ({ ok: true }));
        assert.equal((await reopened.inject({ url: '/api/private', headers: { cookie: session.header } })).statusCode, 401);
        assert.equal((await reopened.inject({ url: '/api/private', headers: { cookie: other.session.header } })).statusCode, 200);
      } finally { await reopened.close(); }
    });

    await t.test('expired sessions are pruned on startup', async () => {
      const { DatabaseSync } = await import('node:sqlite');
      const db = new DatabaseSync(sessionsPath);
      try {
        db.prepare('INSERT INTO sessions (sid, exp) VALUES (?, ?)').run('expired-sid', 1);
      } finally { db.close(); }
      const reopened = Fastify();
      try {
        await registerAuthentication(reopened, auth, sessionsPath);
        const check = new DatabaseSync(sessionsPath);
        try {
          const row = check.prepare('SELECT 1 FROM sessions WHERE sid = ?').get('expired-sid');
          assert.equal(row, undefined);
        } finally { check.close(); }
      } finally { await reopened.close(); }
    });

    await t.test('a non-ASCII returnTo ends the login with a valid redirect, not a 500', async () => {
      // U+4E2D is outside Latin-1, which is what Node refuses in a header.
      const { location } = await signIn('/\u4e2d\u00e9?q=\u4e2d');
      assert.equal(location, '/%E4%B8%AD%C3%A9?q=%E4%B8%AD');
    });

    await t.test('the guard reads the routed path: query strings, trailing slashes and encodings stay protected', async () => {
      assert.equal((await app.inject('/api/health?x=1')).statusCode, 200);
      assert.equal((await app.inject('/api/upload?x=1')).statusCode, 200);
      for (const url of ['/api/private?x=1', '/api/private?', '/api/private/', '/api/health/', '/api/upload/',
        '/%61pi/private', '/api/%70rivate', '/api/private#x']) {
        const res = await app.inject(url);
        assert(res.statusCode === 401 || res.statusCode === 302, `${url}: ${res.statusCode}`);
        assert.doesNotMatch(res.body, /private/, url);
      }
      const page = await app.inject('/?q=a%20b');
      assert.equal(page.statusCode, 302);
      assert.equal(page.headers.location, '/auth/login?returnTo=%2F%3Fq%3Da%2520b');
    });

    await t.test('pending login cookies are capped, and the newest login still completes', async () => {
      const jar = new Map<string, string>();
      const apply = (header: string | string[] | undefined) => {
        for (const line of Array.isArray(header) ? header : header ? [header] : []) {
          const [pair] = line.split(';', 1);
          const [name, ...value] = pair!.split('=');
          if (/Max-Age=0\b/.test(line)) jar.delete(name!);
          else jar.set(name!, value.join('='));
        }
      };
      const cookieHeader = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
      let last: URL | undefined;
      for (let i = 0; i < 12; i++) {
        const login = await app.inject({ url: '/auth/login', headers: { cookie: cookieHeader() } });
        assert.equal(login.statusCode, 302);
        assert.match(String(login.headers['set-cookie']), /Path=\/auth;/);
        apply(login.headers['set-cookie']);
        last = new URL(login.headers.location!);
      }
      const pending = [...jar.keys()].filter((name) => name.startsWith('sitemind_oidc_'));
      assert.equal(pending.length, MAX_PENDING_LOGINS);
      assert(cookieHeader().length < 4096, `${cookieHeader().length} bytes of cookies`);
      challenge = last!.searchParams.get('code_challenge')!;
      nonce = last!.searchParams.get('nonce')!;
      const callback = await app.inject({
        url: `/auth/callback?code=valid-code&state=${encodeURIComponent(last!.searchParams.get('state')!)}`,
        headers: { cookie: cookieHeader() },
      });
      assert.equal(callback.statusCode, 303, callback.body);
    });
  } finally {
    await app.close();
    await close(provider);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createApp keeps machine authentication and health checks separate from Keycloak', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-auth-app-'));
  const model = fakeModel();
  const modelHost = `http://127.0.0.1:${await listen(model)}`;
  const configFile = join(dir, 'config.json');
  writeFileSync(configFile, JSON.stringify({
    sources: [{ id: 'docs', title: 'Documentation' }],
    dbPath: join(dir, 'index.db'),
    chat: { host: modelHost, protocol: 'openai', model: 'chat', warmup: false },
    embed: { host: modelHost, protocol: 'openai', model: 'embed' },
  }));
  const config = await loadConfig(configFile);
  const auth: AuthConfig = {
    issuerUrl: 'https://keycloak.example/realms/site',
    clientId: 'sitemind',
    clientSecret: 'client-secret',
    redirectUri: 'https://site.example/auth/callback',
    sessionSecret: 'session-signing-secret-that-is-long-enough',
    secureCookies: true,
    requiredRoles: [],
    sourceRoles: {},
  };
  const { app } = await createApp(config, 'write-token', 'read-token', null, auth);
  try {
    assert.equal((await app.inject('/')).statusCode, 302);
    assert.equal((await app.inject('/api/config')).statusCode, 401);
    assert.equal((await app.inject('/api/health')).statusCode, 200);
    assert.equal((await app.inject('/api/upload')).statusCode, 401);
    assert.equal((await app.inject({
      url: '/api/upload',
      headers: { authorization: 'Bearer write-token' },
    })).statusCode, 200);
    assert.equal((await app.inject({
      method: 'POST',
      url: '/mcp',
      payload: '{not json',
      headers: { 'content-type': 'application/json' },
    })).statusCode, 401);

    // Over real HTTP, because the MCP transport cannot run on an injected
    // socket. With Keycloak on, an AI client has no browser session: the read
    // token alone must open /mcp, and must not be redirected to the login page.
    await app.listen({ port: 0, host: '127.0.0.1' });
    const mcpUrl = `http://127.0.0.1:${(app.server.address() as { port: number }).port}/mcp`;
    const listTools = async (authorization?: string) => {
      const res = await fetch(mcpUrl, {
        method: 'POST', redirect: 'manual',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream',
          ...(authorization ? { authorization } : {}) },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
      return { status: res.status, text: await res.text() };
    };
    const allowed = await listTools('Bearer read-token');
    assert.equal(allowed.status, 200, allowed.text);
    assert.match(allowed.text, /sitemind_search_passages/);
    assert.equal((await listTools()).status, 401, 'no token must be 401, not a login redirect');
    assert.equal((await listTools('Bearer write-token')).status, 401);
    // And the read token does not stand in for a login on the website itself.
    assert.equal((await app.inject({ url: '/api/config', headers: { authorization: 'Bearer read-token' } })).statusCode, 401);
  } finally {
    await app.close();
    await close(model);
  }

  const anonymous = await createApp({ ...config, dbPath: join(dir, 'anonymous.db') });
  try {
    assert.equal((await anonymous.app.inject('/')).statusCode, 200);
    assert.equal((await anonymous.app.inject('/api/config')).json().authEnabled, false);
  } finally {
    await anonymous.app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

function signedIdToken(privateKey: KeyObject, claims: Record<string, unknown>): string {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const input = `${encode({ alg: 'RS256', kid: 'test-key', typ: 'JWT' })}.${encode(claims)}`;
  return `${input}.${sign('RSA-SHA256', Buffer.from(input), privateKey).toString('base64url')}`;
}

function cookiePair(
  header: string | string[] | undefined,
  name: string,
): { value: string; header: string; setCookie: string } {
  const line = (Array.isArray(header) ? header : [header]).find((value) => value?.startsWith(`${name}=`));
  assert(line, `no ${name} cookie in response`);
  const pair = line.split(';', 1)[0]!;
  return { value: pair.slice(name.length + 1), header: pair, setCookie: line };
}

test('a failed discovery is a generic 502 and is not retried on every hit', async () => {
  let discoveries = 0;
  const provider = http.createServer((_req, res) => {
    discoveries++;
    res.statusCode = 500;
    res.end('internal provider detail');
  });
  const issuer = `http://127.0.0.1:${await listen(provider)}`;
  const app = Fastify({ logger: false });
  await registerAuthentication(app, {
    issuerUrl: issuer, clientId: 'sitemind-test', clientSecret: 'client-secret',
    redirectUri: 'https://site.example/auth/callback',
    sessionSecret: 'session-signing-secret-that-is-long-enough', secureCookies: true,
    requiredRoles: [], sourceRoles: {},
  });
  try {
    for (let i = 0; i < 3; i++) {
      const login = await app.inject('/auth/login');
      assert.equal(login.statusCode, 502, login.body);
      assert.equal(login.json().code, 'auth.unavailable');
      assert.doesNotMatch(login.body, /provider detail|fetch failed|127\.0\.0\.1/);
      assert.equal(login.headers['retry-after'], '5');
    }
    assert.equal(discoveries, 1, 'the failure is remembered for a few seconds');
  } finally {
    await app.close();
    await close(provider);
  }
});

test('Sign out works from a real browser under Referrer-Policy: no-referrer', async (t) => {
  const chrome = (process.env.CHROME_PATH ? [process.env.CHROME_PATH] : [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  ]).find((candidate) => existsSync(candidate));
  if (!chrome) return t.skip('no Chrome found');

  // The redirect URI fixes the origin before the app listens, so take a free port first.
  const port = await closedPort();
  const origin = `http://127.0.0.1:${port}`;
  const app = Fastify({ logger: false });
  await app.register(securityHeaders);
  await registerAuthentication(app, {
    issuerUrl: `http://127.0.0.1:${await closedPort()}`, clientId: 'sitemind-test', clientSecret: 'client-secret',
    redirectUri: `${origin}/auth/callback`,
    sessionSecret: 'session-signing-secret-that-is-long-enough', secureCookies: false,
    requiredRoles: [], sourceRoles: {},
  });
  // A public route stands in for the page with the Sign out button.
  app.get('/api/health', async (_req, reply) => reply.type('text/html').send(
    '<!doctype html><form method="post" action="/auth/logout"><button>Sign out</button></form>' +
    '<script src="/api/upload"></script>'));
  app.get('/api/upload', async (_req, reply) =>
    reply.type('text/javascript').send('document.forms[0].submit();'));
  const seen: { status: number; origin?: string; site?: string }[] = [];
  app.addHook('onResponse', async (req, reply) => {
    if (req.url === '/auth/logout') {
      seen.push({ status: reply.statusCode, origin: req.headers.origin, site: req.headers['sec-fetch-site'] as string });
    }
  });
  await app.listen({ port, host: '127.0.0.1' });
  try {
    await promisify(execFile)(chrome, [
      '--headless', '--disable-gpu', '--no-sandbox', '--password-store=basic', '--virtual-time-budget=5000',
      '--dump-dom', `${origin}/api/health`,
    ], { timeout: 90_000, maxBuffer: 8 * 1024 * 1024 });
    assert.equal(seen.length, 1, JSON.stringify(seen));
    // The case the origin comparison alone refused, every time.
    assert.equal(seen[0]!.origin, 'null');
    assert.equal(seen[0]!.site, 'same-origin');
    assert.equal(seen[0]!.status, 303);
  } finally {
    await app.close();
  }
});

test('a visit on localhost moves to the callback host before the login starts', async () => {
  const app = Fastify();
  await registerAuthentication(app, {
    issuerUrl: `http://127.0.0.1:${await closedPort()}`,
    clientId: 'sitemind-test',
    clientSecret: 'client-secret',
    redirectUri: 'http://127.0.0.1:4173/auth/callback',
    sessionSecret: 'session-signing-secret-that-is-long-enough',
    secureCookies: false,
    requiredRoles: [],
    sourceRoles: {},
  });
  app.get('/', async () => ({ page: 'private' }));
  try {
    const page = await app.inject({ url: '/?q=plugins', headers: { host: 'localhost:4173' } });
    assert.equal(page.statusCode, 302);
    assert.equal(page.headers.location, 'http://127.0.0.1:4173/?q=plugins');

    const login = await app.inject({ url: '/auth/login?returnTo=%2Fx', headers: { host: 'localhost:4173' } });
    assert.equal(login.statusCode, 302);
    assert.equal(login.headers.location, 'http://127.0.0.1:4173/auth/login?returnTo=%2Fx');
    assert.equal(login.headers['set-cookie'], undefined, 'no login cookie on the host it would be lost on');

    const same = await app.inject({ url: '/', headers: { host: '127.0.0.1:4173' } });
    assert.equal(same.headers.location, '/auth/login?returnTo=%2F');

    // With the provider unreachable, logout still clears our session and lands on /.
    const logout = await app.inject({
      method: 'POST', url: '/auth/logout', headers: { host: '127.0.0.1:4173', origin: 'http://127.0.0.1:4173' },
    });
    assert.equal(logout.statusCode, 303);
    assert.equal(logout.headers.location, '/');
  } finally {
    await app.close();
  }
});

test('Keycloak roles enforce app-level access and fine-grained per-source filtering', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test-key', use: 'sig', alg: 'RS256' };
  let issuer = '';
  let nonce = '';
  let nextRoles: string[] = [];
  const provider = http.createServer(async (req, res) => {
    if (req.url === '/.well-known/openid-configuration') {
      res.setHeader('content-type', 'application/json');
      return res.end(JSON.stringify({
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        jwks_uri: `${issuer}/jwks`,
        response_types_supported: ['code'],
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'],
        grant_types_supported: ['authorization_code'],
        token_endpoint_auth_methods_supported: ['client_secret_post'],
        code_challenge_methods_supported: ['S256'],
      }));
    }
    if (req.url === '/jwks') {
      res.setHeader('content-type', 'application/json');
      return res.end(JSON.stringify({ keys: [jwk] }));
    }
    if (req.url === '/token' && req.method === 'POST') {
      for await (const _chunk of req) { /* drain */ }
      const now = Math.floor(Date.now() / 1000);
      const idToken = signedIdToken(privateKey, {
        iss: issuer, aud: 'sitemind', sub: `user-${nextRoles.join('-') || 'none'}`, iat: now, exp: now + 600, nonce,
      });
      const accessToken = signedIdToken(privateKey, {
        iss: issuer, sub: 'u', iat: now, exp: now + 600,
        realm_access: { roles: nextRoles },
      });
      res.setHeader('content-type', 'application/json');
      return res.end(JSON.stringify({ access_token: accessToken, token_type: 'Bearer', expires_in: 600, id_token: idToken }));
    }
    res.statusCode = 404;
    res.end();
  });
  issuer = `http://127.0.0.1:${await listen(provider)}`;

  const model = fakeModel();
  const modelHost = `http://127.0.0.1:${await listen(model)}`;
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-rbac-'));
  const configFile = join(dir, 'sitemind.config.json');
  writeFileSync(configFile, JSON.stringify({
    sources: [
      { id: 'docs', title: 'Public Docs' },
      { id: 'jira', title: 'Jira Issues', roles: ['jira'] },
    ],
    dbPath: join(dir, 'index.db'),
    chat: { host: modelHost, protocol: 'openai', model: 'chat', warmup: false },
    embed: { host: modelHost, protocol: 'openai', model: 'embed' },
  }));
  const config = await loadConfig(configFile);
  const auth: AuthConfig = {
    issuerUrl: issuer,
    clientId: 'sitemind',
    clientSecret: 'client-secret',
    redirectUri: 'http://127.0.0.1:4173/auth/callback',
    sessionSecret: 'session-signing-secret-that-is-long-enough',
    secureCookies: false,
    requiredRoles: ['sitemind-user'],
    sourceRoles: {},
  };
  const { app, connectModels } = await createApp(config, 'write-token', null, null, auth);
  await connectModels();

  const signInAs = async (roles: string[]) => {
    nextRoles = roles;
    const login = await app.inject({ url: '/auth/login?returnTo=%2F', headers: { host: '127.0.0.1:4173' } });
    const authorization = new URL(login.headers.location!);
    nonce = authorization.searchParams.get('nonce')!;
    const state = authorization.searchParams.get('state')!;
    const callback = await app.inject({
      url: `/auth/callback?code=ok&state=${encodeURIComponent(state)}`,
      headers: { host: '127.0.0.1:4173', cookie: cookiePair(login.headers['set-cookie'], `sitemind_oidc_${state}`).header },
    });
    assert.equal(callback.statusCode, 303, callback.body);
    return cookiePair(callback.headers['set-cookie'], 'sitemind_session').header;
  };

  try {
    // Seed one page in each source (shared keyword "deploy" so both would match).
    const upDocs = await app.inject({
      method: 'POST', url: '/api/upload/docs',
      headers: { authorization: 'Bearer write-token' },
      payload: { id: 'doc-1', url: 'https://docs.example/deploy', title: 'Deploy guide', body: 'How to deploy the app safely in production.' },
    });
    assert.equal(upDocs.statusCode, 200);
    const upJira = await app.inject({
      method: 'POST', url: '/api/upload/jira',
      headers: { authorization: 'Bearer write-token' },
      payload: { id: 'PROJ-1', url: 'https://jira.example/PROJ-1', title: 'Secret deploy incident', body: 'Secret Jira ticket about deploy outage.' },
    });
    assert.equal(upJira.statusCode, 200);

    // 1. Signed-in user without required app role gets 403 and can still sign out.
    const outsiderCookie = await signInAs(['guest']);
    const deniedPage = await app.inject({ url: '/', headers: { cookie: outsiderCookie } });
    assert.equal(deniedPage.statusCode, 403);
    assert.match(deniedPage.body, /action="\/auth\/logout"/);
    const deniedApi = await app.inject({ url: '/api/config', headers: { cookie: outsiderCookie } });
    assert.equal(deniedApi.statusCode, 403);
    assert.equal(deniedApi.json().code, 'auth.forbidden');
    const outsiderLogout = await app.inject({
      method: 'POST', url: '/auth/logout',
      headers: { cookie: outsiderCookie, origin: 'http://127.0.0.1:4173' },
    });
    assert.equal(outsiderLogout.statusCode, 303);

    // 2. Bob (sitemind-user only) sees docs, never sees jira.
    const bobCookie = await signInAs(['sitemind-user']);
    const bobConfig = (await app.inject({ url: '/api/config', headers: { cookie: bobCookie } })).json();
    assert.deepEqual(bobConfig.sources.map((s: { id: string }) => s.id), ['docs']);
    const bobStats = (await app.inject({ url: '/api/stats', headers: { cookie: bobCookie } })).json();
    assert.deepEqual(bobStats.sources.map((s: { id: string }) => s.id), ['docs']);
    assert.equal(bobStats.index.pages, 1);
    const bobStatus = (await app.inject({ url: '/api/status', headers: { cookie: bobCookie } })).json();
    assert.deepEqual(bobStatus.index.sources.map((s: { id: string }) => s.id), ['docs']);
    assert.equal(bobStatus.index.pages, 1);
    assert.equal(bobStatus.index.chunks, bobStats.sources[0].chunks);
    assert.equal(bobStatus.index.lastIndexedAt, bobStats.sources[0].lastUpload);
    assert.equal(bobStats.index.lastIndexedAt, bobStats.sources[0].lastUpload);

    const bobSearch = (await app.inject({ url: '/api/search?q=deploy', headers: { cookie: bobCookie } })).json();
    assert.ok(bobSearch.hits.length > 0);
    assert.ok(bobSearch.hits.every((h: { sourceId: string }) => h.sourceId === 'docs'));
    const bobJiraSearch = (await app.inject({ url: '/api/search?q=deploy&sources=jira', headers: { cookie: bobCookie } })).json();
    assert.deepEqual(bobJiraSearch.hits, []);

    const bobAskJira = await app.inject({ url: '/api/ask?q=deploy&sources=jira', headers: { cookie: bobCookie } });
    assert.equal(bobAskJira.statusCode, 200);
    assert.match(bobAskJira.body, /event: sources\ndata: \[\]/);

    // Without `sources` ("everything selected") the role filter still applies:
    // the shared keyword matches the Jira page, and Bob must not get it.
    const bobAskAll = await app.inject({ url: '/api/ask?q=deploy', headers: { cookie: bobCookie } });
    assert.equal(bobAskAll.statusCode, 200);
    const bobAskSources = /event: sources\ndata: (.*)\n/.exec(bobAskAll.body);
    assert.ok(bobAskSources?.[1], bobAskAll.body);
    const bobCited = JSON.parse(bobAskSources[1]) as { url: string }[];
    assert.ok(bobCited.length > 0, 'the open source should still answer');
    assert.ok(bobCited.every((s) => !s.url.includes('jira.example')), bobAskSources[1]);
    assert.doesNotMatch(bobAskAll.body, /Secret|PROJ-1/);

    // 3. Alice (sitemind-user + jira) sees both docs and jira.
    const aliceCookie = await signInAs(['sitemind-user', 'jira']);
    const aliceConfig = (await app.inject({ url: '/api/config', headers: { cookie: aliceCookie } })).json();
    assert.deepEqual(aliceConfig.sources.map((s: { id: string }) => s.id), ['docs', 'jira']);
    const aliceJiraSearch = (await app.inject({ url: '/api/search?q=deploy&sources=jira', headers: { cookie: aliceCookie } })).json();
    assert.equal(aliceJiraSearch.hits.length, 1);
    assert.equal(aliceJiraSearch.hits[0].sourceId, 'jira');
  } finally {
    await app.close();
    await close(model);
    await close(provider);
    rmSync(dir, { recursive: true, force: true });
  }
});
