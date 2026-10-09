# Keycloak and per-source access {#top}

SiteMind can limit a source to the people who hold a role. Who someone is comes
from an identity provider, Keycloak; what they may see is decided per source in
SiteMind's configuration file. This page is for administrators who set that up
and for users who wonder why they do or do not see a source. The developer
reference is `docs/AUTH.md`.

## Who sees what {#overview}

- A source **without** `roles` is public: everyone sees it, also without
  logging in.
- A source **with** `roles` is visible to whoever holds **at least one** of
  those roles. Role names are compared exactly: `HR` is not `hr`.
- A source someone may not see behaves as if it does not exist — in the source
  picker, the search, the answer and its citations, the statistics and every
  MCP tool. Nothing confirms that it is there.
- Uploading is separate: the upload token `SITEMIND_ACCESS_TOKEN` writes into
  any source. It belongs to the scripts that fill the index, not to people.

## The three auth providers {#providers}

`auth.provider` in the configuration picks how visitors prove who they are:

- `none` — nobody logs in and every source is public. This is the default
  when there is no `auth` section. A source with `roles` is then a startup
  error, because "HR only" would silently mean "everyone".
- `keycloak` — OpenID Connect against one Keycloak realm: a browser login
  with a session cookie, and Bearer access tokens for the API and for MCP.
- `builtin` — reserved for a user store inside SiteMind. It is not
  implemented: choosing it stops the app at startup with "not implemented yet"
  rather than running without authentication.

## Limiting a source to roles {#source-roles}

Roles go on the source in `sitemind.config.json`:

```json
{
  "sources": [
    { "id": "handbook", "title": "Employee handbook" },
    { "id": "hr", "title": "HR policies", "roles": ["hr"] },
    { "id": "engineering", "title": "Engineering runbooks", "roles": ["engineering", "sre"] }
  ]
}
```

Here everyone sees the handbook, people with the role `hr` also see the HR
policies, and people with `engineering` or `sre` also see the runbooks.
`roles` must be a non-empty list: an empty list is an error rather than
"everyone", so a list emptied by accident cannot publish a source. Leave the
key out to make a source public.

## Configuring SiteMind for Keycloak {#configure}

```json
{
  "auth": {
    "provider": "keycloak",
    "keycloak": {
      "issuer": "https://login.example.com/realms/acme",
      "clientId": "sitemind",
      "publicUrl": "https://ask.example.com",
      "rolesClaim": "realm_access.roles"
    }
  }
}
```

- `issuer` — the realm URL exactly as it appears in the `iss` claim of a token.
- `clientId` — the Keycloak client SiteMind logs browsers in with.
- `publicUrl` — SiteMind's own external address. The login callback
  (`<publicUrl>/auth/callback`), the logout return address, the `Secure` flag
  of the cookies and the MCP resource address all come from it.
- `rolesClaim` — where the roles are in the access token, as a dotted path.
  The default `realm_access.roles` reads realm roles.
- `audience` (optional) — what `aud` must contain for tokens that other clients
  obtained; empty means the client id.
- `backchannelUrl` (optional) — where SiteMind itself reaches Keycloak when that
  differs from the issuer, as inside docker compose.

Two secrets come from the environment, never from the file:
`SITEMIND_SESSION_SECRET` (at least 32 characters, required) and
`SITEMIND_KEYCLOAK_CLIENT_SECRET` (the client secret of a confidential
client).

Three addresses may also come from the environment, because they belong to
the machine rather than to the config file: `SITEMIND_KEYCLOAK_ISSUER`,
`SITEMIND_KEYCLOAK_BACKCHANNEL_URL` and `SITEMIND_PUBLIC_URL` override
`issuer`, `backchannelUrl` and `publicUrl`. One image and one config file can
then run on hosts where Keycloak or SiteMind sits at a different address. A
variable that is set but empty is an error, and so is one set while the
provider is `none`.

There is no separate login URL to configure. The browser is sent to the
authorization endpoint and the backend checks tokens against the signing keys;
both come from the discovery document at `<issuer>/.well-known/openid-configuration`.

## Setting up the client in Keycloak {#keycloak-client}

In the Keycloak admin console, in your realm:

1. **Clients → Create client.** Client type OpenID Connect, client ID
   `sitemind`.
2. Turn **Client authentication** on (a confidential client) and keep
   **Standard flow** on.
3. **Valid redirect URIs:** `<publicUrl>/auth/callback`. **Valid post logout
   redirect URIs:** `<publicUrl>/*`.
4. Under **Advanced**, set **Proof Key for Code Exchange Code Challenge
   Method** to `S256`.
5. Copy the secret from the **Credentials** tab into
   `SITEMIND_KEYCLOAK_CLIENT_SECRET`.

Realm roles reach the access token through Keycloak's default `roles` client
scope; nothing else is needed for the default `rolesClaim`.

