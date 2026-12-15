import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  allowedSourceIds,
  canAccessApp,
  canAccessSource,
  extractKeycloakRoles,
  parseRoleList,
  parseSourceRolesEnv,
  resolveSourceFilter,
} from '../src/authz.js';
import { authConfigFromEnv } from '../src/auth-config.js';
import { readSources } from '../src/config.js';
import { readSourceRegistration } from '../src/source.js';

function fakeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.sig`;
}

test('Role-based access control — pure rules', async (t) => {
  await t.test('extractKeycloakRoles combines realm, client and flat roles from ID and access tokens', () => {
    const idClaims = {
      sub: 'u1',
      roles: ['custom-role'],
      realm_access: { roles: ['sitemind-user'] },
    };
    const accessToken = fakeJwt({
      realm_access: { roles: ['sitemind-user', 'jira'] },
      resource_access: {
        sitemind: { roles: ['hr'] },
        other: { roles: ['ignored-client-role'] },
      },
    });
    assert.deepEqual(
      extractKeycloakRoles(idClaims, accessToken, 'sitemind'),
      ['custom-role', 'hr', 'jira', 'sitemind-user'],
    );
    assert.deepEqual(extractKeycloakRoles(undefined, 'not-a-jwt', 'sitemind'), []);
  });

  await t.test('parseRoleList and parseSourceRolesEnv parse valid values and reject malformed entries', () => {
    assert.deepEqual(parseRoleList(undefined, 'KEYCLOAK_REQUIRED_ROLES'), []);
    assert.deepEqual(parseRoleList('  ', 'KEYCLOAK_REQUIRED_ROLES'), []);
    assert.deepEqual(parseRoleList(' sitemind-user, admin , sitemind-user ', 'KEYCLOAK_REQUIRED_ROLES'), ['sitemind-user', 'admin']);
    assert.throws(() => parseRoleList('a,,b', 'KEYCLOAK_REQUIRED_ROLES'), /empty role/);

    assert.deepEqual(parseSourceRolesEnv(undefined), {});
    assert.deepEqual(parseSourceRolesEnv('jira:jira, hr:hr|admin'), {
      jira: ['jira'],
      hr: ['hr', 'admin'],
    });
    assert.throws(() => parseSourceRolesEnv('jira'), /sourceId:role/);
    assert.throws(() => parseSourceRolesEnv('jira:'), /sourceId:role/);
    assert.throws(() => parseSourceRolesEnv(':jira'), /sourceId:role/);
    assert.throws(() => parseSourceRolesEnv('jira:a||b'), /empty role/);
  });

  await t.test('canAccessApp allows all when no roles are required, and enforces membership otherwise', () => {
    assert.equal(canAccessApp(null, ['admin']), true, 'auth disabled is unrestricted');
    assert.equal(canAccessApp(new Set(), []), true, 'no required roles allows any logged-in user');
    assert.equal(canAccessApp(new Set(['viewer']), ['admin', 'editor']), false);
    assert.equal(canAccessApp(new Set(['editor']), ['admin', 'editor']), true);
  });

  await t.test('canAccessSource and allowedSourceIds support open + restricted sources and env overrides', () => {
    const sources = [
      { id: 'docs' },
      { id: 'jira', roles: ['jira'] },
      { id: 'hr', roles: ['hr'] },
    ];
    const envOverrides = { hr: ['hr', 'admin'] };

    // No roles configured on docs → open to every logged-in user; jira needs jira; hr overridden to hr|admin.
    assert.deepEqual(allowedSourceIds(sources, new Set(), envOverrides), ['docs']);
    assert.deepEqual(allowedSourceIds(sources, new Set(['jira']), envOverrides), ['docs', 'jira']);
    assert.deepEqual(allowedSourceIds(sources, new Set(['admin']), envOverrides), ['docs', 'hr']);
    assert.deepEqual(allowedSourceIds(sources, null, envOverrides), ['docs', 'jira', 'hr']);
    assert.equal(canAccessSource(sources[1]!, new Set(['docs']), {}), false);
  });

  await t.test('resolveSourceFilter never returns null when the user cannot read all sources', () => {
    const sources = [{ id: 'docs' }, { id: 'jira', roles: ['jira'] }];

    // A logged-in reader gets a closed set even when every current source is allowed.
    assert.deepEqual(resolveSourceFilter(undefined, sources, new Set(['jira']), {}), new Set(['docs', 'jira']));
    assert.deepEqual(resolveSourceFilter(undefined, [], new Set(), {}), new Set());
    assert.deepEqual(resolveSourceFilter('jira', sources, new Set(['jira']), {}), new Set(['jira']));

    // User without jira role: unfiltered narrows to docs; asking only for jira yields empty Set.
    assert.deepEqual(resolveSourceFilter(undefined, sources, new Set(['sitemind-user']), {}), new Set(['docs']));
    assert.deepEqual(resolveSourceFilter('jira', sources, new Set(['sitemind-user']), {}), new Set());
    assert.deepEqual(resolveSourceFilter('docs,jira', sources, new Set(['sitemind-user']), {}), new Set(['docs']));
    // Unknown stale source id falls back to allowed sources (shared links keep working).
    assert.deepEqual(resolveSourceFilter('deleted-source', sources, new Set(['sitemind-user']), {}), new Set(['docs']));

    // User with zero allowed sources always gets an empty Set.
    const allRestricted = [{ id: 'jira', roles: ['jira'] }];
    assert.deepEqual(resolveSourceFilter(undefined, allRestricted, new Set(), {}), new Set());
  });

  await t.test('authConfigFromEnv parses KEYCLOAK_REQUIRED_ROLES and KEYCLOAK_SOURCE_ROLES', () => {
    const cfg = authConfigFromEnv({
      KEYCLOAK_ENABLED: 'true',
      KEYCLOAK_ISSUER_URL: 'https://keycloak.example/realms/site',
      KEYCLOAK_CLIENT_ID: 'sitemind',
      KEYCLOAK_CLIENT_SECRET: 'client-secret',
      KEYCLOAK_REDIRECT_URI: 'https://site.example/auth/callback',
      SITEMIND_AUTH_SESSION_SECRET: 'a'.repeat(32),
      KEYCLOAK_REQUIRED_ROLES: 'sitemind-user, admin',
      KEYCLOAK_SOURCE_ROLES: 'jira:jira,hr:hr|admin',
    });
    assert.deepEqual(cfg?.requiredRoles, ['sitemind-user', 'admin']);
    assert.deepEqual(cfg?.sourceRoles, { jira: ['jira'], hr: ['hr', 'admin'] });
  });

  await t.test('readSources and readSourceRegistration validate optional roles arrays', () => {
    assert.deepEqual(
      readSources([{ id: 'jira', title: 'Jira', roles: ['jira', ' jira ', 'admin'] }]),
      [{ id: 'jira', title: 'Jira', roles: ['jira', 'admin'] }],
    );
    assert.deepEqual(
      readSources([{ id: 'docs', title: 'Docs', roles: [] }]),
      [{ id: 'docs', title: 'Docs' }],
    );
    assert.throws(() => readSources([{ id: 'jira', title: 'Jira', roles: 'jira' }]), /array of non-empty/);
    assert.throws(() => readSources([{ id: 'jira', title: 'Jira', roles: [''] }]), /array of non-empty/);

    const reg = readSourceRegistration({ id: 'hr', title: 'HR', roles: ['hr', 'admin'] });
    assert.deepEqual(reg, { id: 'hr', title: 'HR', roles: ['hr', 'admin'] });
  });
});
