import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { getOAuthProtectedResourceMetadataUrl } from '@modelcontextprotocol/server';
import { timingSafeEqual } from 'node:crypto';
import type { AppConfig } from '../config.js';
import { ANONYMOUS, PRINCIPAL_ROUTES, safeReturnTo, visibleSources, type Principal } from '../auth.js';
import { Authenticator, type AuthOutcome } from '../authenticator.js';
import { OidcClient, pkceChallenge, randomToken } from '../oidc.js';
import {
  cookieHeader, LOGIN_COOKIE, LOGIN_TTL_S, openLoginState, readCookie, readSessionSecret, sealLoginState,
  SESSION_COOKIE, SessionStore, type Session,
} from '../session.js';
import { readMcpTokenRoles } from '../auth.js';
import { routePath } from '../request.js';

/** Secrets that come from the environment, never from the config file. */
export interface AuthEnv {
  /** `SITEMIND_SESSION_SECRET`: required for keycloak. */
  sessionSecret?: string;
  /** `SITEMIND_KEYCLOAK_CLIENT_SECRET`: the confidential client's secret. */
  clientSecret?: string;
  /** `SITEMIND_MCP_TOKEN_ROLES`: roles of the static MCP token, comma-separated. */
  mcpTokenRoles?: string;
}

/** What `createApp` builds once for authentication; see `AppContext.auth`. */
export interface AuthRuntime {
  authenticator: Authenticator;
  oidc: OidcClient | null;
  sessions: SessionStore | null;
  sessionSecret: string | null;
  /** `https:` publicUrl: the cookies get `Secure`. */
  secureCookies: boolean;
  /** RFC 9728: where an MCP client finds the authorization server. */
  resourceMetadataUrl: string | null;
  /** The resource identifier of `/mcp` (`<publicUrl>/mcp`). */
  mcpResource: string | null;
  /** The outcome per request, set in `onRequest`. A WeakMap: nothing to clean up. */
  outcomes: WeakMap<object, Extract<AuthOutcome, { ok: true }>>;
}

/**
 * Everything authentication needs, checked before the app opens its store:
 * a missing session secret or a stray `SITEMIND_MCP_TOKEN_ROLES` is a
 * startup error, never a half-configured app.
 */
export function buildAuthRuntime(cfg: AppConfig, env: AuthEnv, mcpToken: string | null): AuthRuntime {
  const provider = cfg.auth.provider;
  const mcpTokenRoles = readMcpTokenRoles(env.mcpTokenRoles, { provider, hasMcpToken: Boolean(mcpToken) });
  const kc = cfg.auth.keycloak;
  const sessionSecret = readSessionSecret(env.sessionSecret, provider);
  const oidc = kc ? new OidcClient(kc, env.clientSecret?.trim() || null) : null;
  const sessions = kc ? new SessionStore() : null;
  const mcpResource = kc ? `${kc.publicUrl}/mcp` : null;
  const resourceMetadataUrl = mcpResource ? getOAuthProtectedResourceMetadataUrl(new URL(mcpResource)) : null;
  return {
    authenticator: new Authenticator({ auth: cfg.auth, oidc, sessions, mcpToken, mcpTokenRoles, resourceMetadataUrl }),
    oidc,
    sessions,
    sessionSecret,
    secureCookies: Boolean(kc?.publicUrl.startsWith('https:')),
    resourceMetadataUrl,
    mcpResource,
    outcomes: new WeakMap(),
  };
}

/** The principal `onRequest` resolved for this request; anonymous when none was. */
export function principalOf(auth: AuthRuntime, req: FastifyRequest): Principal {
  return auth.outcomes.get(req)?.principal ?? ANONYMOUS;
}

/** The session behind this request, if it came with a live cookie. */
export function sessionOf(auth: AuthRuntime, req: FastifyRequest): Session | null {
  return auth.outcomes.get(req)?.session ?? null;
}

/** The sources this request may see; `null` = all. */
export function visibleFor(cfg: AppConfig, auth: AuthRuntime, req: FastifyRequest): Set<string> | null {
  return visibleSources(cfg.sources, principalOf(auth, req));
}

/** A refusal as a reply. */
export function sendRefusal(reply: FastifyReply, outcome: Extract<AuthOutcome, { ok: false }>): FastifyReply {
  if (outcome.challenge) reply.header('www-authenticate', outcome.challenge);
  return reply.code(outcome.status).send(outcome.body);
}

/**
 * Resolves the principal of every route that returns source data, in
 * `onRequest` — ahead of the body, like every other credential check here.
 * Skip-override so the hook covers the routes registered beside it.
 */
export function principalHook(auth: AuthRuntime): FastifyPluginAsync {
  return Object.assign(async (app: FastifyInstance) => {
    app.addHook('onRequest', async (req, reply) => {
      if (!PRINCIPAL_ROUTES.has(routePath(req))) return;
      const outcome = await auth.authenticator.forApi(req.headers);
      if (!outcome.ok) return sendRefusal(reply, outcome);
      auth.outcomes.set(req, outcome);
      if (outcome.clearCookie) reply.header('set-cookie', clearCookie(SESSION_COOKIE, '/', auth.secureCookies));
    });
  }, { [Symbol.for('skip-override')]: true });
}

function clearCookie(name: string, path: string, secure: boolean): string {
  return cookieHeader(name, '', { secure, path, maxAgeS: 0 });
}