## Roles or groups? {#roles-or-groups}

SiteMind reads **roles** from the access token — by default the realm roles in
`realm_access.roles`. It does not look at Keycloak groups unless you tell it to.

The usual practice, and the recommended one: **groups decide who, roles decide
what.** A group is a set of people ("HR department", "Team Platform"); a role is
a permission ("may read the HR source"). Assign the role to the group in
Keycloak, and every member of the group inherits it. People then join or leave
groups, and the sources in SiteMind only ever name roles. Renaming or
reorganising a group then never touches SiteMind's configuration.

There are three ways to set it up; all three work without any change to
SiteMind's code.

## Variant 1: realm roles assigned to groups (recommended) {#groups-with-roles}

1. **Realm roles → Create role**, for example `hr`.
2. **Groups → Create group**, for example `HR`.
3. Open the group, tab **Role mapping → Assign role**, filter on realm roles,
   tick `hr`, **Assign**.
4. **Users →** a user **→ Groups → Join group**, choose `HR`.
5. In SiteMind: `"roles": ["hr"]` on the source. `rolesClaim` stays the default
   `realm_access.roles`.

Keycloak puts the user's effective realm roles in the token, including the ones
inherited from groups, so the member sees the source after logging in again.

## Variant 2: client roles {#client-roles}

Roles that belong to the `sitemind` client instead of the whole realm keep the
realm's role list clean when many applications share it.

1. **Clients → sitemind → Roles → Create role**, for example `hr`.
2. Assign it to a group (or a user): **Role mapping → Assign role**, filter on
   client roles, tick `sitemind hr`.
3. In SiteMind: `"rolesClaim": "resource_access.sitemind.roles"` and
   `"roles": ["hr"]` on the source.

A client id with a dot in it cannot be addressed by this dotted path.

## Variant 3: group names as roles {#group-claim}

SiteMind can also read group membership directly, with group names taking the
place of role names:

1. **Clients → sitemind → Client scopes → sitemind-dedicated → Configure a new
   mapper** (or **Add mapper → By configuration**) **→ Group Membership.**
2. Name it `groups`, set **Token Claim Name** to `groups`, turn **Full group
   path** off, and keep **Add to access token** on.
3. In SiteMind: `"rolesClaim": "groups"` and the group names on the source, for
   example `"roles": ["HR"]`.

With **Full group path** on, the names arrive as `/HR` or `/Company/HR`, and the
source must then list exactly that. With it off, two groups with the same name
under different parents become indistinguishable — one reason variant 1 is the
recommended one.

## Checking what a token carries {#check-token}

**Clients → sitemind → Client scopes → Evaluate**, pick a user, then **Generated
access token**. Look for the claim `rolesClaim` points at: `realm_access.roles`,
`resource_access.sitemind.roles` or `groups`. If the role SiteMind expects is not
in it, the user does not see the source. A user who just got a new role or
group has to log in again before the token carries it.

## Tokens for scripts and the API: client credentials {#client-credentials}

A script without a user gets a token with the client credentials grant:

1. Create a confidential client (for example `sitemind-service`) with **Service
   accounts roles** on.
2. Give its service account the roles it should see (**Service account roles**
   tab).
3. Add an **Audience** mapper to the client (its dedicated client scope →
   **Add mapper → By configuration → Audience**) with **Included Client
   Audience** `sitemind` and **Add to access token** on.

```bash
TOKEN=$(curl -s https://login.example.com/realms/acme/protocol/openid-connect/token \
  -d grant_type=client_credentials -d client_id=sitemind-service \
  -d client_secret="$CLIENT_SECRET" | jq -r .access_token)
curl -s -H "Authorization: Bearer $TOKEN" 'https://ask.example.com/api/search?q=rollback'
```

## MCP clients and OAuth {#mcp-oauth}

With provider `keycloak`, `/mcp` accepts a user's access token, and that
user's roles decide which sources the AI client sees — exactly as on the
website. SiteMind follows the MCP authorization specification: a request
without a valid token gets a 401 that points to
`/.well-known/oauth-protected-resource/mcp`, which names the Keycloak realm.
The MCP client then logs the user in with the authorization code flow and
PKCE.

The MCP client needs a client in Keycloak: a public client (for example
`sitemind-mcp`) with loopback redirect URIs such as `http://127.0.0.1/*`, and an
Audience mapper that adds `sitemind` to the token. Keycloak ignores the
`resource` parameter of the request, so the Audience mapper is what makes the
token acceptable to SiteMind.

## Device flow for command-line tools {#device-flow}

A command-line tool acting for a person can use the device flow. Turn on
**OAuth 2.0 Device Authorization Grant** for its public client, then:

