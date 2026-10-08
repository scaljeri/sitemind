/**
 * Who is asking, and what they may see — without Fastify, without a store,
 * without a network.
 *
 * The same rule as `request.ts`: every decision here is a function with an
 * input and an outcome, so each one is pinned down by a unit test rather than
 * by an app started around it. The token checks that need a key set live in
 * `oidc.ts`; the cookie and the session in `session.ts`; the wiring in
 * `routes/auth.ts`.
 *
 * The one rule everything below serves: **an invisible source behaves exactly
 * like a source that does not exist.** Not "forbidden", not an empty result
 * with a different message — the same answer a typo would get. Anything else
 * tells an anonymous visitor that an "hr" source exists and how many pages it
 * holds.
 */
import { HELP_SOURCE_ID, type Source } from './config.js';

/** Who a request is from. `roles` is what source visibility is decided on. */
export interface Principal {
  kind: 'anonymous' | 'user' | 'machine';
  /** `sub` of the token, or a fixed name for the static MCP token. */
  subject: string | null;
  /** What the header shows: `name`, else `preferred_username`, else `sub`. */
  name: string | null;
  roles: ReadonlySet<string>;
}

export const ANONYMOUS: Principal = Object.freeze({
  kind: 'anonymous',
  subject: null,
  name: null,
  roles: new Set<string>(),
});

/**
 * Which sources this principal may see.
 *
 * `null` when it sees all of them, and that is deliberate rather than a
 * shortcut: `null` is what the search query reads as "no filter", which keeps
 * the cheap query without joins for everybody who sees everything — under
 * provider `none`, that is every request. A set otherwise, possibly empty: an
 * anonymous visitor on an installation where every source carries roles sees
 * nothing, and an empty set is exactly "search in nothing".
 *
 * A source without `roles` is visible to everyone, anonymous included; one
 * with roles to whoever holds at least one of them.
 */
export function visibleSources(sources: readonly Source[], principal: Principal): Set<string> | null {
  const visible = sources.filter((s) => !s.roles || s.roles.some((r) => principal.roles.has(r)));
  return visible.length === sources.length ? null : new Set(visible.map((s) => s.id));
}

/** May this principal see this one source? Same rule as `visibleSources`. */
export function canSee(visible: ReadonlySet<string> | null, sourceId: string): boolean {
  return visible === null || visible.has(sourceId);
}

/**
 * The filter that goes into the search query: what was asked for, within
 * what may be seen.
 *
 * `requested` has already been read against the *visible* ids (see
 * `readSourceFilter`), so an invisible id fell out the same way a nonexistent
 * one does. `null` means "everything" on both sides — and "everything" for
 * somebody who cannot see every source is the visible set, never `null`, or
 * "All sources" in the picker would search the ones the picker hides.
 */
export function effectiveFilter(
  requested: Set<string> | null,
  visible: Set<string> | null,
): Set<string> | null {
  if (visible === null) return requested;
  if (requested === null) return new Set(visible);
  return new Set([...requested].filter((id) => visible.has(id)));
}

/**
 * The filter that goes into the search query, with the built-in help added.
 *
 * The help has no roles and no row in the picker, so neither the visible set
 * nor `?sources=` can name it; it is added here, after both, so a subset
 * selection, a restricted visitor and an anonymous one all keep it. `null`
 * stays `null`: "no filter" already includes it. With `help` off nothing is
 * added — its pages are gone by then anyway, and an id nobody can search
 * should not ride along.
 *
 * Only for the search itself. "Everything selected = no `sources` parameter"
 * is decided before this, on the configured sources alone, so the help can
 * never make a selection look partial.
 */
export function withHelpSource(filter: Set<string> | null, help: boolean): Set<string> | null {
  if (filter === null || !help) return filter;
  return new Set([...filter, HELP_SOURCE_ID]);
}

/** `canSee`, with the built-in help readable by everyone (`sitemind_get_page`). */
export function canRead(visible: ReadonlySet<string> | null, sourceId: string, help: boolean): boolean {
  return canSee(visible, sourceId) || (help && sourceId === HELP_SOURCE_ID);
}

/** The ids of the sources this principal may see, in config order. */
export function visibleIds(sources: readonly Source[], visible: ReadonlySet<string> | null): string[] {
  return sources.filter((s) => canSee(visible, s.id)).map((s) => s.id);
}

/**
 * Roles from a token payload, at a dotted path: `realm_access.roles`, or
 * `resource_access.sitemind.roles` for client roles.
 *
 * Anything that is not a list of strings yields no roles rather than an
 * error: a token without the claim is a user without roles, and that user
 * still sees every source that needs none. A single string counts as one
 * role, because some mappers emit one when there is only one.
 */
