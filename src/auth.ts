import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance } from 'fastify';
import * as oidc from 'openid-client';
import type { AuthConfig } from './auth-config.js';
import { canAccessApp, extractKeycloakRoles } from './authz.js';
import { routePath } from './request.js';

/**
 * Roles of the authenticated browser user for the current request, or `null`
 * when Keycloak authentication is disabled (unrestricted).
 */
const rolesByRequest = new WeakMap<object, ReadonlySet<string>>();

export function requestRoles(req: object): ReadonlySet<string> | null {
  return rolesByRequest.get(req) ?? null;
}

const SESSION_COOKIE = 'sitemind_session';
const FLOW_COOKIE_PREFIX = 'sitemind_oidc_';
/**
 * `/auth` and not `/auth/callback`: `/auth/login` has to see the pending login
 * cookies in order to cap them. Every login used to add one of ~360 bytes for
 * five minutes, and some 45 logins pushed the callback past Node's 16 KB
 * header limit (431), so nobody could sign in from that browser any more.
 */
const FLOW_COOKIE_PATH = '/auth';
/** Concurrent sign-ins a browser may have pending: one per open tab, roughly. */
export const MAX_PENDING_LOGINS = 5;
const FLOW_TTL_MS = 5 * 60_000;
const SESSION_TTL_SECONDS = 8 * 60 * 60;
/** How long a failed discovery is remembered before the next visitor retries it. */
export const DISCOVERY_BACKOFF_MS = 5_000;

interface LoginFlow {
  state: string;
  verifier: string;
  nonce: string;
  returnTo: string;
  exp: number;
}

interface Session {
  /** Random per sign-in, so that a logout can revoke this cookie and no other. */
  sid: string;
  exp: number;
  /**
   * The ID token, as `id_token_hint` for Keycloak's logout. Without it Keycloak
   * either asks "Do you want to log out?" or keeps its SSO session, and the
   * next visit signed the user straight back in.
   */
  idt?: string;
}

/** Above this the cookie risks the 4 KB browser limit; logout then asks Keycloak to confirm. */
const MAX_ID_TOKEN_IN_COOKIE = 2500;

/** Thrown while a failed discovery is still in its backoff window. */
class DiscoveryBackoff extends Error {}

