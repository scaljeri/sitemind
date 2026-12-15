import { parseRoleList, parseSourceRolesEnv } from './authz.js';

export interface AuthConfig {
  issuerUrl: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  sessionSecret: string;
  secureCookies: boolean;
  /** Empty means every signed-in user may enter; non-empty requires at least one matching role. */
  requiredRoles: string[];
  /** Optional per-source role overrides (`KEYCLOAK_SOURCE_ROLES`). */
  sourceRoles: Record<string, string[]>;
}

type Environment = Record<string, string | undefined>;

/** Old name → new name. Settings for Keycloak carry its prefix, not SiteMind's. */
const RENAMED: Record<string, string> = {
  SITEMIND_AUTH_ENABLED: 'KEYCLOAK_ENABLED',
  SITEMIND_OIDC_ISSUER_URL: 'KEYCLOAK_ISSUER_URL',
  SITEMIND_OIDC_CLIENT_ID: 'KEYCLOAK_CLIENT_ID',
  SITEMIND_OIDC_CLIENT_SECRET: 'KEYCLOAK_CLIENT_SECRET',
  SITEMIND_OIDC_REDIRECT_URI: 'KEYCLOAK_REDIRECT_URI',
};

const LOGIN_SETTINGS = [
  'KEYCLOAK_ISSUER_URL',
  'KEYCLOAK_CLIENT_ID',
  'KEYCLOAK_CLIENT_SECRET',
  'KEYCLOAK_REDIRECT_URI',
  'KEYCLOAK_REQUIRED_ROLES',
  'KEYCLOAK_SOURCE_ROLES',
  'SITEMIND_AUTH_SESSION_SECRET',
] as const;

/** Authentication is deliberately opt-in; local installations need no identity provider. */
export function authConfigFromEnv(env: Environment = process.env): AuthConfig | null {
  // Refused by name: silently ignoring an old name would turn login *off*.
  for (const [old, current] of Object.entries(RENAMED)) {
    if (env[old] !== undefined) throw new Error(`${old} no longer exists — it is called ${current} now.`);
  }
  const enabled = env.KEYCLOAK_ENABLED?.trim().toLowerCase();
  if (enabled === undefined || enabled === '') {
    // Settings without the switch are a half-done setup, not a decision: off
    // would leave a site its operator meant to protect open to everyone.
    const filled = LOGIN_SETTINGS.filter((name) => env[name]?.trim());
    if (filled.length) {
      throw new Error(
        `${filled.join(', ')} ${filled.length === 1 ? 'is' : 'are'} set but KEYCLOAK_ENABLED is not. ` +
        'Set KEYCLOAK_ENABLED=true to require login, or KEYCLOAK_ENABLED=false to leave the site open deliberately.',
      );
    }
    return null;
  }
  if (enabled === 'false') return null;
  if (enabled !== 'true') {
    throw new Error('KEYCLOAK_ENABLED must be true or false.');
  }

  const issuerUrl = required(env, 'KEYCLOAK_ISSUER_URL');
  const clientId = required(env, 'KEYCLOAK_CLIENT_ID');
  const clientSecret = required(env, 'KEYCLOAK_CLIENT_SECRET');
  const redirectUri = required(env, 'KEYCLOAK_REDIRECT_URI');
  const sessionSecret = required(env, 'SITEMIND_AUTH_SESSION_SECRET');
  if (Buffer.byteLength(sessionSecret, 'utf8') < 32) {
    throw new Error('SITEMIND_AUTH_SESSION_SECRET must be at least 32 bytes.');
  }

  const issuer = absoluteHttpUrl(issuerUrl, 'KEYCLOAK_ISSUER_URL');
  if (issuer.search || issuer.hash || issuer.username || issuer.password) {
    throw new Error('KEYCLOAK_ISSUER_URL must not contain credentials, a query, or a fragment.');
  }
  if (issuer.protocol !== 'https:' && !isLoopback(issuer.hostname)) {
    throw new Error('KEYCLOAK_ISSUER_URL must use HTTPS outside localhost.');
  }

  const callback = absoluteHttpUrl(redirectUri, 'KEYCLOAK_REDIRECT_URI');
  if (callback.pathname !== '/auth/callback' || callback.search || callback.hash || callback.username || callback.password) {
    throw new Error('KEYCLOAK_REDIRECT_URI must be an absolute URL ending in /auth/callback.');
  }
  const secureCookies = callback.protocol === 'https:';
  if (!secureCookies && !isLoopback(callback.hostname)) {
    throw new Error('KEYCLOAK_REDIRECT_URI must use HTTPS outside localhost.');
  }

  const requiredRoles = parseRoleList(env.KEYCLOAK_REQUIRED_ROLES, 'KEYCLOAK_REQUIRED_ROLES');
  const sourceRoles = parseSourceRolesEnv(env.KEYCLOAK_SOURCE_ROLES);

  return { issuerUrl, clientId, clientSecret, redirectUri, sessionSecret, secureCookies, requiredRoles, sourceRoles };
}

function required(env: Environment, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`${name} is required when KEYCLOAK_ENABLED=true.`);
  return value;
}

function absoluteHttpUrl(value: string, name: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be an absolute HTTP or HTTPS URL.`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error(`${name} must be an absolute HTTP or HTTPS URL.`);
  }
  return url;
}

function isLoopback(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}
