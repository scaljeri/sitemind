/**
 * Authentication and per-source authorization, one decision at a time:
 * `src/auth.ts` (who sees what), `src/session.ts` (sessions and the login
 * cookie), the pure parts of `src/oidc.ts`, and `src/authenticator.ts` with a
 * stub identity provider. The HTTP side is `auth-http.test.mts`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { errors } from 'jose';
import {
  ANONYMOUS, audienceAccepted, authSummary, bearerChallenge, canSee, displayName, effectiveFilter, isAccessToken,
  mcpTokenPrincipal, principalFromClaims, readMcpTokenRoles, rolesFromClaims, safeReturnTo, scopeIndexStats,
  scopeSourceRows, visibleIds, visibleSources, type Principal,
} from '../src/auth.js';
import {
  cookieHeader, needsRefresh, openLoginState, readCookie, readSessionSecret, REFRESH_SKEW_MS, sealLoginState,
  sessionExpiry, SessionStore,
} from '../src/session.js';
import { AuthUnavailableError, classifyVerifyError, InvalidTokenError, pkceChallenge, type OidcClient } from '../src/oidc.js';
import { Authenticator } from '../src/authenticator.js';
import { applyKeycloakEnv, readAuth, readSources, type AuthConfig, type Source } from '../src/config.js';
import { readSourceFilter } from '../src/request.js';

const SOURCES: Source[] = [
  { id: 'public', title: 'Public' },
  { id: 'hr', title: 'HR', roles: ['hr'] },
  { id: 'eng', title: 'Engineering', roles: ['engineering', 'admin'] },
];
const user = (...roles: string[]): Principal => ({ kind: 'user', subject: 's', name: 'n', roles: new Set(roles) });

test('Auth — who sees which source', async (t) => {
  await t.test('a source without roles is visible to an anonymous visitor', () => {
    assert.deepEqual(visibleSources(SOURCES, ANONYMOUS), new Set(['public']));
  });

  await t.test('one matching role is enough; the other roles of the source are not required', () => {
    assert.deepEqual(visibleSources(SOURCES, user('admin')), new Set(['public', 'eng']));
    assert.deepEqual(visibleSources(SOURCES, user('hr', 'unrelated')), new Set(['public', 'hr']));
  });

  await t.test('seeing every source is null, so the query keeps its cheap form without joins', () => {
    assert.equal(visibleSources(SOURCES, user('hr', 'engineering')), null);
    assert.equal(visibleSources([{ id: 'a', title: 'A' }], ANONYMOUS), null);
  });

  await t.test('seeing nothing is an empty set, not null — null would search everything', () => {
    const visible = visibleSources([{ id: 'hr', title: 'HR', roles: ['hr'] }], ANONYMOUS);
    assert.deepEqual(visible, new Set());
    assert.deepEqual(effectiveFilter(null, visible), new Set());
  });

  await t.test('role names are compared exactly; "HR" is not "hr"', () => {
    assert.deepEqual(visibleSources(SOURCES, user('HR')), new Set(['public']));
  });

  await t.test('everything selected by a restricted visitor still filters on the visible set', () => {
    const visible = visibleSources(SOURCES, ANONYMOUS)!;
    // readSourceFilter turns "all visible" into null; the effective filter must not.
    const requested = readSourceFilter('public', visibleIds(SOURCES, visible));
    assert.equal(requested, null);
    assert.deepEqual(effectiveFilter(requested, visible), new Set(['public']));
  });

  await t.test('a requested invisible source behaves exactly like a nonexistent one', () => {
    const visible = visibleSources(SOURCES, user('engineering'))!;
    const known = visibleIds(SOURCES, visible);
    const invisible = effectiveFilter(readSourceFilter('hr', known), visible);
    const nonexistent = effectiveFilter(readSourceFilter('nope', known), visible);
    assert.deepEqual(invisible, nonexistent);
    assert.deepEqual(invisible, new Set(['public', 'eng']));
    // Mixed with a visible one, the invisible id simply drops out.
    assert.deepEqual(effectiveFilter(readSourceFilter('hr,eng', known), visible), new Set(['eng']));
  });

  await t.test('without restrictions the requested filter passes through unchanged', () => {
    assert.equal(effectiveFilter(null, null), null);
    assert.deepEqual(effectiveFilter(new Set(['a']), null), new Set(['a']));
  });

  await t.test('canSee and visibleIds agree with visibleSources', () => {
    const visible = visibleSources(SOURCES, user('hr'));
    assert.deepEqual(visibleIds(SOURCES, visible), ['public', 'hr']);
    assert(canSee(null, 'anything'));
    assert(!canSee(visible, 'eng'));
  });
});

test('Auth — token claims', async (t) => {
  const payload = {
    sub: 'u1',
    realm_access: { roles: ['hr', 'offline_access'] },
    resource_access: { sitemind: { roles: ['editor'] }, 'other.client': { roles: ['x'] } },
  };

  await t.test('realm roles at the default path', () => {
    assert.deepEqual(rolesFromClaims(payload, 'realm_access.roles'), ['hr', 'offline_access']);
  });

  await t.test('client roles at resource_access.<client>.roles', () => {
    assert.deepEqual(rolesFromClaims(payload, 'resource_access.sitemind.roles'), ['editor']);
  });

  await t.test('a missing claim, a wrong type or a prototype key yields no roles, not an error', () => {
    assert.deepEqual(rolesFromClaims(payload, 'groups'), []);
    assert.deepEqual(rolesFromClaims({ roles: { a: 1 } }, 'roles'), []);
    assert.deepEqual(rolesFromClaims({ roles: [1, '', 'ok', null] }, 'roles'), ['ok']);
    assert.deepEqual(rolesFromClaims(payload, '__proto__.roles'), []);
    assert.deepEqual(rolesFromClaims(payload, 'constructor'), []);
  });

  await t.test('a single string counts as one role', () => {
    assert.deepEqual(rolesFromClaims({ role: 'hr' }, 'role'), ['hr']);
  });

  await t.test('audience: aud contains the audience, or azp is our client', () => {
    const expected = { audience: '', clientId: 'sitemind' };
    assert(audienceAccepted({ aud: 'sitemind' }, expected));
    assert(audienceAccepted({ aud: ['account', 'sitemind'] }, expected));
    assert(audienceAccepted({ aud: 'account', azp: 'sitemind' }, expected));
    assert(!audienceAccepted({ aud: 'account', azp: 'other-app' }, expected));
    assert(!audienceAccepted({}, expected));
    // An explicit audience replaces the client id in `aud`, not in `azp`.
    assert(audienceAccepted({ aud: 'sitemind-api' }, { audience: 'sitemind-api', clientId: 'sitemind' }));
    assert(!audienceAccepted({ aud: 'sitemind' }, { audience: 'sitemind-api', clientId: 'sitemind' }));
  });

  await t.test('an ID token is not an access token, even with the right audience', () => {
    assert(isAccessToken({ typ: 'Bearer' }));
    assert(isAccessToken({}));
    assert(!isAccessToken({ typ: 'ID' }));
    assert(!isAccessToken({ typ: 'Refresh' }));
  });

  await t.test('display name: name, then preferred_username, then email, then sub', () => {
    assert.equal(displayName({ name: 'Alice A', preferred_username: 'alice' }), 'Alice A');
    assert.equal(displayName({ preferred_username: 'alice', sub: 'x' }), 'alice');
    assert.equal(displayName({ sub: 'x' }), 'x');
    assert.equal(displayName({}), null);
    const p = principalFromClaims({ sub: 'x', realm_access: { roles: ['hr'] } }, 'realm_access.roles');
    assert.equal(p.kind, 'user');
    assert.deepEqual([...p.roles], ['hr']);
  });
});

test('Auth — the static MCP token and its roles', async (t) => {
  await t.test('without SITEMIND_MCP_TOKEN_ROLES the token sees what an anonymous visitor sees', () => {
    assert.deepEqual(visibleSources(SOURCES, mcpTokenPrincipal(readMcpTokenRoles(undefined, { provider: 'keycloak', hasMcpToken: true }))), new Set(['public']));
  });

  await t.test('with roles it sees the matching sources', () => {
    const roles = readMcpTokenRoles(' hr , hr,engineering ', { provider: 'keycloak', hasMcpToken: true });
    assert.deepEqual(roles, ['hr', 'engineering']);
    assert.equal(visibleSources(SOURCES, mcpTokenPrincipal(roles)), null);
  });

  await t.test('roles that could do nothing are a startup error, not silence', () => {
    assert.throws(() => readMcpTokenRoles('hr', { provider: 'none', hasMcpToken: true }), /auth.provider is "none"/);
    assert.throws(() => readMcpTokenRoles('hr', { provider: 'keycloak', hasMcpToken: false }), /without SITEMIND_MCP_TOKEN/);
    assert.throws(() => readMcpTokenRoles(' , ', { provider: 'keycloak', hasMcpToken: true }), /holds no role names/);
  });
});

test('Auth — returnTo is never an open redirect', async (t) => {
  for (const [input, expected] of [
    ['/?q=leave&lang=nl', '/?q=leave&lang=nl'],
    ['/#stats', '/#stats'],
    ['//evil.example/x', '/'],
    ['/\\evil.example', '/'],
    // Normalisation collapses `..` into a leading `//`: an open redirect from
    // the login callback before the normalised path was checked too.
    ['/..//evil.example/path', '/'],
    ['/%2e%2e//evil.example', '/'],
    ['/a/../..//evil.example', '/'],
    ['/a/../b', '/b'],
    ['https://evil.example/', '/'],
    ['javascript:alert(1)', '/'],
    ['/ok\r\nSet-Cookie: x=1', '/'],
    ['/\tevil', '/'],
    [undefined, '/'],
    [['/a', '/b'], '/'],
  ] as const) {
    await t.test(`${JSON.stringify(input)} → ${expected}`, () => {
      assert.equal(safeReturnTo(input), expected);
    });
  }
});

test('Auth — what a restricted visitor may count', async (t) => {
  const stats = {
    pages: 30, chunks: 300, lastIndexedAt: 900,
    sources: [{ id: 'public', title: 'Public', pages: 10 }, { id: 'hr', title: 'HR', pages: 20 }],
  };
  const rows = [
    { id: 'public', chunks: 100, lastUpload: 100, inConfig: true },
    { id: 'hr', chunks: 200, lastUpload: 900, inConfig: true },
    { id: 'gone', chunks: 5, lastUpload: 950, inConfig: false },
  ];

  await t.test('the totals add up to the visible sources alone, not to the whole index', () => {
    const scoped = scopeIndexStats(stats, new Set(['public']), () => rows);
    assert.deepEqual(scoped.sources.map((s) => s.id), ['public']);
    assert.equal(scoped.pages, 10);
    assert.equal(scoped.chunks, 100);
    assert.equal(scoped.lastIndexedAt, 100);
  });

  await t.test('whoever sees everything gets the stats untouched, and the expensive count is never run', () => {
    let called = false;
    assert.equal(scopeIndexStats(stats, null, () => { called = true; return rows; }), stats);
    assert.equal(called, false);
  });

  await t.test('a source that left the config is shown only to whoever sees everything', () => {
    assert.deepEqual(scopeSourceRows(rows, new Set(['public'])).map((r) => r.id), ['public']);
    assert.equal(scopeSourceRows(rows, null).length, 3);
  });

  await t.test('the login hint says yes or no, never how many', () => {
    const anon = authSummary('keycloak', ANONYMOUS, SOURCES, visibleSources(SOURCES, ANONYMOUS));
    assert.deepEqual(anon, { provider: 'keycloak', user: null, hiddenSources: true });
    const all = authSummary('keycloak', user('hr', 'engineering'), SOURCES, null);
    assert.deepEqual(all, { provider: 'keycloak', user: { name: 'n' }, hiddenSources: false });
    assert.equal(authSummary('none', ANONYMOUS, [{ id: 'a', title: 'A' }], null).hiddenSources, false);
  });
});

test('Auth — config', async (t) => {
  const KC = { issuer: 'https://kc.example/realms/acme/', clientId: 'sitemind', publicUrl: 'https://ask.example' };

  await t.test('no auth section means provider none', () => {
    assert.deepEqual(readAuth(undefined, readSources([{ id: 'a', title: 'A' }]), 'cfg'), { provider: 'none', keycloak: null });
  });

  await t.test('builtin is selectable but refuses to start instead of running open', () => {
    assert.throws(() => readAuth({ provider: 'builtin' }, [], 'cfg'), /not implemented yet; use "none" or "keycloak"/);
  });

  await t.test('roles on a source under provider none are a startup error, so "HR only" never goes public', () => {
    const sources = readSources([{ id: 'a', title: 'A' }, { id: 'hr', title: 'HR', roles: ['hr'] }]);
    assert.throws(() => readAuth(undefined, sources, 'cfg'), /"hr".*auth.provider is "none"/);
    assert.throws(() => readAuth({ provider: 'none' }, sources, 'cfg'), /visible to everyone/);
  });

  await t.test('an unknown provider and an unknown key are refused by name', () => {
    assert.throws(() => readAuth({ provider: 'okta' }, [], 'cfg'), /"none", "keycloak" or "builtin"/);
    assert.throws(() => readAuth({ provider: 'keycloak', keycloack: {} }, [], 'cfg'), /"auth.keycloack"/);
    assert.throws(() => readAuth({ provider: 'keycloak', keycloak: { ...KC, secret: 'x' } }, [], 'cfg'), /"auth.keycloak.secret"/);
  });

  await t.test('a keycloak section under provider none does nothing and is therefore an error', () => {
    assert.throws(() => readAuth({ keycloak: KC }, [], 'cfg'), /does nothing while auth.provider is "none"/);
  });

  await t.test('keycloak: issuer, clientId and publicUrl are required; the URLs must be absolute http(s)', () => {
    assert.throws(() => readAuth({ provider: 'keycloak' }, [], 'cfg'), /no auth.keycloak section/);
    assert.throws(() => readAuth({ provider: 'keycloak', keycloak: { ...KC, clientId: '' } }, [], 'cfg'), /clientId in cfg is required/);
    assert.throws(() => readAuth({ provider: 'keycloak', keycloak: { ...KC, issuer: 'kc.example/realms/a' } }, [], 'cfg'), /absolute http\(s\) URL/);
    assert.throws(() => readAuth({ provider: 'keycloak', keycloak: { ...KC, issuer: 'ftp://kc.example' } }, [], 'cfg'), /absolute http\(s\) URL/);
    assert.throws(() => readAuth({ provider: 'keycloak', keycloak: { ...KC, publicUrl: 'https://a.example/?x=1' } }, [], 'cfg'), /query string/);
    assert.throws(() => readAuth({ provider: 'keycloak', keycloak: { ...KC, clientId: 3 } }, [], 'cfg'), /must be text/);
  });

  await t.test('keycloak: trailing slashes go, defaults fill in', () => {
    const auth = readAuth({ provider: 'keycloak', keycloak: KC }, [], 'cfg');
    assert.equal(auth.keycloak!.issuer, 'https://kc.example/realms/acme');
    assert.equal(auth.keycloak!.rolesClaim, 'realm_access.roles');
    assert.equal(auth.keycloak!.backchannelUrl, '');
  });

  await t.test('rolesClaim must be a dotted path without empty segments', () => {
    assert.throws(() => readAuth({ provider: 'keycloak', keycloak: { ...KC, rolesClaim: 'a..b' } }, [], 'cfg'), /dotted path/);
  });

  await t.test('sources[].roles: a non-empty list of non-empty names; an empty list never means everyone', () => {
    assert.deepEqual(readSources([{ id: 'a', title: 'A', roles: [' hr ', 'hr'] }]), [{ id: 'a', title: 'A', roles: ['hr'] }]);
    assert.throws(() => readSources([{ id: 'a', title: 'A', roles: [] }]), /non-empty list/);
    assert.throws(() => readSources([{ id: 'a', title: 'A', roles: 'hr' }]), /non-empty list/);
    assert.throws(() => readSources([{ id: 'a', title: 'A', roles: ['hr', ''] }]), /non-empty text/);
    assert.throws(() => readSources([{ id: 'a', title: 'A', role: ['hr'] }]), /unknown key\(s\) "role"/);
  });
});

test('Auth — sessions and cookies', async (t) => {
  const SECRET = 'x'.repeat(40);

  await t.test('the session secret is required for keycloak and must be long', () => {
    assert.equal(readSessionSecret(undefined, 'none'), null);
    assert.throws(() => readSessionSecret(undefined, 'keycloak'), /SITEMIND_SESSION_SECRET is not set/);
    assert.throws(() => readSessionSecret('  ', 'keycloak'), /not set/);
    assert.throws(() => readSessionSecret('short', 'keycloak'), /at least 32/);
    assert.equal(readSessionSecret(SECRET, 'keycloak'), SECRET);
  });

  await t.test('the login state round-trips, and a tampered or foreign cookie is refused', async () => {
    const state = { state: 's', nonce: 'n', verifier: 'v', returnTo: '/?q=a' };
    const sealed = await sealLoginState(state, SECRET);
    assert(!sealed.includes('verifier') && !sealed.includes('/?q=a'), 'the cookie must not be readable');
    assert.deepEqual(await openLoginState(sealed, SECRET), state);
    assert.equal(await openLoginState(sealed, 'y'.repeat(40)), null);
    assert.equal(await openLoginState(`${sealed.slice(0, -4)}AAAA`, SECRET), null);
    assert.equal(await openLoginState(undefined, SECRET), null);
    assert.equal(await openLoginState('garbage', SECRET), null);
  });

  await t.test('a session ends with its refresh token, or without one with its access token', () => {
    assert.equal(sessionExpiry({ accessExpiresAt: 5000, refreshToken: 'r', refreshExpiresIn: 1800 }, 1000), 1000 + 1_800_000);
    assert.equal(sessionExpiry({ accessExpiresAt: 5000, refreshToken: null, refreshExpiresIn: 1800 }, 1000), 5000);
    assert.equal(sessionExpiry({ accessExpiresAt: 5000, refreshToken: 'r', refreshExpiresIn: 0 }, 1000), 5000);
  });

  await t.test('an access token is refreshed shortly before it runs out, not after', () => {
    assert(!needsRefresh({ accessExpiresAt: 100_000 }, 100_000 - REFRESH_SKEW_MS - 1));
    assert(needsRefresh({ accessExpiresAt: 100_000 }, 100_000 - REFRESH_SKEW_MS));
  });

  await t.test('an expired session is gone, and the store stays bounded', () => {
    let now = 0;
    const store = new SessionStore(() => now, 2);
    const tokens = { principal: ANONYMOUS, accessToken: 'a', accessExpiresAt: 1000, refreshToken: null, idToken: null, refreshExpiresIn: undefined };
    const a = store.create(tokens);
    assert.equal(store.get(a.id), a);
    assert.notEqual(a.id, store.create(tokens).id);
    store.create(tokens);
    assert.equal(store.size, 2);
    now = 1000;
    assert.equal(store.get(a.id), null);
    assert.equal(store.get(undefined), null);
  });

  await t.test('cookies: HttpOnly and SameSite=Lax always, Secure only over https', () => {
    assert.equal(cookieHeader('c', 'v', { secure: false }), 'c=v; Path=/; HttpOnly; SameSite=Lax');
    assert.match(cookieHeader('c', '', { secure: true, path: '/auth/callback', maxAgeS: 0 }), /Path=\/auth\/callback; HttpOnly; SameSite=Lax; Secure; Max-Age=0/);
    assert.equal(readCookie('a=1; sitemind_session=abc; b=2', 'sitemind_session'), 'abc');
    assert.equal(readCookie('xsitemind_session=abc', 'sitemind_session'), undefined);
    assert.equal(readCookie(undefined, 'a'), undefined);
  });
});

test('Auth — OIDC primitives', async (t) => {
  await t.test('PKCE S256 matches the RFC 7636 test vector', () => {
    assert.equal(pkceChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'), 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
  });

  await t.test('a token problem is invalid (401); a provider that cannot be asked is unavailable (503)', () => {
    assert.equal(classifyVerifyError(new errors.JWTExpired('exp', {})), 'invalid');
    assert.equal(classifyVerifyError(new errors.JWSSignatureVerificationFailed()), 'invalid');
    assert.equal(classifyVerifyError(new errors.JWTClaimValidationFailed('iss', {})), 'invalid');
    assert.equal(classifyVerifyError(new errors.JOSEAlgNotAllowed('alg')), 'invalid');
    assert.equal(classifyVerifyError(new errors.JWKSNoMatchingKey()), 'invalid');
    assert.equal(classifyVerifyError(new InvalidTokenError('x')), 'invalid');
    assert.equal(classifyVerifyError(new errors.JWKSTimeout()), 'unavailable');
    assert.equal(classifyVerifyError(new errors.JOSEError('Expected 200 OK')), 'unavailable');
    assert.equal(classifyVerifyError(new TypeError('fetch failed')), 'unavailable');
    assert.equal(classifyVerifyError(new AuthUnavailableError('down')), 'unavailable');
  });

  await t.test('the 401 challenge names the error and, for MCP, the resource metadata', () => {
    assert.equal(bearerChallenge(), 'Bearer realm="sitemind"');
    assert.equal(
      bearerChallenge({ error: 'invalid_token', resourceMetadata: 'https://a/.well-known/oauth-protected-resource/mcp' }),
      'Bearer realm="sitemind", error="invalid_token", resource_metadata="https://a/.well-known/oauth-protected-resource/mcp"',
    );
  });
});

/** An `OidcClient` stand-in: tokens are names, verification is a lookup. */
function stubOidc(tokens: Record<string, Principal | 'down'>, refresh: () => Promise<{ access_token: string; refresh_token?: string }>) {
  let refreshes = 0;
  const oidc = {
    async verifyAccessToken(token: string) {
      const p = tokens[token];
      if (p === 'down') throw new AuthUnavailableError('down');
      if (!p) throw new InvalidTokenError('unknown');
      return { principal: p, expiresAt: 10_000_000 };
    },
    async refresh() { refreshes++; return refresh(); },
  } as unknown as OidcClient;
  return { oidc, refreshes: () => refreshes };
}