/** Constant-time string comparison for the CSRF value. */
function sameSecret(a: unknown, b: string): boolean {
  if (typeof a !== 'string') return false;
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * `/auth/login`, `/auth/callback`, `/auth/logout`. Registered only for an
 * OIDC provider; under `none` they do not exist.
 *
 * A failed login lands on `/?login=failed`, never on a JSON error page: the
 * visitor is in the middle of a browser redirect, and the UI translates the
 * message. The reason goes to the log.
 */
export function authRoutes(auth: AuthRuntime): FastifyPluginAsync {
  return async (app) => {
    const { oidc, sessions, sessionSecret, secureCookies } = auth;
    if (!oidc || !sessions || !sessionSecret) return;

    app.get('/auth/login', async (req, reply) => {
      const returnTo = safeReturnTo((req.query as { returnTo?: unknown }).returnTo);
      const state = randomToken();
      const nonce = randomToken();
      const verifier = randomToken(48);
      let location: string;
      try {
        location = await oidc.authorizationUrl({ state, nonce, codeChallenge: pkceChallenge(verifier) });
      } catch (err) {
        app.log.error({ err }, 'login: the identity provider is unreachable');
        return reply.code(503).type('text/plain; charset=utf-8')
          .send('The identity provider cannot be reached right now. Try again shortly.');
      }
      const sealed = await sealLoginState({ state, nonce, verifier, returnTo }, sessionSecret);
      return reply
        .header('set-cookie', cookieHeader(LOGIN_COOKIE, sealed, { secure: secureCookies, path: '/auth/callback', maxAgeS: LOGIN_TTL_S }))
        .header('cache-control', 'no-store')
        .redirect(location, 302);
    });

    app.get('/auth/callback', async (req, reply) => {
      const query = req.query as { code?: unknown; state?: unknown; error?: unknown };
      const failed = (reason: string, err?: unknown) => {
        app.log.warn({ err }, `login failed: ${reason}`);
        return reply
          .header('set-cookie', clearCookie(LOGIN_COOKIE, '/auth/callback', secureCookies))
          .redirect('/?login=failed', 302);
      };
      const login = await openLoginState(readCookie(req.headers.cookie, LOGIN_COOKIE), sessionSecret);
      if (!login) return failed('no login in progress, or it expired');
      // `state` binds this callback to the browser that started the login:
      // without the check, an attacker's code could log the visitor in as
      // the attacker.
      if (typeof query.state !== 'string' || !sameSecret(query.state, login.state)) return failed('state does not match');
      if (typeof query.error === 'string') return failed(`the identity provider answered ${query.error}`);
      if (typeof query.code !== 'string' || !query.code) return failed('no code');
      try {
        const tokens = await oidc.exchangeCode(query.code, login.verifier);
        if (!tokens.id_token) return failed('the token response has no ID token');
        await oidc.verifyIdToken(tokens.id_token, login.nonce);
        const access = await oidc.verifyAccessToken(tokens.access_token);
        const session = sessions.create({
          principal: access.principal,
          accessToken: tokens.access_token,
          accessExpiresAt: access.expiresAt,
          refreshToken: tokens.refresh_token ?? null,
          idToken: tokens.id_token,
          refreshExpiresIn: tokens.refresh_expires_in,
        });
        return reply
          .header('set-cookie', [
            clearCookie(LOGIN_COOKIE, '/auth/callback', secureCookies),
            cookieHeader(SESSION_COOKIE, session.id, { secure: secureCookies }),
          ])
          .header('cache-control', 'no-store')
          .redirect(login.returnTo, 302);
      } catch (err) {
        return failed('code exchange or token validation failed', err);
      }
    });

    /**
     * POST with a CSRF header, not a GET link: a GET would let any page log
     * the visitor out with an `<img>`. SameSite=Lax already keeps the cookie
     * off a cross-site POST; the header is the second lock.
     */
    app.post('/auth/logout', async (req, reply) => {
      const cookie = readCookie(req.headers.cookie, SESSION_COOKIE);
      // No cookie at all: nothing to clear. Answering with a clearing
      // Set-Cookie anyway let any cross-site form POST wipe the visitor's
      // cookie — SameSite=Lax keeps the cookie off that request, so the
      // server never saw a session, but the browser still applied the reply.
      if (!cookie) return { redirect: '/' };
      const session = sessions.get(cookie);
      if (!session) {
        // A stale cookie (expired, or the app restarted): clear it. Only a
        // same-site request can carry it, so this is not forceable.
        reply.header('set-cookie', clearCookie(SESSION_COOKIE, '/', secureCookies));
        return { redirect: '/' };
      }
      if (!sameSecret(req.headers['x-csrf-token'], session.csrf)) {
        return reply.code(403).send({ message: 'The logout request is missing its CSRF token.', code: 'error.csrf' });
      }
      reply.header('set-cookie', clearCookie(SESSION_COOKIE, '/', secureCookies));
      sessions.delete(session.id);
      return { redirect: await oidc.endSessionUrl(session.idToken) };
    });
  };
}

/**
 * RFC 9728 Protected Resource Metadata for `/mcp`, on the instance that
 * carries `/mcp`. Both at the path-specific location the SDK's helper
 * computes and at the bare one, because clients probe either.
 */
export function registerProtectedResource(scope: FastifyInstance, auth: AuthRuntime, cfg: AppConfig): void {
  const kc = cfg.auth.keycloak;
  if (!kc || !auth.mcpResource || !auth.resourceMetadataUrl) return;
  const document = {
    resource: auth.mcpResource,
    authorization_servers: [kc.issuer],
    bearer_methods_supported: ['header'],
    resource_name: cfg.title,
  };
  const pathOf = new URL(auth.resourceMetadataUrl).pathname;
  for (const path of new Set([pathOf, '/.well-known/oauth-protected-resource'])) {
    scope.get(path, async (_req, reply) => reply.header('access-control-allow-origin', '*').send(document));
  }
}
