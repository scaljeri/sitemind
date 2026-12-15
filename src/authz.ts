/**
 * The source choice from `?sources=a,b`. If it is absent it means everything —
 * and that is deliberately not the same as an empty list. An id that does not
 * (or no longer does) exist is dropped instead of returning zero results for it:
 * sources come and go, shared links stay. Everything selected is no filter either.
 */
export function readSourceFilter(raw: unknown, knownIds: Iterable<string>): Set<string> | null {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== 'string' || !value.trim()) return null;
  const known = new Set(knownIds);
  const chosen = new Set(value.split(',').map((k) => k.trim()).filter((k) => known.has(k)));
  return chosen.size === 0 || chosen.size === known.size ? null : chosen;
}

interface RoleScopedSource {
  id: string;
  roles?: readonly string[];
}

export interface SourceAccess {
  roles: ReadonlySet<string>;
  overrides: Readonly<Record<string, readonly string[]>>;
}

/**
 * Extracts Keycloak roles from an OIDC ID token's claims and/or the access token
 * returned by the authenticated token-endpoint exchange.
 *
 * Keycloak puts `realm_access.roles` and `resource_access[clientId].roles` in
 * the access token by default and only in the ID token when a protocol mapper
 * includes them there. Reading both (plus a flat `roles` claim for custom
 * mappers) works out of the box without extra Keycloak mapper configuration.
 */
export function extractKeycloakRoles(
  claims: Record<string, unknown> | undefined,
  accessToken: string | undefined,
  clientId: string,
): string[] {
  const roles = new Set<string>();
  const collect = (payload: Record<string, unknown> | undefined) => {
    if (!payload) return;
    addStrings(roles, payload.roles);
    const realmAccess = asRecord(payload.realm_access);
    if (realmAccess) addStrings(roles, realmAccess.roles);
    const resourceAccess = asRecord(payload.resource_access);
    const clientAccess = resourceAccess ? asRecord(resourceAccess[clientId]) : undefined;
    if (clientAccess) addStrings(roles, clientAccess.roles);
  };
  collect(claims);
  if (accessToken) collect(decodeJwtPayload(accessToken));
  return [...roles].sort();
}

/** Comma-separated role names from an environment variable. */
export function parseRoleList(raw: string | undefined, envName: string): string[] {
  if (!raw || !raw.trim()) return [];
  const roles = new Set<string>();
  for (const part of raw.split(',')) {
    const role = part.trim();
    if (!role) throw new Error(`${envName} contains an empty role name.`);
    roles.add(role);
  }
  return [...roles];
}

/**
 * Parses `KEYCLOAK_SOURCE_ROLES`, formatted as `sourceId:role1|role2,other:role3`.
 *
 * Comma separates sources, `:` separates the source id from its allowed roles,
 * and `|` separates multiple roles for the same source (any one grants access).
 */
export function parseSourceRolesEnv(raw: string | undefined): Record<string, string[]> {
  if (!raw || !raw.trim()) return {};
  const result: Record<string, string[]> = {};
  for (const entry of raw.split(',')) {
    const trimmed = entry.trim();
    if (!trimmed) throw new Error('KEYCLOAK_SOURCE_ROLES contains an empty entry.');
    const colon = trimmed.indexOf(':');
    if (colon <= 0 || colon === trimmed.length - 1) {
      throw new Error(
        `KEYCLOAK_SOURCE_ROLES entry "${trimmed}" must have the form "sourceId:role" or "sourceId:role1|role2".`,
      );
    }
    const sourceId = trimmed.slice(0, colon).trim();
    const roleParts = trimmed.slice(colon + 1).split('|');
    if (!sourceId) throw new Error(`KEYCLOAK_SOURCE_ROLES entry "${trimmed}" has an empty source id.`);
    const roles = new Set<string>(result[sourceId] ?? []);
    for (const part of roleParts) {
      const role = part.trim();
      if (!role) {
        throw new Error(`KEYCLOAK_SOURCE_ROLES entry "${trimmed}" contains an empty role name.`);
      }
      roles.add(role);
    }
    result[sourceId] = [...roles];
  }
  return result;
}

/**
 * App-level gate: when `requiredRoles` is empty every signed-in user may enter;
 * otherwise the user must hold at least one of the required roles.
 */
export function canAccessApp(userRoles: ReadonlySet<string> | null, requiredRoles: readonly string[]): boolean {
  if (userRoles === null || requiredRoles.length === 0) return true;
  return requiredRoles.some((role) => userRoles.has(role));
}

/** Effective role list for one source (`KEYCLOAK_SOURCE_ROLES` overrides config/API roles for that source). */
function sourceRolesFor(
  source: RoleScopedSource,
  envSourceRoles: Readonly<Record<string, readonly string[]>>,
): readonly string[] {
  if (Object.hasOwn(envSourceRoles, source.id)) return envSourceRoles[source.id]!;
  return source.roles ?? [];
}

/**
 * Source-level gate: a source with no roles is open to every user who can enter
 * the app; a source with roles requires at least one matching role.
 */
export function canAccessSource(
  source: RoleScopedSource,
  userRoles: ReadonlySet<string> | null,
  envSourceRoles: Readonly<Record<string, readonly string[]>>,
): boolean {
  if (userRoles === null) return true;
  const required = sourceRolesFor(source, envSourceRoles);
  if (required.length === 0) return true;
  return required.some((role) => userRoles.has(role));
}

export function allowedSourceIds(
  sources: readonly RoleScopedSource[],
  userRoles: ReadonlySet<string> | null,
  envSourceRoles: Readonly<Record<string, readonly string[]>>,
): string[] {
  return sources
    .filter((source) => canAccessSource(source, userRoles, envSourceRoles))
    .map((source) => source.id);
}

/**
 * Computes the SQL source filter for `/api/search` and `/api/ask` while
 * enforcing per-source roles.
 *
 * Only a request without login may search without a filter. Returns an empty `Set` when the user has no
 * permitted sources (or explicitly asked only for restricted sources); callers
 * must return empty results immediately instead of querying the store.
 */
export function resolveSourceFilter(
  requested: unknown,
  allSources: readonly RoleScopedSource[],
  userRoles: ReadonlySet<string> | null,
  envSourceRoles: Readonly<Record<string, readonly string[]>>,
): Set<string> | null {
  const allowed = allowedSourceIds(allSources, userRoles, envSourceRoles);
  if (userRoles === null) return readSourceFilter(requested, allowed);
  if (allowed.length === allSources.length) return readSourceFilter(requested, allowed) ?? new Set(allowed);

  if (allowed.length === 0) return new Set();

  requested = Array.isArray(requested) ? requested[0] : requested;
  if (typeof requested === 'string' && requested.trim()) {
    const allowedSet = new Set(allowed);
    const allIds = new Set(allSources.map((s) => s.id));
    const parts = requested.split(',').map((s) => s.trim()).filter(Boolean);
    const permitted = parts.filter((id) => allowedSet.has(id));
    if (permitted.length > 0) return new Set(permitted);
    // If the user asked explicitly for an existing restricted source (and
    // nothing permitted), return empty instead of falling back to other sources.
    if (parts.some((id) => allIds.has(id))) return new Set();
  }
  return new Set(allowed);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function addStrings(target: Set<string>, value: unknown): void {
  if (!Array.isArray(value)) return;
  for (const item of value) {
    if (typeof item === 'string' && item.trim()) target.add(item.trim());
  }
}

function decodeJwtPayload(token: string): Record<string, unknown> | undefined {
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[1]) return undefined;
  try {
    return asRecord(JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')));
  } catch {
    return undefined;
  }
}
