# Keycloak and per-source access {#keycloak}

## Signing in {#login}

When login is enabled, open SiteMind and sign in with your Keycloak account. After sign-in the browser returns to the page you requested.

## Enabling login {#enable}

Set `KEYCLOAK_ENABLED=true` to require a session for the web application. Configure the issuer, client, callback and session secret in the server environment.

## Realm address {#issuer}

Set `KEYCLOAK_ISSUER_URL` to the realm URL. Both the browser and the SiteMind process must be able to reach it.

## Client settings {#client}

Register a confidential OpenID Connect client with Standard Flow enabled. Set `KEYCLOAK_CLIENT_ID` and `KEYCLOAK_CLIENT_SECRET` from that client.

## Callback address {#callback}

Register the exact public callback URL in Keycloak and set `KEYCLOAK_REDIRECT_URI` to that value. It ends in `/auth/callback`. Use the same hostname when opening the site.

## Session storage {#sessions}

Configure `SITEMIND_AUTH_SESSION_SECRET` as a persistent secret. SiteMind stores active sessions alongside its index. Signing out revokes the SiteMind session.

## Site access {#entry}

Set `KEYCLOAK_REQUIRED_ROLES` to limit who may enter the site. Leave it empty to admit all signed-in users.

## Source access {#sources}

A source can declare roles at registration or in the SiteMind configuration. An authorized visitor can search that source and see its statistics. Configure overrides using `KEYCLOAK_SOURCE_ROLES`.

## Assigning roles {#roles}

Use realm roles or roles on the SiteMind client. Assign roles directly or through groups. Sign in again after changing a role to refresh the SiteMind session.

## Local demo {#demo}

Run `docker compose -f compose.yaml -f compose.keycloak.yaml up --build` and open SiteMind at http://127.0.0.1:4173. The repository README lists the demonstration accounts.

## Changing the demo port {#port}

Set `KEYCLOAK_PORT` in the Compose environment if port 8080 is occupied. The bundled identity provider listens on that port and uses it in its published realm address.

## Keeping demo accounts {#volume}

The bundled Keycloak stores its local database in the keycloak-data volume. Recreating the container preserves accounts, groups and roles. Removing the volume resets the demo database.

## Access for scripts {#scripts}

Upload clients use the write token. MCP clients use the separate read token. A browser session and its role selection apply to the visitor-facing routes.
