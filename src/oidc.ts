/**
 * OpenID Connect against one Keycloak realm: discovery, token verification,
 * the authorization-code flow with PKCE, refresh and logout.
 *
 * `jose` for everything cryptographic and `fetch` for the HTTP; no OIDC
 * client library. That keeps the surface to what this app uses: one issuer,
 * one confidential client, the code flow, and Bearer tokens from that same
 * realm.
 *
 * No Fastify in here. Cookies and redirects are `routes/auth.ts`; which
 * request gets which principal is `authenticator.ts`.
 */
import { createHash, randomBytes } from 'node:crypto';
import { createRemoteJWKSet, errors, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from 'jose';
import type { KeycloakConfig } from './config.js';
import { audienceAccepted, isAccessToken, principalFromClaims, type Principal } from './auth.js';

/**
 * Which signature algorithms a token may use. Asymmetric only: Keycloak signs
 * its refresh tokens with HS512 under a realm secret, and an `HS*` entry here
 * would let anyone who obtains a symmetric key — or confuses one with a
 * public key — sign tokens of their own.
 */
export const ALLOWED_ALGORITHMS = ['RS256', 'ES256', 'PS256'];

/** Clock skew tolerated on `exp` and `nbf`, in seconds. */
const CLOCK_TOLERANCE_S = 5;
/** Deadline of one request to the identity provider. */
const IDP_TIMEOUT_MS = 10_000;

/** The token is not acceptable: forged, expired, wrong issuer or audience. A 401. */
export class InvalidTokenError extends Error {}

/**
 * The identity provider could not be asked: discovery or the key set did not
 * load. A 503, not a 401 — the token may be fine, and telling a client it is
 * invalid sends it to log in again against a server that is down.
 */
export class AuthUnavailableError extends Error {}

/** The parts of the discovery document this app uses. */
export interface OidcMetadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  end_session_endpoint?: string;
}

export interface TokenSet {
  access_token: string;
  refresh_token?: string;
  id_token?: string;
  expires_in?: number;
  refresh_expires_in?: number;
}

/** A verified access token: who, and until when. */
export interface VerifiedAccess { principal: Principal; expiresAt: number }

/**
 * What a verification failure means: `invalid` for a 401, `unavailable` for
 * a 503. Every jose error about the token itself is `invalid`; a timeout, a
 * failed fetch or a key set that did not parse is `unavailable`.
 */
export function classifyVerifyError(err: unknown): 'invalid' | 'unavailable' {
  if (err instanceof InvalidTokenError) return 'invalid';
  if (err instanceof AuthUnavailableError) return 'unavailable';
  if (err instanceof errors.JWKSTimeout) return 'unavailable';
  // The bare base class is what the remote key set throws for a non-200 or
  // unparseable response; every token problem has a subclass of its own.
  if (err instanceof errors.JOSEError) return err.constructor === errors.JOSEError ? 'unavailable' : 'invalid';
  return 'unavailable';
}

/** A random URL-safe string of `bytes` bytes of entropy: state, nonce, PKCE verifier. */
export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

/** RFC 7636 S256: the challenge for a verifier. */
export function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

export class OidcClient {
  private discovered: Promise<OidcMetadata> | null = null;
  private keys: JWTVerifyGetKey | null = null;

