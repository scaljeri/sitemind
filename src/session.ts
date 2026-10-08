/**
 * Browser sessions after a Keycloak login, and the short-lived state of a
 * login that is still on its way.
 *
 * Server-side, keyed by an opaque random id in an HttpOnly cookie. The tokens
 * never reach the browser: an access, a refresh and an ID token together are
 * several kilobytes — more than a cookie should carry — and a refresh token in
 * JavaScript's reach is a long-lived credential one XSS away from leaving.
 *
 * In memory, so a restart logs everybody out and two replicas need sticky
 * sessions. That is the price of not adding a store; `docs/AUTH.md` says so.
 */
import { hkdfSync } from 'node:crypto';
import { EncryptJWT, jwtDecrypt } from 'jose';
import type { Principal } from './auth.js';
import { randomToken } from './oidc.js';

export const SESSION_COOKIE = 'sitemind_session';
export const LOGIN_COOKIE = 'sitemind_login';
/** How long a login may take between the redirect and the callback. */
export const LOGIN_TTL_S = 600;
/** Refresh this long before the access token runs out, so a request never carries one that expires mid-flight. */
export const REFRESH_SKEW_MS = 30_000;
/** Upper bound on live sessions; see `SessionStore.create`. */
const MAX_SESSIONS = 50_000;

/** `SITEMIND_SESSION_SECRET`: required for keycloak, and long enough to be a key. */
export function readSessionSecret(raw: string | undefined, provider: string): string | null {
  if (provider !== 'keycloak') return null;
  if (raw === undefined || !raw.trim()) {
    throw new Error(
      'auth.provider is "keycloak", but SITEMIND_SESSION_SECRET is not set. It encrypts the state of a login ' +
        'in progress; generate one with: node -e "console.log(require(\'node:crypto\').randomBytes(32).toString(\'base64url\'))"',
    );
  }
  if (raw.trim().length < 32) {
    throw new Error('SITEMIND_SESSION_SECRET must be at least 32 characters; a short secret is a guessable key.');
  }
  return raw.trim();
}

export interface Session {
  id: string;
  principal: Principal;
  accessToken: string;
  /** When the access token expires, in ms. */
  accessExpiresAt: number;
  refreshToken: string | null;
  idToken: string | null;
  /** When the session ends regardless: the refresh token's lifetime, in ms. */
  expiresAt: number;
  /** The double-submit value for `POST /auth/logout`. */
  csrf: string;
  /** One refresh at a time: concurrent requests of one tab wait for the same one. */
  refreshing: Promise<void> | null;
}

export interface SessionTokens {
  principal: Principal;
  accessToken: string;
  accessExpiresAt: number;
  refreshToken: string | null;
  idToken: string | null;
  /** `refresh_expires_in` in seconds; 0 or absent means "as long as the access token". */
  refreshExpiresIn: number | undefined;
}

/**
 * When a session ends: when its refresh token does, or — without one — when
 * its access token does. Keycloak's `refresh_expires_in` is the SSO idle
 * timeout, so an idle session ends here exactly when it would in Keycloak.
 */
export function sessionExpiry(tokens: Pick<SessionTokens, 'accessExpiresAt' | 'refreshToken' | 'refreshExpiresIn'>, now: number): number {
  if (tokens.refreshToken && tokens.refreshExpiresIn && tokens.refreshExpiresIn > 0) {
    return now + tokens.refreshExpiresIn * 1000;
  }
  return tokens.accessExpiresAt;
}

/** Does this session's access token need refreshing before it is used? */
export function needsRefresh(session: Pick<Session, 'accessExpiresAt'>, now: number): boolean {
  return session.accessExpiresAt - now <= REFRESH_SKEW_MS;
}

export class SessionStore {
  private sessions = new Map<string, Session>();
  constructor(private readonly now: () => number = Date.now, private readonly max = MAX_SESSIONS) {}

  get size(): number { return this.sessions.size; }