test('Auth — the authenticator', async (t) => {
  const KC_AUTH: AuthConfig = {
    provider: 'keycloak',
    keycloak: { issuer: 'https://kc', clientId: 'sitemind', audience: '', rolesClaim: 'realm_access.roles', publicUrl: 'https://ask', backchannelUrl: '' },
  };
  const alice = user('hr');

  await t.test('provider none: every API request is anonymous, whatever header it carries', async () => {
    const auth = new Authenticator({ auth: { provider: 'none', keycloak: null }, oidc: null, sessions: null, mcpToken: null, mcpTokenRoles: [], resourceMetadataUrl: null });
    const out = await auth.forApi({ authorization: 'Bearer whatever' });
    assert(out.ok && out.principal === ANONYMOUS);
  });

  await t.test('no credentials is anonymous; a bad Bearer token is a 401, never a quiet downgrade', async () => {
    const { oidc } = stubOidc({ good: alice, down: 'down' }, async () => ({ access_token: 'x' }));
    const auth = new Authenticator({ auth: KC_AUTH, oidc, sessions: new SessionStore(), mcpToken: null, mcpTokenRoles: [], resourceMetadataUrl: null });
    const none = await auth.forApi({});
    assert(none.ok && none.principal.kind === 'anonymous');
    const good = await auth.forApi({ authorization: 'Bearer good' });
    assert(good.ok && good.principal === alice);
    const bad = await auth.forApi({ authorization: 'Bearer forged' });
    assert(!bad.ok && bad.status === 401);
    assert.match(bad.challenge!, /error="invalid_token"/);
    assert.equal(bad.body.code, 'error.auth');
    const down = await auth.forApi({ authorization: 'Bearer down' });
    assert(!down.ok && down.status === 503 && down.body.code === 'error.authunavailable');
  });

  await t.test('an unknown session cookie is anonymous and is cleared', async () => {
    const { oidc } = stubOidc({}, async () => ({ access_token: 'x' }));
    const auth = new Authenticator({ auth: KC_AUTH, oidc, sessions: new SessionStore(), mcpToken: null, mcpTokenRoles: [], resourceMetadataUrl: null });
    const out = await auth.forApi({ cookie: 'sitemind_session=nope' });
    assert(out.ok && out.principal.kind === 'anonymous' && out.clearCookie);
  });

  await t.test('a session refreshes once for concurrent requests, and takes the new roles', async () => {
    let now = 0;
    const sessions = new SessionStore(() => now);
    const promoted = user('hr', 'engineering');
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const stub = stubOidc({ fresh: promoted }, async () => { await gate; return { access_token: 'fresh', refresh_token: 'r2' }; });
    const auth = new Authenticator({ auth: KC_AUTH, oidc: stub.oidc, sessions, mcpToken: null, mcpTokenRoles: [], resourceMetadataUrl: null, now: () => now });
    const s = sessions.create({ principal: alice, accessToken: 'old', accessExpiresAt: 60_000, refreshToken: 'r1', idToken: null, refreshExpiresIn: 1800 });
    now = 59_000;
    const both = Promise.all([auth.forApi({ cookie: `sitemind_session=${s.id}` }), auth.forApi({ cookie: `sitemind_session=${s.id}` })]);
    release();
    const [a, b] = await both;
    assert.equal(stub.refreshes(), 1);
    assert(a.ok && b.ok && a.principal === promoted && b.principal === promoted);
    assert.equal(s.refreshToken, 'r2');
  });

  await t.test('a refused refresh ends the session; an unreachable provider keeps it for the next try', async () => {
    let now = 0;
    const sessions = new SessionStore(() => now);
    let mode: 'refuse' | 'down' = 'down';
    const stub = stubOidc({}, async () => { throw mode === 'down' ? new AuthUnavailableError('down') : new InvalidTokenError('invalid_grant'); });
    const auth = new Authenticator({ auth: KC_AUTH, oidc: stub.oidc, sessions, mcpToken: null, mcpTokenRoles: [], resourceMetadataUrl: null, now: () => now });
    const s = sessions.create({ principal: alice, accessToken: 'old', accessExpiresAt: 1000, refreshToken: 'r', idToken: null, refreshExpiresIn: 1800 });
    now = 2000;
    const down = await auth.forApi({ cookie: `sitemind_session=${s.id}` });
    assert(down.ok && down.principal.kind === 'anonymous' && !down.clearCookie);
    assert.equal(sessions.get(s.id), s);
    mode = 'refuse';
    const refused = await auth.forApi({ cookie: `sitemind_session=${s.id}` });
    assert(refused.ok && refused.principal.kind === 'anonymous' && refused.clearCookie);
    assert.equal(sessions.get(s.id), null);
  });

  await t.test('MCP: the static token, an OAuth token, or a 401 that names the resource metadata', async () => {
    const { oidc } = stubOidc({ good: alice }, async () => ({ access_token: 'x' }));
    const meta = 'https://ask/.well-known/oauth-protected-resource/mcp';
    const auth = new Authenticator({ auth: KC_AUTH, oidc, sessions: new SessionStore(), mcpToken: 'static', mcpTokenRoles: ['engineering'], resourceMetadataUrl: meta });
    const machine = await auth.forMcp({ authorization: 'Bearer static' });
    assert(machine.ok && machine.principal.kind === 'machine' && machine.principal.roles.has('engineering'));
    const oauth = await auth.forMcp({ authorization: 'Bearer good' });
    assert(oauth.ok && oauth.principal === alice);
    const none = await auth.forMcp({});
    assert(!none.ok && none.status === 401 && none.challenge === `Bearer realm="sitemind", resource_metadata="${meta}"`);
    const bad = await auth.forMcp({ authorization: 'Bearer forged' });
    assert(!bad.ok && bad.status === 401 && bad.challenge!.includes('invalid_token') && bad.challenge!.includes(meta));
    // A session cookie is not an MCP credential.
    const cookie = await auth.forMcp({ cookie: 'sitemind_session=x' });
    assert(!cookie.ok);
  });

  await t.test('MCP under provider none: only the static token, with the old body', async () => {
    const auth = new Authenticator({ auth: { provider: 'none', keycloak: null }, oidc: null, sessions: null, mcpToken: 'static', mcpTokenRoles: [], resourceMetadataUrl: null });
    assert((await auth.forMcp({ authorization: 'Bearer static' })).ok);
    const bad = await auth.forMcp({ authorization: 'Bearer jwt.looking.thing' });
    assert(!bad.ok && bad.challenge === null && bad.body.error === 'Invalid token.');
  });
});