export function rolesFromClaims(payload: Record<string, unknown>, path: string): string[] {
  let node: unknown = payload;
  for (const part of path.split('.')) {
    if (typeof node !== 'object' || node === null || Array.isArray(node)) return [];
    // `Object.hasOwn`: `__proto__` or `constructor` in a configured path must
    // not walk into the prototype.
    if (!Object.hasOwn(node, part)) return [];
    node = (node as Record<string, unknown>)[part];
  }
  if (typeof node === 'string') return node ? [node] : [];
  if (!Array.isArray(node)) return [];
  return node.filter((r): r is string => typeof r === 'string' && r.length > 0);
}

/**
 * Was this token meant for SiteMind?
 *
 * Keycloak puts a client in `aud` only through an audience mapper, and a
 * token the `sitemind` client obtained for itself names it in `azp` instead
 * (its `aud` is usually just `account`). So: accepted when `aud` contains
 * the configured audience (default: the client id) — how a token minted for
 * an MCP client or a script is recognised — *or* when `azp` is the client
 * id — the browser login's own tokens.
 *
 * Not "any token from this realm": a token some other application in the
 * realm obtained for itself would otherwise open SiteMind with that user's
 * roles, which is exactly what an audience is for.
 */
export function audienceAccepted(
  payload: { aud?: unknown; azp?: unknown },
  expected: { audience: string; clientId: string },
): boolean {
  const audience = expected.audience || expected.clientId;
  const aud = typeof payload.aud === 'string' ? [payload.aud] : Array.isArray(payload.aud) ? payload.aud : [];
  if (aud.includes(audience)) return true;
  return payload.azp === expected.clientId;
}

/**
 * Is this an access token, as opposed to another token Keycloak signs with
 * the same key?
 *
 * An ID token for the `sitemind` client has `aud: sitemind` and
 * `azp: sitemind` and would pass the audience check — but it is a statement
 * about a login, not a grant, and it is handed to the browser. Keycloak marks
 * its tokens with a `typ` claim (`Bearer`, `ID`, `Refresh`, `Logout`); when
 * the claim is there, only `Bearer` is accepted.
 */
export function isAccessToken(payload: { typ?: unknown }): boolean {
  return payload.typ === undefined || String(payload.typ).toLowerCase() === 'bearer';
}

