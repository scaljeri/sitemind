/**
 * Per-source authorization over HTTP, against a local identity provider.
 *
 * No Keycloak: a small server plays the realm — discovery, a key set, a token
 * endpoint that checks the PKCE verifier and the client secret — and the
 * tokens are signed here with `jose`. That covers what Keycloak would do for
 * this app (sign, rotate nothing, refresh) and keeps the suite offline.
 *
 * The one property every case below checks from another side: a principal
 * without a source's role never sees that source — not in the answer, not in
 * the citations, not in the prompt, not in search, stats, config, status, or
 * any MCP tool, and not by page id either.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exportJWK, generateKeyPair, SignJWT, type CryptoKey } from 'jose';
import { loadConfig, type AppConfig } from '../src/config.js';
import { createApp } from '../src/app.js';
import { pkceChallenge } from '../src/oidc.js';
import { close, closedPort, listen } from './helpers.mjs';

const SECRET = 's'.repeat(48);
const CLIENT_SECRET = 'client-secret';

interface Claims {
  sub?: string; roles?: string[]; aud?: string | string[]; azp?: string; iss?: string; typ?: string;
  exp?: number; nonce?: string; name?: string;
}

test('Auth over HTTP', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-auth-'));

  /* ---------- the model: embeddings plus a chat that records its prompts ---------- */
  const prompts: string[] = [];
  const model = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'embed' }, { id: 'chat' }] }));
    if (req.url === '/v1/embeddings') {
      return res.end(JSON.stringify({ data: body.input.map((_: string, index: number) => ({ index, embedding: [1, 0] })) }));
    }
    if (req.url === '/v1/chat/completions') {
      if (!body.stream) return res.end('{}');
      prompts.push(JSON.stringify(body.messages));
      res.setHeader('content-type', 'text/event-stream');
      res.write('data: {"choices":[{"delta":{"content":"See [1]."}}]}\n\n');
      res.write('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n');
      res.write('data: [DONE]\n\n');
      return res.end();
    }
    res.statusCode = 404; res.end('{}');
  });
  const modelHost = `http://127.0.0.1:${await listen(model)}`;

  /* ---------- the identity provider ---------- */
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const forgedKey = (await generateKeyPair('RS256')).privateKey;
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
  const idp = http.createServer();
  const idpPort = await listen(idp);
  const issuer = `http://127.0.0.1:${idpPort}/realms/test`;
  const codes = new Map<string, { challenge: string; nonce: string; claims: Claims }>();
  let refreshes = 0;
  let accessLifetime = 300;
  const refreshClaims = new Map<string, Claims>();

  async function sign(claims: Claims, key: CryptoKey | Uint8Array = privateKey, alg = 'RS256'): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({
      typ: claims.typ ?? 'Bearer',
      azp: claims.azp ?? 'sitemind',
      realm_access: { roles: claims.roles ?? [] },
      ...(claims.aud !== undefined ? { aud: claims.aud } : { aud: 'account' }),
      ...(claims.nonce ? { nonce: claims.nonce } : {}),
      ...(claims.name ? { name: claims.name } : {}),
    })
      .setProtectedHeader({ alg, kid: 'k1' })
      .setSubject(claims.sub ?? 'user')
      .setIssuer(claims.iss ?? issuer)
      .setIssuedAt(now)
      .setExpirationTime(claims.exp ?? now + accessLifetime)
      .sign(key);
  }

  async function tokenResponse(claims: Claims, nonce?: string) {
    const refresh = `r-${Math.random()}`;
    refreshClaims.set(refresh, claims);
    return {
      access_token: await sign(claims),
      id_token: await sign({ ...claims, typ: 'ID', aud: 'sitemind', nonce }),
      refresh_token: refresh,
      expires_in: accessLifetime,
      refresh_expires_in: 1800,
    };
  }

  idp.on('request', async (req, res) => {
    const url = new URL(req.url ?? '/', issuer);
    res.setHeader('content-type', 'application/json');
    if (url.pathname === '/realms/test/.well-known/openid-configuration') {
      return res.end(JSON.stringify({
        issuer,
        authorization_endpoint: `${issuer}/auth`,
        token_endpoint: `${issuer}/token`,
        jwks_uri: `${issuer}/certs`,
        end_session_endpoint: `${issuer}/logout`,
      }));
    }
    if (url.pathname === '/realms/test/certs') return res.end(JSON.stringify({ keys: [jwk] }));
    if (url.pathname === '/realms/test/token' && req.method === 'POST') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const form = new URLSearchParams(raw);
      const refuse = (error: string) => { res.statusCode = 400; res.end(JSON.stringify({ error })); };
      if (form.get('client_id') !== 'sitemind' || form.get('client_secret') !== CLIENT_SECRET) return refuse('invalid_client');
      if (form.get('grant_type') === 'authorization_code') {
        const entry = codes.get(form.get('code') ?? '');
        codes.delete(form.get('code') ?? '');
        if (!entry) return refuse('invalid_grant');
        // PKCE: the verifier in the exchange must hash to the challenge of the redirect.
        if (pkceChallenge(form.get('code_verifier') ?? '') !== entry.challenge) return refuse('invalid_grant');
        return res.end(JSON.stringify(await tokenResponse(entry.claims, entry.nonce)));
      }
      if (form.get('grant_type') === 'refresh_token') {
        const claims = refreshClaims.get(form.get('refresh_token') ?? '');
        if (!claims) return refuse('invalid_grant');
        refreshes++;
        return res.end(JSON.stringify(await tokenResponse(claims)));
      }
      return refuse('unsupported_grant_type');
    }
    res.statusCode = 404; res.end('{}');
  });

  /* ---------- the app ---------- */
  const configFile = join(dir, 'config.json');
  const auth = { provider: 'keycloak', keycloak: { issuer, clientId: 'sitemind', publicUrl: 'http://sitemind.test' } };
  writeFileSync(configFile, JSON.stringify({
    sources: [
      { id: 'public', title: 'Public handbook' },
      { id: 'hr', title: 'HR files', roles: ['hr'] },
      { id: 'eng', title: 'Engineering', roles: ['engineering'] },
    ],
    chat: { host: modelHost, protocol: 'openai', model: 'chat', warmup: false },
    embed: { host: modelHost, protocol: 'openai', model: 'embed' },
    dbPath: join(dir, 'app.db'),
    auth,
  }));
  const cfg = await loadConfig(configFile);
  const { app, connectModels } = await createApp(cfg, 'write-token', 'mcp-static', null,
    { sessionSecret: SECRET, clientSecret: CLIENT_SECRET });
  await app.ready();
  const port = await listen(app.server);
  const base = `http://127.0.0.1:${port}`;

  const upload = async (source: string, word: string) => {
    const res = await app.inject({
      method: 'POST', url: `/api/upload/${source}`, headers: { authorization: 'Bearer write-token' },
      payload: [{ id: `${source}-1`, url: `https://${source}.test/policy`, title: `${source} policy`, format: 'markdown',
        body: `## Policy {#policy}\n\nThe policy of ${source} says ${word}. Every policy here is about the policy.` }],
    });
    assert.equal(res.json().failed, 0, res.body);
  };

  const bearer = async (claims: Claims) => ({ authorization: `Bearer ${await sign(claims)}` });
  const alice: Claims = { sub: 'alice', name: 'Alice', roles: ['hr'] };
  const bob: Claims = { sub: 'bob', name: 'Bob', roles: ['engineering'] };
  const sourcesOf = (hits: { sourceId?: string }[]) => [...new Set(hits.map((h) => h.sourceId))].sort();
  const search = async (headers: Record<string, string> = {}, extra = '') =>
    app.inject({ method: 'GET', url: `/api/search?q=policy${extra}`, headers });

  /** The browser login: /auth/login, the IdP "authenticates", /auth/callback. Returns the session cookie. */
  async function login(claims: Claims, returnTo = '/') {
    const start = await app.inject({ method: 'GET', url: `/auth/login?returnTo=${encodeURIComponent(returnTo)}` });
    assert.equal(start.statusCode, 302);
    const to = new URL(start.headers.location as string);
    assert.equal(to.origin + to.pathname, `${issuer}/auth`);
    assert.equal(to.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(to.searchParams.get('redirect_uri'), 'http://sitemind.test/auth/callback');
    const loginCookie = String(start.headers['set-cookie']).split(';')[0]!;
    const code = `code-${Math.random()}`;
    codes.set(code, { challenge: to.searchParams.get('code_challenge')!, nonce: to.searchParams.get('nonce')!, claims });
    const back = await app.inject({
      method: 'GET', url: `/auth/callback?code=${code}&state=${to.searchParams.get('state')}`,
      headers: { cookie: loginCookie },
    });
    const cookies = ([] as string[]).concat(back.headers['set-cookie'] as string | string[] ?? []);
    const session = cookies.find((c) => c.startsWith('sitemind_session=') && !c.startsWith('sitemind_session=;'));
    return { back, cookie: session?.split(';')[0] ?? null, location: back.headers.location };
  }

  try {
    await upload('public', 'everyone may read this');
    await upload('hr', 'salarybanana');
    await upload('eng', 'deploykiwi');
    assert((await connectModels({ quiet: true })).ok);

    await t.test('an anonymous visitor gets only the role-less source in /api/config, with the login hint', async () => {
      const config = (await app.inject('/api/config')).json();
      assert.deepEqual(config.sources.map((s: { id: string }) => s.id), ['public']);
      assert.deepEqual(config.auth, { provider: 'keycloak', user: null, hiddenSources: true, csrf: null });
      assert.doesNotMatch(JSON.stringify(config), /HR files|Engineering/);
    });

    await t.test('an anonymous search never returns a role source', async () => {
      const res = await search();
      assert.equal(res.statusCode, 200);
      assert.deepEqual(sourcesOf(res.json().hits), ['public']);
      assert.doesNotMatch(res.body, /salarybanana|deploykiwi/);
    });

    await t.test('asking for an invisible source is the same as asking for one that does not exist', async () => {
      const invisible = (await search({}, '&sources=hr')).json();
      const missing = (await search({}, '&sources=nope')).json();
      assert.deepEqual(invisible.hits, missing.hits);
      assert.deepEqual(sourcesOf(invisible.hits), ['public']);
    });

    await t.test('a token with the hr role sees hr, not engineering — not even when it asks for it', async () => {
      const headers = await bearer(alice);
      assert.deepEqual(sourcesOf((await search(headers)).json().hits), ['hr', 'public']);
      assert.deepEqual(sourcesOf((await search(headers, '&sources=eng')).json().hits), ['hr', 'public']);
      assert.deepEqual(sourcesOf((await search(headers, '&sources=hr')).json().hits), ['hr']);
      const config = (await app.inject({ url: '/api/config', headers })).json();
      assert.deepEqual(config.sources.map((s: { id: string }) => s.id), ['public', 'hr']);
      assert.deepEqual(config.auth.user, { name: 'Alice' });
    });

    await t.test('a token without roles sees what an anonymous visitor sees', async () => {
      const headers = await bearer({ sub: 'carol', roles: [] });
      assert.deepEqual(sourcesOf((await search(headers)).json().hits), ['public']);
    });

    await t.test('/api/stats and /api/status count only the visible sources', async () => {
      const stats = (await app.inject('/api/stats')).json();
      assert.deepEqual(stats.sources.map((s: { id: string }) => s.id), ['public']);
      assert.deepEqual(stats.index.sources.map((s: { id: string }) => s.id), ['public']);
      assert.equal(stats.index.pages, 1);
      assert.equal(stats.index.chunks, stats.sources[0].chunks);
      const status = (await app.inject('/api/status')).json();
      assert.deepEqual(status.index.sources.map((s: { id: string }) => s.id), ['public']);
      assert.equal(status.index.pages, 1);
      assert.equal(status.index.chunks, stats.sources[0].chunks);
      // Someone who sees everything gets the whole index.
      const all = (await app.inject({ url: '/api/stats', headers: await bearer({ roles: ['hr', 'engineering'] }) })).json();
      assert.equal(all.index.pages, 3);
    });

    await t.test('/api/ask: neither the citations nor the prompt carry an invisible source', async () => {
      prompts.length = 0;
      const res = await app.inject('/api/ask?q=policy&refs=true');
      assert.match(res.body, /event: done/);
      const sources = JSON.parse(/event: sources\ndata: (.*)\n/.exec(res.body)![1]!) as { sourceId: string }[];
      assert.deepEqual(sourcesOf(sources), ['public']);
      assert.equal(prompts.length, 1);
      assert.doesNotMatch(prompts[0]!, /salarybanana|deploykiwi/);
      // With the role, the same question does reach the hr passage.
      prompts.length = 0;
      await app.inject({ url: '/api/ask?q=policy&refs=true', headers: await bearer(alice) });
      assert.match(prompts[0]!, /salarybanana/);
      assert.doesNotMatch(prompts[0]!, /deploykiwi/);
    });

    await t.test('a visitor who sees only empty sources is told the index is empty', async () => {
      const lonely = await createApp({ ...cfg, dbPath: join(dir, 'lonely.db'), sources: [
        { id: 'public', title: 'P' }, { id: 'hr', title: 'H', roles: ['hr'] },
      ] } as AppConfig, 'write-token', null, null, { sessionSecret: SECRET, clientSecret: CLIENT_SECRET });
      try {
        await lonely.app.inject({ method: 'POST', url: '/api/upload/hr', headers: { authorization: 'Bearer write-token' },
          payload: [{ id: '1', url: 'https://h.test', body: 'secret salarybanana' }] });
        await lonely.connectModels({ quiet: true });
        const res = await lonely.app.inject('/api/ask?q=salarybanana&refs=true');
        assert.match(res.body, /error\.empty/);
      } finally { await lonely.app.close(); }
    });

    await t.test('a bad Bearer token is a 401 with a challenge, never a quiet anonymous answer', async () => {
      const now = Math.floor(Date.now() / 1000);
      const cases: [string, string][] = [
        ['expired', await sign({ ...alice, exp: now - 60 })],
        ['forged', await sign(alice, forgedKey)],
        ['wrong issuer', await sign({ ...alice, iss: 'http://evil.test/realms/test' })],
        ['wrong audience', await sign({ ...alice, aud: 'other-app', azp: 'other-app' })],
        ['an ID token', await sign({ ...alice, typ: 'ID', aud: 'sitemind' })],
        ['HS256 with a guessable key', await sign(alice, new TextEncoder().encode('k'.repeat(32)), 'HS256')],
        ['not a JWT', 'garbage'],
      ];
      for (const [name, token] of cases) {
        for (const url of ['/api/search?q=policy', '/api/config', '/api/stats', '/api/status']) {
          const res = await app.inject({ url, headers: { authorization: `Bearer ${token}` } });
          assert.equal(res.statusCode, 401, `${name} on ${url}`);
          assert.match(String(res.headers['www-authenticate']), /^Bearer realm="sitemind", error="invalid_token"/, name);
          assert.equal(res.json().code, 'error.auth', name);
        }
        const ask = await app.inject({ url: '/api/ask?q=policy', headers: { authorization: `Bearer ${token}` } });
        assert.equal(ask.statusCode, 401, `${name} on /api/ask`);
      }
    });

    await t.test('an audience in aud is accepted even when the token was issued to another client', async () => {
      const res = await search(await bearer({ ...alice, aud: ['account', 'sitemind'], azp: 'some-mcp-client' }));
      assert.equal(res.statusCode, 200);
      assert.deepEqual(sourcesOf(res.json().hits), ['hr', 'public']);
    });

    await t.test('the upload and reconnect routes keep their own token; a JWT check does not get in the way', async () => {
      const res = await app.inject({ url: '/api/upload', headers: { authorization: 'Bearer write-token' } });
      assert.equal(res.statusCode, 200);
      const reconnect = await app.inject({ method: 'POST', url: '/api/ollama/reconnect', headers: { authorization: 'Bearer write-token' } });
      assert.equal(reconnect.statusCode, 200);
    });

    await t.test('browser login: PKCE, state and nonce, then the session cookie carries the roles', async () => {
      const { cookie, location, back } = await login(alice, '/?q=policy&lang=nl');
      assert.equal(back.statusCode, 302);
      assert.equal(location, '/?q=policy&lang=nl');
      assert(cookie, 'a session cookie');
      const setCookie = ([] as string[]).concat(back.headers['set-cookie'] as string[]).join('\n');
      assert.match(setCookie, /sitemind_session=[^;]+; Path=\/; HttpOnly; SameSite=Lax/);
      assert.doesNotMatch(setCookie, /Secure/, 'publicUrl is http, so no Secure');
      const config = (await app.inject({ url: '/api/config', headers: { cookie: cookie! } })).json();
      assert.deepEqual(config.auth.user, { name: 'Alice' });
      assert.equal(typeof config.auth.csrf, 'string');
      assert.deepEqual(sourcesOf((await search({ cookie: cookie! })).json().hits), ['hr', 'public']);
    });

    await t.test('a callback with the wrong state, without the login cookie, or with a bad verifier fails closed', async () => {
      const start = await app.inject('/auth/login');
      const loginCookie = String(start.headers['set-cookie']).split(';')[0]!;
      const to = new URL(start.headers.location as string);
      codes.set('c1', { challenge: to.searchParams.get('code_challenge')!, nonce: to.searchParams.get('nonce')!, claims: alice });
      const wrongState = await app.inject({ url: '/auth/callback?code=c1&state=other', headers: { cookie: loginCookie } });
      assert.equal(wrongState.headers.location, '/?login=failed');
      const noCookie = await app.inject(`/auth/callback?code=c1&state=${to.searchParams.get('state')}`);
      assert.equal(noCookie.headers.location, '/?login=failed');
      codes.set('c2', { challenge: 'not-the-challenge', nonce: to.searchParams.get('nonce')!, claims: alice });
      const badVerifier = await app.inject({ url: `/auth/callback?code=c2&state=${to.searchParams.get('state')}`, headers: { cookie: loginCookie } });
      assert.equal(badVerifier.headers.location, '/?login=failed');
      codes.set('c3', { challenge: to.searchParams.get('code_challenge')!, nonce: 'another-nonce', claims: alice });
      const badNonce = await app.inject({ url: `/auth/callback?code=c3&state=${to.searchParams.get('state')}`, headers: { cookie: loginCookie } });
      assert.equal(badNonce.headers.location, '/?login=failed');
      const denied = await app.inject({ url: `/auth/callback?error=access_denied&state=${to.searchParams.get('state')}`, headers: { cookie: loginCookie } });
      assert.equal(denied.headers.location, '/?login=failed');
    });

    await t.test('returnTo cannot send the browser to another site after login', async () => {
      for (const evil of ['//evil.test/', 'https://evil.test/', '/\\evil.test']) {
        const { location } = await login(alice, evil);
        assert.equal(location, '/', evil);
      }
    });

    await t.test('a cross-site logout POST without the cookie does not clear the browser session', async () => {
      // SameSite=Lax keeps the cookie off a cross-site form POST, but the
      // clearing Set-Cookie in the reply was still applied: any page could
      // log a visitor out. Without a cookie there is nothing to clear.
      const bare = await app.inject({ method: 'POST', url: '/auth/logout' });
      assert.equal(bare.statusCode, 200);
      assert.equal(bare.headers['set-cookie'], undefined);
      // A forged CSRF value with a live session neither ends nor clears it.
      const { cookie } = await login(bob);
      const forged = await app.inject({ method: 'POST', url: '/auth/logout', headers: { cookie: cookie! } });
      assert.equal(forged.statusCode, 403);
      assert.equal(forged.headers['set-cookie'], undefined);
      // A stale cookie (unknown session) is cleared: only same-site can send it.
      const stale = await app.inject({ method: 'POST', url: '/auth/logout', headers: { cookie: 'sitemind_session=gone' } });
      assert.match(String(stale.headers['set-cookie']), /sitemind_session=; .*Max-Age=0/);
    });

    await t.test('logout needs the CSRF value, ends the session and goes through Keycloak', async () => {
      const { cookie } = await login(bob);
      const csrf = (await app.inject({ url: '/api/config', headers: { cookie: cookie! } })).json().auth.csrf;
      const forged = await app.inject({ method: 'POST', url: '/auth/logout', headers: { cookie: cookie! } });
      assert.equal(forged.statusCode, 403);
      assert.equal((await app.inject({ url: '/api/config', headers: { cookie: cookie! } })).json().auth.user.name, 'Bob');
      const out = await app.inject({ method: 'POST', url: '/auth/logout', headers: { cookie: cookie!, 'x-csrf-token': csrf } });
      assert.equal(out.statusCode, 200);
      const redirect = new URL(out.json().redirect);
      assert.equal(redirect.origin + redirect.pathname, `${issuer}/logout`);
      assert.equal(redirect.searchParams.get('post_logout_redirect_uri'), 'http://sitemind.test/');
      assert(redirect.searchParams.get('id_token_hint'));
      assert.match(String(out.headers['set-cookie']), /sitemind_session=; .*Max-Age=0/);
      const after = (await app.inject({ url: '/api/config', headers: { cookie: cookie! } })).json();
      assert.equal(after.auth.user, null);
      assert.deepEqual(after.sources.map((s: { id: string }) => s.id), ['public']);
    });

    await t.test('a session refreshes its access token before it runs out', async () => {
      accessLifetime = 20; // inside the 30 s refresh skew: the next request refreshes
      const { cookie } = await login(alice);
      accessLifetime = 300;
      const before = refreshes;
      const res = await search({ cookie: cookie! });
      assert.equal(refreshes, before + 1);
      assert.deepEqual(sourcesOf(res.json().hits), ['hr', 'public']);
      await search({ cookie: cookie! });
      assert.equal(refreshes, before + 1, 'the refreshed token is good for 300 s');
    });

    /* ---------------- MCP ---------------- */
    let sequence = 0;
    async function rpc(method: string, params: unknown, headers: Record<string, string>) {
      const res = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++sequence, method, params }),
      });
      const text = await res.text();
      const line = text.split('\n').filter((l) => l.startsWith('data:')).at(-1);
      return { status: res.status, headers: res.headers, body: line ? JSON.parse(line.slice(5)) : (text ? JSON.parse(text) : null) };
    }
    const tool = async (name: string, args: Record<string, unknown>, headers: Record<string, string>) =>
      (await rpc('tools/call', { name, arguments: args }, headers)).body.result as
        { content: { text: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean };

    const staticToken = { authorization: 'Bearer mcp-static' };
    const hrPageId = ((await search(await bearer(alice), '&sources=hr')).json().hits[0]).pageId as number;

    await t.test('MCP with the static token (no roles): list, search and get_page see only the public source', async () => {
      const list = await tool('sitemind_list_sources', {}, staticToken);
      assert.deepEqual((list.structuredContent!.sources as { id: string }[]).map((s) => s.id), ['public']);
      const found = await tool('sitemind_search_passages', { query: 'policy' }, staticToken);
      const passages = found.structuredContent!.passages as { source: string; text: string }[];
      assert.deepEqual([...new Set(passages.map((p) => p.source))], ['public']);
      assert.doesNotMatch(JSON.stringify(found), /salarybanana|deploykiwi/);
    });

    await t.test('MCP get_page on a page of an invisible source reads exactly like a page that does not exist', async () => {
      const hidden = await tool('sitemind_get_page', { pageId: hrPageId }, staticToken);
      const missing = await tool('sitemind_get_page', { pageId: 999_999 }, staticToken);
      assert(hidden.isError && missing.isError);
      assert.equal(hidden.content[0]!.text.replace(String(hrPageId), 'N'), missing.content[0]!.text.replace('999999', 'N'));
      assert.doesNotMatch(JSON.stringify(hidden), /salarybanana|HR files/);
      // With the role the same id opens.
      const open = await tool('sitemind_get_page', { pageId: hrPageId }, await bearer(alice));
      assert.match(open.content[0]!.text, /salarybanana/);
    });

    await t.test('MCP: an invisible source id is an unknown id, and the error lists only visible ids', async () => {
      const res = await tool('sitemind_search_passages', { query: 'policy', sources: ['hr'] }, await bearer(bob));
      assert(res.isError);
      assert.match(res.content[0]!.text, /Unknown source id\(s\): hr\. Known ids: public, eng\./);
      const nope = await tool('sitemind_search_passages', { query: 'policy', sources: ['nope'] }, await bearer(bob));
      assert.equal(res.content[0]!.text.replace('hr', 'X'), nope.content[0]!.text.replace('nope', 'X'));
    });

    await t.test('MCP: an OAuth token sees its own sources; an empty result does not count hidden pages', async () => {
      const list = await tool('sitemind_list_sources', {}, await bearer(bob));
      assert.deepEqual((list.structuredContent!.sources as { id: string }[]).map((s) => s.id), ['public', 'eng']);
      const empty = await tool('sitemind_search_passages', { query: 'zzzqqq' }, staticToken);
      assert.doesNotMatch(empty.content[0]!.text, /3 page|2 non-empty/);
    });

    await t.test('MCP: a static token with SITEMIND_MCP_TOKEN_ROLES sees the sources of those roles', async () => {
      const withRoles = await createApp(cfg, null, 'mcp-hr', null, { sessionSecret: SECRET, clientSecret: CLIENT_SECRET, mcpTokenRoles: 'hr' });
      await withRoles.app.ready();
      const p = await listen(withRoles.app.server);
      try {
        const res = await fetch(`http://127.0.0.1:${p}/mcp`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: 'Bearer mcp-hr' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'sitemind_list_sources', arguments: {} } }),
        });
        const line = (await res.text()).split('\n').filter((l) => l.startsWith('data:')).at(-1)!;
        assert.deepEqual(JSON.parse(line.slice(5)).result.structuredContent.sources.map((s: { id: string }) => s.id), ['public', 'hr']);
      } finally { await withRoles.app.close(); }
    });

    await t.test('MCP without a token: 401 whose challenge names the protected-resource metadata', async () => {
      const res = await rpc('tools/list', {}, {});
      assert.equal(res.status, 401);
      const challenge = res.headers.get('www-authenticate')!;
      assert.equal(challenge, 'Bearer realm="sitemind", resource_metadata="http://sitemind.test/.well-known/oauth-protected-resource/mcp"');
      const forged = await rpc('tools/list', {}, { authorization: `Bearer ${await sign(alice, forgedKey)}` });
      assert.equal(forged.status, 401);
      assert.match(forged.headers.get('www-authenticate')!, /error="invalid_token".*resource_metadata=/);
      // The query string does not walk past it either (see routePath).
      const sneaky = await fetch(`${base}/mcp?x=1`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      assert.equal(sneaky.status, 401);
    });

    await t.test('RFC 9728 metadata names the issuer as the authorization server', async () => {
      for (const path of ['/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-protected-resource']) {
        const doc = await (await fetch(`${base}${path}`)).json() as { authorization_servers: string[]; resource: string };
        assert.deepEqual(doc.authorization_servers, [issuer], path);
        assert.equal(doc.resource, 'http://sitemind.test/mcp', path);
      }
    });

    await t.test('an unreachable identity provider is a 503 for a token, and anonymous visitors still get in', async () => {
      const deadIssuer = `http://127.0.0.1:${await closedPort()}/realms/test`;
      const dead = await createApp({ ...cfg, dbPath: join(dir, 'dead.db'), auth: { provider: 'keycloak', keycloak: { ...cfg.auth.keycloak!, issuer: deadIssuer } } },
        null, null, null, { sessionSecret: SECRET });
      try {
        const res = await dead.app.inject({ url: '/api/config', headers: { authorization: `Bearer ${await sign(alice)}` } });
        assert.equal(res.statusCode, 503);
        assert.equal(res.json().code, 'error.authunavailable');
        assert.equal((await dead.app.inject('/api/config')).statusCode, 200);
        assert.equal((await dead.app.inject('/auth/login')).statusCode, 503);
      } finally { await dead.app.close(); }
    });

    await t.test('the built-in help is searched for every visitor and opens by page id for every MCP caller', async () => {
      // Its own app and index: in the shared one, help hits would join every
      // source set the cases above compare.
      const helpDir = join(dir, 'help');
      mkdirSync(helpDir);
      writeFileSync(join(helpDir, 'guide.md'), '# Guide {#top}\n\n## Wombat policy {#wombat}\n\nThe wombat policy is the policy for logging in.');
      const helped = await createApp({ ...cfg, dbPath: join(dir, 'helped.db') }, 'write-token', 'mcp-static', null,
        { sessionSecret: SECRET, clientSecret: CLIENT_SECRET }, { helpDir });
      await helped.app.ready();
      const helpedBase = `http://127.0.0.1:${await listen(helped.app.server)}`;
      try {
        assert.equal((await helped.startHelp({ log: () => {} })!.done)?.new, 1);
        const up = await helped.app.inject({ method: 'POST', url: '/api/upload/hr', headers: { authorization: 'Bearer write-token' },
          payload: [{ id: 'hr-1', url: 'https://hr.test/policy', body: 'The hr policy says salarybanana.' }] });
        assert.equal(up.json().failed, 0, up.body);
        const hits = async (headers: Record<string, string>, extra = '') =>
          sourcesOf((await helped.app.inject({ url: `/api/search?q=policy${extra}`, headers })).json().hits);
        // Anonymous: no content source of its own is visible here, the help is.
        assert.deepEqual(await hits({}), ['sitemind-help']);
        assert.deepEqual(await hits(await bearer(alice), '&sources=hr'), ['hr', 'sitemind-help'], 'a subset');
        assert.deepEqual(await hits(await bearer(bob)), ['sitemind-help'], 'roles without content');
        // The help never shows up as a source anybody can pick or count.
        const config = (await helped.app.inject('/api/config')).json();
        assert.deepEqual(config.sources.map((x: { id: string }) => x.id), ['public']);
        // MCP with the static token (anonymous rights) reads the help page by id.
        const helpPage = (await helped.app.inject('/api/search?q=wombat')).json().hits
          .find((h: { sourceId: string }) => h.sourceId === 'sitemind-help').pageId as number;
        const res = await fetch(`${helpedBase}/mcp`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: 'Bearer mcp-static' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'sitemind_get_page', arguments: { pageId: helpPage } } }),
        });
        const line = (await res.text()).split('\n').filter((l) => l.startsWith('data:')).at(-1)!;
        const page = JSON.parse(line.slice(5)).result as { isError?: boolean; content: { text: string }[] };
        assert(!page.isError, page.content[0]?.text ?? 'an error');
        assert.match(page.content[0]!.text, /wombat policy/);
      } finally { await helped.app.close(); }
    });

    await t.test('keycloak without SITEMIND_SESSION_SECRET does not start', async () => {
      await assert.rejects(createApp({ ...cfg, dbPath: join(dir, 'nosecret.db') }, null, null, null, {}), /SITEMIND_SESSION_SECRET is not set/);
    });
  } finally {
    await app.close();
    await close(model);
    await close(idp);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Auth over HTTP — provider none behaves as before', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sitemind-auth-none-'));
  const configFile = join(dir, 'config.json');
  writeFileSync(configFile, JSON.stringify({
    sources: [{ id: 'a', title: 'A' }], embed: null, dbPath: join(dir, 'app.db'),
    chat: { host: 'http://127.0.0.1:9', protocol: 'openai', model: 'chat', warmup: false },
  }));
  const { app } = await createApp(await loadConfig(configFile), null, null);
  try {
    // A stray Authorization header on a read route means nothing, as before.
    const res = await app.inject({ url: '/api/config', headers: { authorization: 'Bearer garbage' } });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json().auth, { provider: 'none', user: null, hiddenSources: false, csrf: null });
    // No login routes, no MCP without its token, no protected-resource document.
    for (const url of ['/auth/login', '/auth/callback', '/.well-known/oauth-protected-resource']) {
      assert.equal((await app.inject(url)).statusCode, 404, url);
    }
    assert.equal((await app.inject({ method: 'POST', url: '/auth/logout' })).statusCode, 404);
    assert.equal((await app.inject({ method: 'POST', url: '/mcp', payload: {} })).statusCode, 404);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