```bash
curl -s https://login.example.com/realms/acme/protocol/openid-connect/auth/device -d client_id=sitemind-mcp
# open verification_uri_complete in a browser and log in, then:
curl -s https://login.example.com/realms/acme/protocol/openid-connect/token \
  -d grant_type=urn:ietf:params:oauth:grant-type:device_code \
  -d client_id=sitemind-mcp -d device_code=<device_code>
```

## The static MCP token {#mcp-token}

`SITEMIND_MCP_TOKEN` is a shared secret for MCP that identifies nobody. By
default it sees what an anonymous visitor sees: the public sources.
`SITEMIND_MCP_TOKEN_ROLES=hr,engineering` gives it roles explicitly. Setting
that variable without `SITEMIND_MCP_TOKEN`, or with provider `none`, is a
startup error. A browser session cookie is never accepted on `/mcp`.

## Local setup with docker compose {#docker-compose}

The repository contains a complete local setup: `docker compose up --build`
starts Keycloak 26 with a demo realm and SiteMind built from the Dockerfile.
Upload the demo content with the upload script (see `docs/AUTH.md` for the
exact commands), then open http://localhost:4173 and log in as one of the demo
users: `alice` (role `hr`), `bob` (role `engineering`), `carol` (no roles) or
`dave` (no role of his own, member of the group `HR`, so he inherits `hr` —
variant 1 above). Their passwords are demo values listed in `docs/AUTH.md`.
The index and Keycloak's own data are kept in Docker volumes, so users, roles
and uploaded content survive `docker compose down`; `docker compose down -v`
starts over from the demo realm.

The Keycloak admin console is http://localhost:8080. If port 8080 is taken on
your machine, start with `KEYCLOAK_PORT=18080 docker compose up --build`:
Keycloak moves to that port and SiteMind's issuer follows it.

Every secret in that compose file is a demo value and must be replaced before
the setup runs anywhere but your own machine. The demo uses keyword search
only (`"embed": null`) so it needs no embedding model.

## Troubleshooting: issuer mismatch {#issuer-mismatch}

Symptom: SiteMind says the login server cannot be reached (HTTP 503, "The
identity provider cannot be reached") although Keycloak is up, and the server
log says the discovery document "names issuer … but auth.keycloak.issuer is
…".

The issuer is the `iss` claim of every token and must be one fixed value.
Keycloak derives it from the address it was reached at, unless its hostname is
configured. Set `KC_HOSTNAME` to Keycloak's public URL, and set `issuer` in
SiteMind to exactly `<that URL>/realms/<realm>` — same scheme, host, port and
path. When SiteMind reaches Keycloak at another address (a container network),
put that address in `backchannelUrl` and keep `issuer` on the public one; with
`KC_HOSTNAME_BACKCHANNEL_DYNAMIC=true` Keycloak answers internal requests with
internal URLs while the issuer stays the same.

## Troubleshooting: a token is refused (audience) {#audience}

Symptom: a script or MCP client gets **401** with `error="invalid_token"` ("The
access token is invalid or has expired.") for a token that is fresh.

SiteMind accepts a token when its `aud` contains the audience (by default the
client id `sitemind`) or when its `azp` is the `sitemind` client itself. A token
that another client obtained — a service client, an MCP client — carries that
other client in `azp`, so it needs an **Audience** mapper on that client that
adds `sitemind` to `aud`. An ID token is never accepted in place of an access
token, and an expired token is a 401 too, never a quiet fallback to anonymous.

## Troubleshooting: the login redirect fails (publicUrl) {#public-url}

Symptom: Keycloak shows "Invalid parameter: redirect_uri", the browser lands on
the wrong host after login, or the session cookie does not stick.

`publicUrl` must be the address visitors use, exactly — scheme, host and port —
because the callback `<publicUrl>/auth/callback` is built from it and must be
listed in the client's **Valid redirect URIs**. Behind a reverse proxy that is
the proxy's address, not the container's. With an `https://` public URL the
cookies are marked `Secure`, so the site must really be served over HTTPS.

## Troubleshooting: a user does not see a source {#missing-roles}

1. Check the source's `roles` in the configuration — spelling and case count.
2. Evaluate the user's access token (see "Checking what a token carries") and
   find the role at the path `rolesClaim` names.
3. A role or group assigned after the login only arrives with a new token: log
   out and in again.
4. With groups as roles (variant 3), check whether **Full group path** is on;
   then the names start with a slash.

## Logging in and sessions {#sessions}

The browser login uses the authorization code flow with PKCE. SiteMind keeps
the session on the server; the browser only holds an opaque, HttpOnly session
cookie, never a token. The access token is refreshed automatically; the session
ends when Keycloak's refresh token does (the realm's SSO idle timeout). A
restart of SiteMind logs everybody out. A long answer that is being written
keeps the permissions it started with, even if the token expires halfway.