/** Adds Keycloak login routes and protects the browser-facing site and APIs. */
export async function registerAuthentication(app: FastifyInstance, auth: AuthConfig | null, sessionsPath = ':memory:'): Promise<void> {
  if (!auth) return;

  const issuer = new URL(auth.issuerUrl);
  const callback = new URL(auth.redirectUri);
  // Separate from the index: a login must neither contend with uploads nor invalidate the vector cache.
  const sessions = new DatabaseSync(sessionsPath, { timeout: 5000 });
  let pruneTimer: ReturnType<typeof setInterval> | undefined;
  app.addHook('onClose', async () => { clearInterval(pruneTimer); sessions.close(); });
  sessions.exec(`CREATE TABLE IF NOT EXISTS sessions (sid TEXT PRIMARY KEY, exp INTEGER NOT NULL, roles TEXT NOT NULL DEFAULT '[]');
    CREATE INDEX IF NOT EXISTS sessions_exp ON sessions(exp)`);
  const sessionCols = sessions.prepare('PRAGMA table_info(sessions)').all() as { name: string }[];
  if (!sessionCols.some((c) => c.name === 'roles')) {
    sessions.exec("ALTER TABLE sessions ADD COLUMN roles TEXT NOT NULL DEFAULT '[]'");
  }
  const active = sessions.prepare('SELECT roles FROM sessions WHERE sid = ? AND exp > ?');
  const prune = sessions.prepare('DELETE FROM sessions WHERE exp <= ?');
  const issue = sessions.prepare('INSERT INTO sessions (sid, exp, roles) VALUES (?, ?, ?)');
  const revoke = sessions.prepare('DELETE FROM sessions WHERE sid = ?');
  prune.run(nowSeconds());
  pruneTimer = setInterval(() => {
    try { prune.run(nowSeconds()); } catch { /* next tick or login retries */ }
  }, 60 * 60_000);
  pruneTimer.unref();
  let configuration: Promise<oidc.Configuration> | undefined;
  let failedUntil = 0;
  const getConfiguration = () => {
    const options = issuer.protocol === 'http:' && isLoopback(issuer.hostname)
      ? { execute: [oidc.allowInsecureRequests] }
      : undefined;
    if (!configuration) {
      // Without a backoff every anonymous hit on /auth/login was a fresh
      // discovery request against an identity provider that is already down.
      if (Date.now() < failedUntil) return Promise.reject(new DiscoveryBackoff());
      configuration = oidc.discovery(issuer, auth.clientId, auth.clientSecret, undefined, options)
        .catch((error: unknown) => {
          configuration = undefined;
          failedUntil = Date.now() + DISCOVERY_BACKOFF_MS;
          app.log.error({ err: error }, `OIDC discovery at ${issuer.href} failed; sign-in is unavailable until it succeeds.`);
          throw error;
        });
    }
    return configuration;
  };
  const currentSession = (header: string | undefined): { session: Session; roles: ReadonlySet<string> } | null => {
    const session = readSession(readCookie(header, SESSION_COOKIE), auth.sessionSecret);
    if (!session) return null;
    const row = active.get(session.sid, nowSeconds()) as { roles?: string } | undefined;
    if (!row) return null;
    return { session, roles: parseSessionRoles(row.roles) };
  };

  app.addHook('onRequest', async (request, reply) => {
    // The routed path, never `request.url`: see `routePath()`. A path that
    // routes nowhere is '' and therefore not public — closed, not open.
    const routed = routePath(request);
    if (isPublicRoute(routed)) return;

    const current = currentSession(request.headers.cookie);
    // Only the *shape* of the refusal looks at the raw path: a 404 under
    // /api/ still gets JSON, not a login page.
    const api = routed.startsWith('/api/') || request.url.split('?', 1)[0]!.startsWith('/api/');
    if (!current) {
      if (request.method === 'GET' && !api) {
        if (onOtherLoopbackHost(request.headers.host, callback)) {
          return reply.redirect(`${callback.origin}${safeReturnTo(request.url)}`);
        }
        return reply.redirect(`/auth/login?returnTo=${encodeURIComponent(request.url)}`);
      }
      return reply.code(401).send({ message: 'Authentication required.', code: 'auth.required' });
    }

    rolesByRequest.set(request, current.roles);
    if (!canAccessApp(current.roles, auth.requiredRoles)) {
      if (request.method === 'GET' && !api) {
        reply.header('cache-control', 'no-store');
        return reply.code(403).type('text/html; charset=utf-8').send(FORBIDDEN_HTML);
      }
      return reply.code(403).send({
        message: 'You do not have permission to access SiteMind.',
        code: 'auth.forbidden',
      });
    }
  });

  app.get('/auth/login', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const query = request.query as { returnTo?: unknown };
    const returnTo = safeReturnTo(query.returnTo);
    if (onOtherLoopbackHost(request.headers.host, callback)) {
      return reply.redirect(`${callback.origin}/auth/login?returnTo=${encodeURIComponent(returnTo)}`);
    }
    const state = oidc.randomState();
    const nonce = oidc.randomNonce();
    const verifier = oidc.randomPKCECodeVerifier();
    const challenge = await oidc.calculatePKCECodeChallenge(verifier);
    const flow: LoginFlow = {
      state, verifier, nonce, returnTo,
      exp: Math.floor((Date.now() + FLOW_TTL_MS) / 1000),
    };

    let config: oidc.Configuration;
    try {
      config = await getConfiguration();
    } catch {
      // The real error is in the log; a visitor gets no "fetch failed" with a
      // host name in it.
      reply.header('retry-after', String(Math.ceil(DISCOVERY_BACKOFF_MS / 1000)));
      return reply.code(502).send({
        message: 'Sign-in is temporarily unavailable. Try again in a moment.',
        code: 'auth.unavailable',
      });
    }
    const url = oidc.buildAuthorizationUrl(config, {
      redirect_uri: auth.redirectUri,
      response_type: 'code',
      scope: 'openid profile email',
      state,
      nonce,
      code_challenge: challenge,
      code_challenge_method: 'S256',
    });
    const stale = staleFlowCookies(request.headers.cookie, auth.sessionSecret, MAX_PENDING_LOGINS - 1);
    reply.header('set-cookie', [
      ...stale.map((name) => cookie(name, '', FLOW_COOKIE_PATH, 0, auth.secureCookies)),
      cookie(
        flowCookieName(state),
        sealFlow(flow, auth.sessionSecret),
        FLOW_COOKIE_PATH,
        FLOW_TTL_MS / 1000,
        auth.secureCookies,
      ),
    ]);
    return reply.redirect(url.toString());
  });

  app.get('/auth/callback', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const query = request.query as { state?: unknown; code?: unknown; error?: unknown };
    const state = typeof query.state === 'string' ? query.state : '';
    const flowName = flowCookieName(state);
    const flow = openFlow(readCookie(request.headers.cookie, flowName), auth.sessionSecret);
    const clearState = cookie(flowName, '', FLOW_COOKIE_PATH, 0, auth.secureCookies);
    if (!state || !flow || flow.state !== state || flow.exp <= Math.floor(Date.now() / 1000) ||
        typeof query.code !== 'string' || query.error !== undefined) {
      reply.header('set-cookie', clearState);
      return reply.code(400).send({ message: 'Sign-in could not be completed.' });
    }

    let idt: string | undefined;
    let roles: string[] = [];
    try {
      const currentUrl = new URL(auth.redirectUri);
      currentUrl.search = new URL(request.url, auth.redirectUri).search;
      const tokens = await oidc.authorizationCodeGrant(await getConfiguration(), currentUrl, {
        expectedState: state,
        expectedNonce: flow.nonce,
        pkceCodeVerifier: flow.verifier,
      });
      const claims = tokens.claims();
      if (!claims || typeof claims.sub !== 'string') {
        throw new Error('The identity provider returned an ID token without a subject.');
      }

      roles = extractKeycloakRoles(claims as Record<string, unknown>, tokens.access_token, auth.clientId);
      idt = typeof tokens.id_token === 'string' && tokens.id_token.length <= MAX_ID_TOKEN_IN_COOKIE
        ? tokens.id_token
        : undefined;
    } catch {
      app.log.warn('OIDC authorization callback was rejected.');
      reply.header('set-cookie', clearState);
      return reply.code(400).send({ message: 'Sign-in could not be completed.' });
    }
    const now = nowSeconds();
    const exp = now + SESSION_TTL_SECONDS;
    const sid = randomBytes(16).toString('base64url');
    const session = signSession({ sid, exp, idt }, auth.sessionSecret);
    prune.run(now);
    issue.run(sid, exp, JSON.stringify(roles));
    reply.header('set-cookie', [clearState, cookie(SESSION_COOKIE, session, '/', SESSION_TTL_SECONDS, auth.secureCookies)]);
    return reply.redirect(flow.returnTo, 303);
  });

  // The Sign out button is a plain HTML form: an empty
  // application/x-www-form-urlencoded body, which Fastify has no parser for and
  // answered with 415. Accepted (and ignored) on this route only.
  await app.register(async (scope) => {
    scope.addContentTypeParser(
      'application/x-www-form-urlencoded',
      { parseAs: 'string', bodyLimit: 1024 },
      (_req, _body, done) => done(null, {}),
    );
    scope.post('/auth/logout', async (request, reply) => {
      reply.header('cache-control', 'no-store');
      if (!sameOriginPost(request.headers, callback.origin)) {
        return reply.code(403).send({ message: 'Logout request origin is not allowed.' });
      }
      const current = currentSession(request.headers.cookie);
      if (current) revoke.run(current.session.sid);
      reply.header('set-cookie', cookie(SESSION_COOKIE, '', '/', 0, auth.secureCookies));
      // Clearing our cookie alone was no logout: Keycloak's SSO session stayed,
      // and the redirect to / signed the user straight back in. So end that
      // session too, when the provider offers an endpoint for it.
      const config = await getConfiguration().catch(() => null);
      return reply.redirect(endSessionUrl(config, auth.clientId, `${callback.origin}/`, current?.session.idt) ?? '/', 303);
    });
  });
}