  constructor(
    private readonly kc: KeycloakConfig,
    /** From `SITEMIND_KEYCLOAK_CLIENT_SECRET`; `null` for a public client. */
    private readonly clientSecret: string | null,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  /** Where the redirect lands: fixed, from `publicUrl`. */
  get redirectUri(): string { return `${this.kc.publicUrl}/auth/callback`; }

  /**
   * The discovery document, once per process — and fetched again after a
   * failure, so a Keycloak that starts after SiteMind (compose) is picked up
   * on the next request rather than never.
   */
  metadata(): Promise<OidcMetadata> {
    if (!this.discovered) {
      this.discovered = this.discover().catch((err) => {
        this.discovered = null;
        throw err;
      });
    }
    return this.discovered;
  }

  private async discover(): Promise<OidcMetadata> {
    const base = this.kc.backchannelUrl || this.kc.issuer;
    const url = `${base}/.well-known/openid-configuration`;
    let doc: Partial<OidcMetadata>;
    try {
      const res = await this.fetchImpl(url, { signal: AbortSignal.timeout(IDP_TIMEOUT_MS) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      doc = await res.json() as Partial<OidcMetadata>;
    } catch (err) {
      throw new AuthUnavailableError(`The identity provider's discovery document at ${url} did not load: ${(err as Error).message}`);
    }
    // The configured issuer is what `iss` is checked against, so a document
    // that names another one is a misconfiguration and not something to
    // adapt to: accepting it would accept tokens from that other issuer.
    if (doc.issuer !== this.kc.issuer) {
      throw new AuthUnavailableError(
        `The discovery document at ${url} names issuer ${JSON.stringify(doc.issuer)}, but auth.keycloak.issuer is ` +
          `${JSON.stringify(this.kc.issuer)}. They must be identical; see docs/AUTH.md on the browser and backchannel URLs.`,
      );
    }
    for (const key of ['authorization_endpoint', 'token_endpoint', 'jwks_uri'] as const) {
      if (typeof doc[key] !== 'string') throw new AuthUnavailableError(`The discovery document at ${url} has no ${key}.`);
    }
    return doc as OidcMetadata;
  }

  /** The remote key set, behind a wrapper that turns "could not fetch" into `AuthUnavailableError`. */
  private async keySet(): Promise<JWTVerifyGetKey> {
    if (this.keys) return this.keys;
    const meta = await this.metadata();
    const remote = createRemoteJWKSet(new URL(meta.jwks_uri), { timeoutDuration: IDP_TIMEOUT_MS });
    this.keys = async (header, token) => {
      try {
        return await remote(header, token);
      } catch (err) {
        if (classifyVerifyError(err) === 'unavailable') {
          throw new AuthUnavailableError(`The identity provider's key set did not load: ${(err as Error).message}`);
        }
        throw err;
      }
    };
    return this.keys;
  }

  /** Signature, issuer, expiry and algorithm; the claims are the caller's. */
  private async verifySignature(token: string, audience?: string): Promise<JWTPayload> {
    const keys = await this.keySet();
    try {
      const { payload } = await jwtVerify(token, keys, {
        issuer: this.kc.issuer,
        algorithms: ALLOWED_ALGORITHMS,
        clockTolerance: CLOCK_TOLERANCE_S,
        requiredClaims: ['exp'],
        ...(audience ? { audience } : {}),
      });
      return payload;
    } catch (err) {
      if (classifyVerifyError(err) === 'unavailable') throw err instanceof AuthUnavailableError ? err : new AuthUnavailableError((err as Error).message);
      throw new InvalidTokenError((err as Error).message);
    }
  }

  /** An access token from a Bearer header or from the token endpoint. */
  async verifyAccessToken(token: string): Promise<VerifiedAccess> {
    const payload = await this.verifySignature(token);
    if (!isAccessToken(payload as { typ?: unknown })) throw new InvalidTokenError(`token type ${JSON.stringify(payload.typ)} is not an access token`);
    if (!audienceAccepted(payload, this.kc)) throw new InvalidTokenError('the token was not issued for this application');
    return {
      principal: principalFromClaims(payload as Record<string, unknown>, this.kc.rolesClaim),
      expiresAt: (payload.exp ?? 0) * 1000,
    };
  }

  /** The ID token of a code exchange: our client, and the nonce we sent. */
  async verifyIdToken(token: string, nonce: string): Promise<JWTPayload> {
    const payload = await this.verifySignature(token, this.kc.clientId);
    if (payload.nonce !== nonce) throw new InvalidTokenError('the ID token does not carry the nonce of this login');
    return payload;
  }

  async authorizationUrl(params: { state: string; nonce: string; codeChallenge: string }): Promise<string> {
    const meta = await this.metadata();
    const url = new URL(meta.authorization_endpoint);
    url.search = new URLSearchParams({
      response_type: 'code',
      client_id: this.kc.clientId,
      redirect_uri: this.redirectUri,
      scope: 'openid profile',
      state: params.state,
      nonce: params.nonce,
      code_challenge: params.codeChallenge,
      code_challenge_method: 'S256',
    }).toString();
    return url.href;
  }

  /** A grant at the token endpoint. A 4xx is the grant's fault (`InvalidTokenError`); anything else is unavailability. */
  private async grant(body: Record<string, string>): Promise<TokenSet> {
    const meta = await this.metadata();
    const form = new URLSearchParams({ ...body, client_id: this.kc.clientId });
    if (this.clientSecret) form.set('client_secret', this.clientSecret);
    let res: Response;
    try {
      res = await this.fetchImpl(meta.token_endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: form,
        signal: AbortSignal.timeout(IDP_TIMEOUT_MS),
      });
    } catch (err) {
      throw new AuthUnavailableError(`The token endpoint did not answer: ${(err as Error).message}`);
    }
    const json = await res.json().catch(() => ({})) as Partial<TokenSet> & { error?: string; error_description?: string };
    if (res.status >= 400 && res.status < 500) {
      throw new InvalidTokenError(`${json.error ?? `HTTP ${res.status}`}${json.error_description ? `: ${json.error_description}` : ''}`);
    }
    if (!res.ok || typeof json.access_token !== 'string') {
      throw new AuthUnavailableError(`The token endpoint answered HTTP ${res.status} without an access token.`);
    }
    return json as TokenSet;
  }

  exchangeCode(code: string, verifier: string): Promise<TokenSet> {
    return this.grant({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: this.redirectUri });
  }

  refresh(refreshToken: string): Promise<TokenSet> {
    return this.grant({ grant_type: 'refresh_token', refresh_token: refreshToken });
  }

  /**
   * RP-initiated logout: where to send the browser so the Keycloak session
   * ends as well. Without it "log out" would last until the next click on
   * "log in", which signs straight back in through the SSO cookie.
   */
  async endSessionUrl(idToken: string | null): Promise<string> {
    const home = `${this.kc.publicUrl}/`;
    let meta: OidcMetadata;
    try {
      meta = await this.metadata();
    } catch {
      return home;
    }
    if (!meta.end_session_endpoint) return home;
    const url = new URL(meta.end_session_endpoint);
    url.searchParams.set('client_id', this.kc.clientId);
    url.searchParams.set('post_logout_redirect_uri', home);
    if (idToken) url.searchParams.set('id_token_hint', idToken);
    return url.href;
  }
}