/** The name the header shows. */
export function displayName(payload: Record<string, unknown>): string | null {
  for (const key of ['name', 'preferred_username', 'email', 'sub']) {
    const value = payload[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}

/** A verified token payload as a principal. */
export function principalFromClaims(payload: Record<string, unknown>, rolesClaim: string): Principal {
  return {
    kind: 'user',
    subject: typeof payload.sub === 'string' ? payload.sub : null,
    name: displayName(payload),
    roles: new Set(rolesFromClaims(payload, rolesClaim)),
  };
}

/**
 * The static MCP token as a principal.
 *
 * It is a shared secret and identifies no one, so by default it sees what an
 * anonymous visitor sees: the sources without roles. `SITEMIND_MCP_TOKEN_ROLES`
 * (comma-separated) gives it roles explicitly — a decision written down in
 * the deployment, not a default somebody inherits.
 */
export function mcpTokenPrincipal(roles: readonly string[]): Principal {
  return { kind: 'machine', subject: 'mcp-token', name: 'MCP token', roles: new Set(roles) };
}

/**
 * `SITEMIND_MCP_TOKEN_ROLES`, comma-separated. Set while nothing could use it
 * — no MCP token, or provider `none` where no source carries roles — is an
 * error: a variable that is set and does nothing cannot be told apart from
 * one that does not work.
 */
export function readMcpTokenRoles(
  raw: string | undefined,
  context: { provider: string; hasMcpToken: boolean },
): string[] {
  if (raw === undefined) return [];
  const roles = [...new Set(raw.split(',').map((r) => r.trim()).filter(Boolean))];
  if (!roles.length) {
    throw new Error('SITEMIND_MCP_TOKEN_ROLES is set but holds no role names; leave it out or list roles, comma-separated.');
  }
  if (!context.hasMcpToken) {
    throw new Error('SITEMIND_MCP_TOKEN_ROLES is set without SITEMIND_MCP_TOKEN; the roles belong to that token.');
  }
  if (context.provider === 'none') {
    throw new Error(
      'SITEMIND_MCP_TOKEN_ROLES is set while auth.provider is "none"; no source can carry roles then, ' +
        'so the variable would do nothing. Remove it, or configure a provider.',
    );
  }
  return roles;
}

/**
 * Where to go after logging in: a path on this site, never somewhere else.
 *
 * `returnTo` comes from the query string, so it is attacker-chosen. `//evil`
 * and `/\evil` are protocol-relative URLs to another host in a browser's
 * eyes, and `https://evil` is an open redirect with SiteMind's name on the
 * login link. Anything that is not a plain absolute path becomes `/`.
 */
export function safeReturnTo(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.startsWith('/')) return '/';
  if (raw.startsWith('//') || raw.startsWith('/\\')) return '/';
  // Control characters (a CR/LF in a Location header, a tab browsers strip).
  if (/[\u0000-\u001f\u007f]/.test(raw)) return '/';
  if (raw.length > 2000) return '/';
  try {
    const url = new URL(raw, 'http://sitemind.invalid');
    if (url.origin !== 'http://sitemind.invalid') return '/';
    const out = url.pathname + url.search + url.hash;
    // Check the *normalised* path as well: `/..//evil.example` passes the
    // checks above and collapses into `//evil.example`, protocol-relative to
    // another host — an open redirect from the login callback.
    return out.startsWith('//') || out.startsWith('/\\') ? '/' : out;
  } catch {
    return '/';
  }
}

/**
 * The `WWW-Authenticate` value of a 401 (RFC 6750). `resource_metadata`
 * (RFC 9728) is what lets an MCP client find the authorization server from
 * the 401 alone; the browser API leaves it out.
 */
export function bearerChallenge(options: { error?: 'invalid_token'; description?: string; resourceMetadata?: string } = {}): string {
  const parts = ['realm="sitemind"'];
  if (options.error) parts.push(`error="${options.error}"`);
  if (options.description) parts.push(`error_description="${options.description.replace(/["\\]/g, '')}"`);
  if (options.resourceMetadata) parts.push(`resource_metadata="${options.resourceMetadata}"`);
  return `Bearer ${parts.join(', ')}`;
}

/**
 * Which main-port routes resolve a principal: the ones that return chunk,
 * page or source data. Not the upload routes and not the reconnect, which
 * carry the write token in the same `Authorization` header — reading that as
 * a JWT would turn every upload into a 401.
 */
export const PRINCIPAL_ROUTES: ReadonlySet<string> = new Set([
  '/api/config', '/api/stats', '/api/status', '/api/search', '/api/ask',
]);

export interface ScopedSourceCount { id: string; title: string; pages: number }

/**
 * `stats()` for one principal: only the visible sources, and totals that add
 * up to exactly those. Unscoped totals would say "the index holds 900 pages"
 * beside a list that adds up to 40 — an existence leak by arithmetic.
 *
 * `perSource` is only consulted when something is hidden (it is the
 * expensive count over the chunks); under provider `none` it is never called.
 */
export function scopeIndexStats<T extends {
  pages: number; chunks: number; sources: ScopedSourceCount[]; lastIndexedAt: number | null;
}>(
  stats: T,
  visible: ReadonlySet<string> | null,
  perSource: () => { id: string; chunks: number; lastUpload: number | null }[],
): T {
  if (visible === null) return stats;
  const sources = stats.sources.filter((s) => visible.has(s.id));
  const rows = perSource().filter((r) => visible.has(r.id));
  const last = rows.reduce<number | null>((m, r) => (r.lastUpload !== null && (m === null || r.lastUpload > m) ? r.lastUpload : m), null);
  return {
    ...stats,
    sources,
    pages: sources.reduce((n, s) => n + s.pages, 0),
    chunks: rows.reduce((n, r) => n + r.chunks, 0),
    lastIndexedAt: last,
  };
}

/**
 * The statistics page's rows for one principal. A row for a source that has
 * left the config (`inConfig: false`) has no roles to decide on, so it is
 * shown only to whoever sees everything.
 */
export function scopeSourceRows<T extends { id: string }>(rows: T[], visible: ReadonlySet<string> | null): T[] {
  return visible === null ? rows : rows.filter((r) => visible.has(r.id));
}

/**
 * Is there anything for the visitor's browser to say about logging in?
 * `hiddenSources` is the "log in to see more" hint: only for an anonymous
 * visitor, and only when there is something to see — a count would itself
 * leak, so it is a yes or no.
 */
export function authSummary(
  provider: string,
  principal: Principal,
  sources: readonly Source[],
  visible: ReadonlySet<string> | null,
): { provider: string; user: { name: string | null } | null; hiddenSources: boolean } {
  return {
    provider,
    user: principal.kind === 'user' ? { name: principal.name } : null,
    hiddenSources: provider !== 'none' && principal.kind === 'anonymous' && sources.some((s) => !canSee(visible, s.id)),
  };
}