const FORBIDDEN_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Access denied — SiteMind</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; margin: 0; min-height: 100vh; display: grid; place-items: center; background: #f8fafc; color: #0f172a; }
    main { max-width: 28rem; padding: 2rem; background: #fff; border: 1px solid #e2e8f0; border-radius: 12px; }
    h1 { margin: 0 0 0.75rem; font-size: 1.25rem; }
    p { margin: 0 0 1.25rem; color: #475569; line-height: 1.5; }
    button { font: inherit; padding: 0.5rem 1rem; border-radius: 8px; border: 1px solid #cbd5e1; background: #fff; color: #0f172a; cursor: pointer; }
    button:hover { background: #f1f5f9; }
  </style>
</head>
<body>
  <main>
    <h1>Access denied</h1>
    <p>You are signed in, but your account does not have a role required to access SiteMind.</p>
    <form method="post" action="/auth/logout"><button type="submit">Sign out</button></form>
  </main>
</body>
</html>`;

function parseSessionRoles(raw: string | undefined): ReadonlySet<string> {
  if (!raw) return new Set();
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((r): r is string => typeof r === 'string'));
  } catch {
    return new Set();
  }
}

/**
 * Where to send the browser to end the identity provider's session as well
 * (OpenID Connect RP-initiated logout), or `null` when it has no endpoint.
 */
export function endSessionUrl(
  config: oidc.Configuration | null,
  clientId: string,
  postLogoutRedirect: string,
  idToken: string | undefined,
): string | null {
  if (!config?.serverMetadata().end_session_endpoint) return null;
  const parameters: Record<string, string> = { client_id: clientId, post_logout_redirect_uri: postLogoutRedirect };
  if (idToken) parameters.id_token_hint = idToken;
  return oidc.buildEndSessionUrl(config, parameters).href;
}

/**
 * Does this POST come from a page of our own origin?
 *
 * Every page is sent with `Referrer-Policy: no-referrer`, and under that policy
 * Chrome sends `Origin: null` on a same-origin form POST — so comparing the
 * origin alone refused every Sign out. `Sec-Fetch-Site` is set by the browser
 * and cannot be set by a page; where it is present it decides. `Origin: null`
 * on its own proves nothing (a sandboxed frame or a `data:` page sends it too).
 */
export function sameOriginPost(
  headers: { origin?: string | string[]; 'sec-fetch-site'?: string | string[] },
  expectedOrigin: string,
): boolean {
  const origin = single(headers.origin);
  const site = single(headers['sec-fetch-site']);
  if (site !== undefined) {
    return site === 'same-origin' && (origin === undefined || origin === 'null' || origin === expectedOrigin);
  }
  return origin === expectedOrigin;
}

function single(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? (value.length === 1 ? value[0] : '') : value;
}

/** Routes that answer without a browser session; each guards itself or reads nothing private. */
function isPublicRoute(path: string): boolean {
  return path === '/auth/login' || path === '/auth/callback' || path === '/auth/logout' ||
    path === '/api/health' || path === '/api/ollama/reconnect' ||
    path === '/mcp' || path === '/api/upload' || path.startsWith('/api/upload/');
}

function isLoopback(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}

/**
 * Whether a browser reached this app under a different loopback name than the
 * one in `KEYCLOAK_REDIRECT_URI` — `localhost` against `127.0.0.1`, say.
 *
 * The pending-login cookie belongs to the host it was set on, so a login that
 * starts on `localhost` and comes back on `127.0.0.1` arrives without it and
 * fails with "Sign-in could not be completed". The answer is to move the
 * browser to the callback's host *before* the login starts. Only between
 * loopback names: behind a reverse proxy the Host header may well differ from
 * the public callback, and redirecting there would loop.
 */
export function onOtherLoopbackHost(hostHeader: string | undefined, callback: URL): boolean {
  if (!hostHeader || !isLoopback(callback.hostname)) return false;
  let seen: URL;
  try {
    seen = new URL(`${callback.protocol}//${hostHeader}`);
  } catch {
    return false;
  }
  return isLoopback(seen.hostname) && seen.host !== callback.host;
}

function flowCookieName(state: string): string {
  return `${FLOW_COOKIE_PREFIX}${/^[A-Za-z0-9_-]{1,256}$/.test(state) ? state : 'invalid'}`;
}

const RETURN_BASE = 'http://return.invalid';

/**
 * Where to go after signing in: a path on this site, re-encoded.
 *
 * Re-encoded because the value ends up in a `Location` header, and a raw
 * `/é` there made Node throw "Invalid character in header content" — a 500 at
 * the end of an otherwise successful login. Parsed against a base so that
 * dot segments are resolved *before* the checks: `/.//evil.example` resolves
 * to `//evil.example`, which a browser reads as another host.
 */
export function safeReturnTo(value: unknown): string {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//') ||
      value.includes('\\') || /[\u0000-\u001f\u007f]/.test(value)) return '/';
  let url: URL;
  try {
    url = new URL(value, RETURN_BASE);
  } catch {
    return '/';
  }
  if (url.origin !== RETURN_BASE || !url.pathname.startsWith('/') || url.pathname.startsWith('//')) return '/';
  let decoded: string;
  try {
    decoded = decodeURIComponent(url.pathname);
  } catch {
    return '/';
  }
  if (decoded === '/auth' || decoded.startsWith('/auth/')) return '/';
  return `${url.pathname}${url.search}${url.hash}`;
}

/**
 * The pending login cookies to clear so that at most `keep` remain beside the
 * new one: invalid and expired ones first, then the oldest.
 */
export function staleFlowCookies(header: string | undefined, secret: string, keep: number): string[] {
  const now = Math.floor(Date.now() / 1000);
  const stale: string[] = [];
  const live: { name: string; exp: number }[] = [];
  for (const part of header?.split(';') ?? []) {
    const [key, ...value] = part.trim().split('=');
    if (!key?.startsWith(FLOW_COOKIE_PREFIX)) continue;
    const flow = openFlow(value.join('='), secret);
    if (!flow || flow.exp <= now || flowCookieName(flow.state) !== key) stale.push(key);
    else live.push({ name: key, exp: flow.exp });
  }
  live.sort((a, b) => b.exp - a.exp);
  return [...stale, ...live.slice(Math.max(0, keep)).map((entry) => entry.name)];
}

function cookie(name: string, value: string, path: string, maxAge: number, secure: boolean): string {
  return `${name}=${value}; Path=${path}; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(maxAge)}${secure ? '; Secure' : ''}`;
}

function readCookie(header: string | undefined, name: string): string | undefined {
  for (const part of header?.split(';') ?? []) {
    const [key, ...value] = part.trim().split('=');
    if (key === name) return value.join('=');
  }
  return undefined;
}

function signSession(session: Session, secret: string): string {
  const payload = Buffer.from(JSON.stringify(session)).toString('base64url');
  const signature = createHmac('sha256', deriveKey(secret, 'session')).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}

function sealFlow(flow: LoginFlow, secret: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', deriveKey(secret, 'flow'), iv);
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(flow), 'utf8'),
    cipher.final(),
  ]);
  return `${iv.toString('base64url')}.${ciphertext.toString('base64url')}.${cipher.getAuthTag().toString('base64url')}`;
}