/**
 * The demo realm shows "groups decide who, roles decide what": `dave` holds no
 * role himself and gets `hr` from the group `HR`. Checked against Keycloak
 * 26.4.0 when it was added (his generated access token carried
 * `realm_access.roles: [..., "hr"]`); this keeps the export from losing the
 * group, its role, or his membership without anyone running Keycloak again.
 */
test('Auth — the demo realm has a group that hands out a role', async () => {
  const { readFileSync } = await import('node:fs');
  const realm = JSON.parse(readFileSync(new URL('../deploy/keycloak/sitemind-realm.json', import.meta.url), 'utf8')) as {
    roles: { realm: { name: string }[] };
    groups: { name: string; path: string; realmRoles: string[] }[];
    users: { username: string; realmRoles?: string[]; groups?: string[] }[];
  };
  const hr = realm.groups.find((g) => g.name === 'HR');
  assert(hr, 'the group HR is gone');
  assert.deepEqual(hr.realmRoles, ['hr']);
  assert(realm.roles.realm.some((r) => r.name === 'hr'));
  const dave = realm.users.find((u) => u.username === 'dave');
  assert(dave, 'the demo user dave is gone');
  assert.deepEqual(dave.groups, [hr.path]);
  assert(!dave.realmRoles?.includes('hr'), 'dave must get hr from the group, not directly');
  // And the demo config gives that role a source.
  const compose = JSON.parse(readFileSync(new URL('../deploy/sitemind.compose.json', import.meta.url), 'utf8')) as {
    sources: { id: string; roles?: string[] }[];
  };
  assert(compose.sources.some((s) => s.roles?.includes('hr')));
});