  create(tokens: SessionTokens): Session {
    const now = this.now();
    // Sessions only come into being after a successful login, so this bound
    // is a backstop, not a rate limit: expired ones go first, then the oldest.
    if (this.sessions.size >= this.max) this.sweep();
    while (this.sessions.size >= this.max) this.sessions.delete(this.sessions.keys().next().value!);
    const session: Session = {
      id: randomToken(32),
      principal: tokens.principal,
      accessToken: tokens.accessToken,
      accessExpiresAt: tokens.accessExpiresAt,
      refreshToken: tokens.refreshToken,
      idToken: tokens.idToken,
      expiresAt: sessionExpiry(tokens, now),
      csrf: randomToken(24),
      refreshing: null,
    };
    this.sessions.set(session.id, session);
    return session;
  }

  /** The live session for this id, or `null` — an expired one is removed on the way. */
  get(id: string | null | undefined): Session | null {
    if (!id) return null;
    const session = this.sessions.get(id);
    if (!session) return null;
    if (session.expiresAt <= this.now()) {
      this.sessions.delete(id);
      return null;
    }
    return session;
  }

  /** New tokens for an existing session, after a refresh. */
  update(session: Session, tokens: SessionTokens): void {
    session.principal = tokens.principal;
    session.accessToken = tokens.accessToken;
    session.accessExpiresAt = tokens.accessExpiresAt;
    session.refreshToken = tokens.refreshToken ?? session.refreshToken;
    session.idToken = tokens.idToken ?? session.idToken;
    session.expiresAt = sessionExpiry({ ...tokens, refreshToken: session.refreshToken }, this.now());
  }

  delete(id: string): void {
    this.sessions.delete(id);
  }

  sweep(): void {
    const now = this.now();
    for (const [id, s] of this.sessions) if (s.expiresAt <= now) this.sessions.delete(id);
  }
}

/** What has to survive the round trip through Keycloak. */
export interface LoginState { state: string; nonce: string; verifier: string; returnTo: string }

/** A 256-bit key for the login cookie, derived so the secret itself is never the key of two things. */
function loginKey(secret: string): Uint8Array {
  return new Uint8Array(hkdfSync('sha256', secret, 'sitemind', 'sitemind login state v1', 32));
}

/**
 * The login state as an encrypted, expiring cookie value (JWE, `dir` +
 * A256GCM). Encrypted and not just signed: the PKCE verifier is in it, and a
 * verifier anybody can read protects nothing. In a cookie rather than a
 * server-side map so that an anonymous client hammering `/auth/login` costs
 * the server no memory at all.
 */
export async function sealLoginState(state: LoginState, secret: string): Promise<string> {
  return new EncryptJWT({ ...state })
    .setProtectedHeader({ alg: 'dir', enc: 'A256GCM' })
    .setIssuedAt()
    .setExpirationTime(`${LOGIN_TTL_S}s`)
    .encrypt(loginKey(secret));
}

/** The login state back, or `null` when it is missing, tampered with or expired. */
export async function openLoginState(sealed: string | undefined, secret: string): Promise<LoginState | null> {
  if (!sealed) return null;
  try {
    const { payload } = await jwtDecrypt(sealed, loginKey(secret), { keyManagementAlgorithms: ['dir'], contentEncryptionAlgorithms: ['A256GCM'] });
    const { state, nonce, verifier, returnTo } = payload as Record<string, unknown>;
    if ([state, nonce, verifier, returnTo].some((v) => typeof v !== 'string')) return null;
    return { state, nonce, verifier, returnTo } as LoginState;
  } catch {
    return null;
  }
}

/** One cookie from a `Cookie` header. No library: two cookies, one shape. */
export function readCookie(header: unknown, name: string): string | undefined {
  if (typeof header !== 'string') return undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim() || undefined;
  }
  return undefined;
}

/**
 * A `Set-Cookie` value. HttpOnly always; `Secure` whenever SiteMind is
 * served over https (from `publicUrl`, because behind a TLS-terminating
 * proxy the request itself arrives as http); SameSite=Lax so the cookie
 * rides along on the top-level redirect back from Keycloak but not on a
 * cross-site POST.
 */
export function cookieHeader(
  name: string,
  value: string,
  options: { secure: boolean; path?: string; maxAgeS?: number },
): string {
  const parts = [`${name}=${value}`, `Path=${options.path ?? '/'}`, 'HttpOnly', 'SameSite=Lax'];
  if (options.secure) parts.push('Secure');
  if (options.maxAgeS !== undefined) parts.push(`Max-Age=${options.maxAgeS}`);
  return parts.join('; ');
}