function openFlow(value: string | undefined, secret: string): LoginFlow | null {
  if (!value) return null;
  const [encodedIv, encodedCiphertext, encodedTag, extra] = value.split('.');
  if (!encodedIv || !encodedCiphertext || !encodedTag || extra !== undefined) return null;
  try {
    const decipher = createDecipheriv('aes-256-gcm', deriveKey(secret, 'flow'), Buffer.from(encodedIv, 'base64url'));
    decipher.setAuthTag(Buffer.from(encodedTag, 'base64url'));
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(encodedCiphertext, 'base64url')),
      decipher.final(),
    ]).toString('utf8');
    const flow = JSON.parse(plaintext) as Partial<LoginFlow>;
    if (typeof flow.state !== 'string' || typeof flow.verifier !== 'string' ||
        typeof flow.nonce !== 'string' || typeof flow.returnTo !== 'string' ||
        typeof flow.exp !== 'number' || !Number.isFinite(flow.exp)) return null;
    return flow as LoginFlow;
  } catch {
    return null;
  }
}

function deriveKey(secret: string, purpose: string): Buffer {
  return createHmac('sha256', secret).update(`sitemind:${purpose}`).digest();
}

function readSession(value: string | undefined, secret: string): Session | null {
  if (!value) return null;
  const [payload, signature, extra] = value.split('.');
  if (!payload || !signature || extra !== undefined) return null;
  const expected = createHmac('sha256', deriveKey(secret, 'session')).update(payload).digest();
  let received: Buffer;
  try {
    received = Buffer.from(signature, 'base64url');
  } catch {
    return null;
  }
  if (received.length !== expected.length || !timingSafeEqual(received, expected)) return null;
  try {
    const session = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Partial<Session>;
    // A cookie without a session id cannot be revoked, so it is not accepted.
    if (typeof session.sid !== 'string' || !session.sid || typeof session.exp !== 'number' ||
        !Number.isFinite(session.exp) || session.exp <= nowSeconds()) return null;
    return typeof session.idt === 'string'
      ? { sid: session.sid, exp: session.exp, idt: session.idt }
      : { sid: session.sid, exp: session.exp };
  } catch {
    return null;
  }
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}