test('Auth — Keycloak addresses per host', async (t) => {
  // The issuer is the URL the browser uses, port included; on one Pi port
  // 8080 belonged to another project, so the committed compose config named
  // the wrong issuer there. SITEMIND_KEYCLOAK_ISSUER, _BACKCHANNEL_URL and
  // SITEMIND_PUBLIC_URL override it per host.
  const kc = () => ({ issuer: 'http://localhost:8080/realms/s', backchannelUrl: '', publicUrl: 'http://localhost:4173' });
  const env = (vars: Record<string, string>) => (name: string) => vars[name];

  await t.test('applyKeycloakEnv: a set variable wins over the config file', () => {
    const out = kc();
    applyKeycloakEnv(out, env({ KEYCLOAK_ISSUER: ' http://localhost:18080/realms/s ', PUBLIC_URL: 'https://sm.example' }));
    assert.deepEqual(out, { issuer: 'http://localhost:18080/realms/s', backchannelUrl: '', publicUrl: 'https://sm.example' });
  });

  await t.test('applyKeycloakEnv: unset leaves the config alone', () => {
    const out = kc();
    applyKeycloakEnv(out, env({}));
    assert.deepEqual(out, kc());
  });

  await t.test('applyKeycloakEnv: set but empty is an error, not a silent fallback', () => {
    assert.throws(() => applyKeycloakEnv(kc(), env({ KEYCLOAK_ISSUER: '  ' })), /SITEMIND_KEYCLOAK_ISSUER is set but empty/);
  });

  await t.test('readAuth: the override is validated like the config value', () => {
    const before = process.env.SITEMIND_KEYCLOAK_ISSUER;
    process.env.SITEMIND_KEYCLOAK_ISSUER = 'localhost:18080/realms/s';
    try {
      assert.throws(() => readAuth({ provider: 'keycloak', keycloak: {
        issuer: 'http://localhost:8080/realms/s', clientId: 'sitemind', publicUrl: 'http://localhost:4173',
      } }, [], 'cfg'), /auth\.keycloak\.issuer/);
    } finally {
      if (before === undefined) delete process.env.SITEMIND_KEYCLOAK_ISSUER; else process.env.SITEMIND_KEYCLOAK_ISSUER = before;
    }
  });

  await t.test('readAuth: a Keycloak variable under provider none is an error', () => {
    const before = process.env.SITEMIND_PUBLIC_URL;
    process.env.SITEMIND_PUBLIC_URL = 'https://sm.example';
    try {
      assert.throws(() => readAuth({ provider: 'none' }, [], 'cfg'), /SITEMIND_PUBLIC_URL is set, but auth.provider is "none"/);
    } finally {
      if (before === undefined) delete process.env.SITEMIND_PUBLIC_URL; else process.env.SITEMIND_PUBLIC_URL = before;
    }
  });
});
