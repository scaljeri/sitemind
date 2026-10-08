/**
 * Which principal a request carries, from its headers alone.
 *
 * No Fastify: input is the `Authorization` and `Cookie` headers, output is a
 * principal or the exact refusal (status, challenge, body). That makes every
 * branch below testable with a stub identity provider and no app around it.
 *
 * Three rules shape it.
 *
 * - **No credentials is anonymous; bad credentials is a 401.** A Bearer token
 *   that does not verify is never quietly downgraded to anonymous: a script
 *   whose token expired would otherwise get answers from the public sources
 *   only and conclude the restricted ones say nothing.
 * - **An unreachable identity provider is a 503, not a 401.** The token may
 *   be fine; a 401 would send the client to log in again against a server
 *   that is down.
 * - **A session cookie that no longer works is anonymous, not a 401.** It
 *   expires by design; the browser then sees the public sources and the
 *   login button, which is the right next step.
 */
import type { AuthConfig } from './config.js';
import { ANONYMOUS, bearerChallenge, mcpTokenPrincipal, type Principal } from './auth.js';
import { AuthUnavailableError, classifyVerifyError, type OidcClient } from './oidc.js';
import { needsRefresh, readCookie, SESSION_COOKIE, type Session, type SessionStore } from './session.js';
import { bearerToken, tokenMatches } from './request.js';

export type AuthOutcome =
  | { ok: true; principal: Principal; session: Session | null; clearCookie: boolean }
  | { ok: false; status: 401 | 503; challenge: string | null; body: { message: string; code?: string; error?: string } };

export interface AuthenticatorDeps {
  auth: AuthConfig;
  oidc: OidcClient | null;
  sessions: SessionStore | null;
  /** The static read token for `/mcp`; `null` when it is not set. */
  mcpToken: string | null;
  mcpTokenRoles: readonly string[];
  /** RFC 9728 metadata URL for the MCP 401; `null` without an OAuth provider. */
  resourceMetadataUrl: string | null;
  now?: () => number;
}

interface Headers { authorization?: unknown; cookie?: unknown }

export class Authenticator {
  private readonly now: () => number;
  constructor(private readonly deps: AuthenticatorDeps) {
    this.now = deps.now ?? Date.now;
  }

  get provider(): string { return this.deps.auth.provider; }

  /** The website's own API: `/api/config`, `/api/search`, `/api/ask` and the rest of `PRINCIPAL_ROUTES`. */
  async forApi(headers: Headers): Promise<AuthOutcome> {
    const { oidc, sessions } = this.deps;
    // Provider `none`: nobody logs in, and an `Authorization` header means
    // what it meant before this existed — nothing on these routes.
    if (!oidc || !sessions) return { ok: true, principal: ANONYMOUS, session: null, clearCookie: false };

    const token = bearerToken(headers.authorization);
    if (token !== null) return this.verifyBearer(token, null);

    const cookie = readCookie(headers.cookie, SESSION_COOKIE);
    if (!cookie) return { ok: true, principal: ANONYMOUS, session: null, clearCookie: false };
    const session = sessions.get(cookie);
    if (!session) return { ok: true, principal: ANONYMOUS, session: null, clearCookie: true };
    return this.fromSession(session);
  }

  /**
   * `/mcp`: the static token, or — with an OAuth provider — a Bearer access
   * token. Never anonymous: `/mcp` has always demanded a token, and an agent
   * without one gets the 401 whose `resource_metadata` tells it where to get one.
   */
  async forMcp(headers: Headers): Promise<AuthOutcome> {
    const token = bearerToken(headers.authorization);
    if (token !== null && tokenMatches(token, this.deps.mcpToken)) {
      return { ok: true, principal: mcpTokenPrincipal(this.deps.mcpTokenRoles), session: null, clearCookie: false };
    }
    if (token !== null && this.deps.oidc) return this.verifyBearer(token, this.deps.resourceMetadataUrl);
    return {
      ok: false,
      status: 401,
      challenge: this.deps.oidc ? bearerChallenge({ resourceMetadata: this.deps.resourceMetadataUrl ?? undefined }) : null,
      body: { error: 'Invalid token.', message: 'Invalid token.' },
    };
  }

  private async verifyBearer(token: string, resourceMetadata: string | null): Promise<AuthOutcome> {
    try {
      const { principal } = await this.deps.oidc!.verifyAccessToken(token);
      return { ok: true, principal, session: null, clearCookie: false };
    } catch (err) {
      return refusal(err, resourceMetadata);
    }
  }

  /** The session's principal, refreshing its access token first when it is about to run out. */
  private async fromSession(session: Session): Promise<AuthOutcome> {
    const { sessions } = this.deps;
    if (needsRefresh(session, this.now())) {
      if (session.refreshToken) {
        // One refresh per session at a time: a page fires several requests at
        // once, and a refresh token that rotates is spent by the first.
        session.refreshing ??= this.refresh(session).finally(() => { session.refreshing = null; });
        await session.refreshing;
      }
      if (!sessions!.get(session.id)) return { ok: true, principal: ANONYMOUS, session: null, clearCookie: true };
      // Still expired: the identity provider is unreachable and the refresh
      // is retried on the next request. Anonymous until then, but the
      // session stays — it is not the user's fault.
      if (session.accessExpiresAt <= this.now()) {
        if (!session.refreshToken) {
          sessions!.delete(session.id);
          return { ok: true, principal: ANONYMOUS, session: null, clearCookie: true };
        }
        return { ok: true, principal: ANONYMOUS, session: null, clearCookie: false };
      }
    }
    return { ok: true, principal: session.principal, session, clearCookie: false };
  }

  private async refresh(session: Session): Promise<void> {
    const { oidc, sessions } = this.deps;
    try {
      const tokens = await oidc!.refresh(session.refreshToken!);
      const verified = await oidc!.verifyAccessToken(tokens.access_token);
      sessions!.update(session, {
        principal: verified.principal,
        accessToken: tokens.access_token,
        accessExpiresAt: verified.expiresAt,
        refreshToken: tokens.refresh_token ?? null,
        idToken: tokens.id_token ?? null,
        refreshExpiresIn: tokens.refresh_expires_in,
      });
    } catch (err) {
      // Refused (session ended in Keycloak, refresh token spent or revoked):
      // the session is over. Unreachable: keep it and try again later.
      if (classifyVerifyError(err) === 'invalid') sessions!.delete(session.id);
    }
  }
}

/** A failed verification as a refusal. */
export function refusal(err: unknown, resourceMetadata: string | null): AuthOutcome {
  if (classifyVerifyError(err) === 'unavailable') {
    return {
      ok: false,
      status: 503,
      challenge: null,
      body: {
        message: 'The identity provider cannot be reached, so the token cannot be checked. Try again shortly.',
        code: 'error.authunavailable',
      },
    };
  }
  return {
    ok: false,
    status: 401,
    challenge: bearerChallenge({ error: 'invalid_token', resourceMetadata: resourceMetadata ?? undefined }),
    body: { message: 'The access token is invalid or has expired.', code: 'error.auth', error: 'invalid_token' },
  };
}

export { AuthUnavailableError };
