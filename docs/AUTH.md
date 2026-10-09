# Authentication and per-source access

SiteMind can restrict a source to the people who hold a role. An anonymous
visitor sees the sources without roles; a logged-in user also sees every source
that carries one of their roles. Who someone is comes from an identity
provider; what they may see is one field per source in `sitemind.config.json`.

## The three providers

`auth.provider` picks how visitors prove who they are.

| Provider | What it does |
| --- | --- |
| `none` | Nobody logs in; every source is public. The default when `auth` is absent, and exactly the behaviour from before this existed. |
| `keycloak` | OpenID Connect against one Keycloak realm: a browser login with a session cookie, and Bearer access tokens for the API and for MCP. |
| `builtin` | SiteMind's own user store. **Not implemented yet.** The name is reserved and selectable, and choosing it stops the app at startup with "not implemented yet; use none or keycloak" — it never runs open. |

## Roles on a source

```jsonc
"sources": [
  { "id": "handbook", "title": "Employee handbook" },
  { "id": "hr", "title": "HR policies", "roles": ["hr"] },
  { "id": "engineering", "title": "Engineering runbooks", "roles": ["engineering", "sre"] }
]
```

- A source **without** `roles` is visible to everyone, anonymous visitors included.
- A source **with** `roles` is visible to whoever holds **at least one** of them.
  Role names are compared exactly (`HR` is not `hr`).
- `roles` is a non-empty list of non-empty names. An empty list is an error,
  not "everyone": a list that was emptied by accident must not publish a source.
- `roles` on any source while `auth.provider` is `none` is a **startup error**.
  Nobody logs in then, so "HR only" would silently mean "everyone".

### What "visible" means

An invisible source behaves exactly like a source that does not exist —
everywhere, so that nothing confirms it is there:

- `/api/search` and `/api/ask`: the visible sources are the filter *inside* the
  search query, never a filter applied afterwards. `?sources=hr` from someone
  who may not see `hr` is dropped just like `?sources=nonexistent`. Selecting
  everything means everything *visible*. The model's prompt only ever contains
  visible passages, so neither the answer nor the citations can name another.
- `/api/config` lists only the visible sources (the source picker), and says
  `hiddenSources: true` to an anonymous visitor when logging in would show more
  — a yes or no, never which or how many.
- `/api/stats` and `/api/status` count only the visible sources: the totals add
  up to what is listed, not to the whole index.
- MCP: `sitemind_list_sources` lists the visible ones;
  `sitemind_search_passages` answers an invisible id with the same "Unknown
  source id(s)" error as a nonexistent one and lists only visible ids;
  `sitemind_get_page` answers a page id of an invisible source with the same
  "No page with id" as an id that does not exist.

Uploading is **not** part of this. `POST /api/upload/<source>`,
`GET /api/upload`, `DELETE` and the reconnect keep using
`SITEMIND_ACCESS_TOKEN` exactly as before: whoever holds the write key writes
into any source and sees the full source list. That key belongs to the scripts
that fill the index, not to people.

## Groups or roles

SiteMind reads **roles** from the access token (`rolesClaim`, by default
`realm_access.roles`), never Keycloak groups by themselves. The recommended
setup is *groups decide who, roles decide what*: assign the role to a group in
Keycloak and the members inherit it, so `sources[].roles` only ever names roles.
Client roles (`rolesClaim: "resource_access.sitemind.roles"`) and group names
through a Group Membership mapper (`rolesClaim: "groups"`, Full group path off)
work as well, without code changes.

The step-by-step version of all three, with the admin-console clicks, lives in
one place: [help/keycloak.md](../help/keycloak.md#roles-or-groups). That file
is also the built-in help source the app indexes, so it is what a user who asks
SiteMind itself gets to read; this section only points there, so the two cannot
drift apart. The demo realm has an example: `dave` holds no role of his own and
inherits `hr` from the group `HR`.

## Configuring Keycloak

```jsonc
"auth": {
  "provider": "keycloak",
  "keycloak": {
    "issuer": "https://login.example.com/realms/acme",
    "clientId": "sitemind",
    "publicUrl": "https://ask.example.com",
    "audience": "",
    "rolesClaim": "realm_access.roles",
    "backchannelUrl": ""
  }
}
```

| Key | Required | Meaning |
| --- | --- | --- |
| `issuer` | yes | The realm URL exactly as it appears in `iss` of a token. Absolute http(s). |
| `clientId` | yes | The confidential client SiteMind logs browsers in with. |
| `publicUrl` | yes | SiteMind's own external URL. The redirect URI (`<publicUrl>/auth/callback`), the post-logout URI, the `Secure` flag of the cookies (on for `https:`) and the MCP resource identifier (`<publicUrl>/mcp`) all come from it. Required, because deriving it from a `Host` header gets all four wrong behind a proxy. |
| `audience` | no | What `aud` must contain for a token that was *not* issued to `clientId` itself. Empty means `clientId`. |
| `rolesClaim` | no | Dotted path to the roles in the access token. `realm_access.roles` (default) for realm roles, `resource_access.<client>.roles` for client roles. A client id with a dot in it cannot be addressed this way. |
| `backchannelUrl` | no | Where SiteMind itself reaches the realm when that differs from `issuer` (containers; see below). The discovery document is fetched from there; its `issuer` must still equal `issuer`. |

Secrets come from the environment, never from the config file:

| Variable | When | Meaning |
| --- | --- | --- |
| `SITEMIND_SESSION_SECRET` | required for `keycloak` | At least 32 characters. Encrypts the state of a login in progress. `node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"` |
| `SITEMIND_KEYCLOAK_CLIENT_SECRET` | confidential client | The client secret. Left out, SiteMind acts as a public client (PKCE only). |
| `SITEMIND_KEYCLOAK_ISSUER`, `SITEMIND_KEYCLOAK_BACKCHANNEL_URL`, `SITEMIND_PUBLIC_URL` | optional | Override `issuer`, `backchannelUrl` and `publicUrl` per host. Empty is an error; set under provider `none` is an error. |
| `SITEMIND_MCP_TOKEN_ROLES` | optional | Roles of the static `SITEMIND_MCP_TOKEN`, comma-separated. See [MCP](#mcp). |

In Keycloak, the `sitemind` client is a confidential OpenID Connect client with
the standard flow on, PKCE method `S256`, the redirect URI
`<publicUrl>/auth/callback` and the post-logout redirect URI `<publicUrl>/*`.
The realm roles reach the access token through Keycloak's default `roles`
scope.

### Which tokens are accepted

A Bearer access token is accepted when all of this holds:

- the signature verifies against the realm's key set (fetched from `jwks_uri`
  of the discovery document, cached and refreshed by `jose`), with `RS256`,
  `ES256` or `PS256` — never a symmetric algorithm;
- `iss` equals `auth.keycloak.issuer`; `exp` lies in the future and `nbf`, if
  present, in the past (5 s tolerance);
- `aud` contains the audience (default: the client id) **or** `azp` is the
  client id. Keycloak names the client in `azp` for the tokens the `sitemind`
  client gets for itself, and in `aud` only through an audience mapper — which
  is what a token minted for another client (an MCP client, a script) needs.
  A token another application in the realm obtained for itself is refused;
- `typ` is `Bearer` when present, so an ID token (`typ: ID`) is not accepted
  as an access token even though its audience is right.

No `Authorization` header is an anonymous visitor. A header whose token fails
any check is a **401** with `WWW-Authenticate: Bearer realm="sitemind",
error="invalid_token"` — never a silent downgrade to anonymous, because a script
whose token expired would otherwise get answers from the public sources alone
and conclude the others say nothing. An identity provider that cannot be reached
is a **503** (`error.authunavailable`): the token may be fine.

## The browser login

`/auth/login` → Keycloak → `/auth/callback` → back to the page you were on.

- Authorization code flow with PKCE (`S256`), `state` and `nonce`. Those three
  travel in a short-lived (10 min) **encrypted** cookie scoped to
  `/auth/callback`, so an anonymous client hammering `/auth/login` costs the
  server no memory. The ID token is checked for issuer, audience and nonce.
- The session lives **on the server**, keyed by an opaque random id in an
  `HttpOnly`, `SameSite=Lax` cookie (`Secure` when `publicUrl` is https). The
  tokens never reach the browser.
- The access token is refreshed with the refresh token 30 s before it
  expires; concurrent requests share one refresh. A refused refresh ends the
  session; an unreachable Keycloak keeps it and tries again on the next request.
  The session ends when the refresh token does (Keycloak's SSO idle timeout).
- `POST /auth/logout` needs the `x-csrf-token` header (the value comes with
  `/api/config`, which only the page's own origin can read). It ends the session
  and sends the browser to Keycloak's `end_session_endpoint`, so the SSO session
  ends as well. It is a POST and not a link because a GET logout can be fired
  by any page with an `<img>`. This is the only state-changing route that a
  cookie authenticates; the reconnect and the uploads take a Bearer token.
- `returnTo` is limited to a local path: `//evil.example` and `https://…` become `/`.
- A failed login lands on `/?login=failed`; the UI says so in the visitor's
  language and the reason goes to the server log.
- The permissions of an answer are fixed when it starts. A long `/api/ask`
  stream is **not** cut off when the access token expires halfway: the check
  happened before the first passage was fetched, and everything streamed after
  that came from that search.

Two limits of the in-memory session store: a restart logs everybody out, and
more than one replica needs sticky sessions. SQLite already limits SiteMind to
one replica (see the Dockerfile), so in practice only the first one applies.

## Tokens for scripts, agents and the API

Every route that the UI uses also takes `Authorization: Bearer <access token>`.

**Client credentials** — a script without a user. Give the client a service
account with the roles it should see and an audience mapper that adds
`sitemind` to `aud`:

```bash
TOKEN=$(curl -s http://localhost:8080/realms/sitemind/protocol/openid-connect/token \
  -d grant_type=client_credentials -d client_id=sitemind-service \
  -d client_secret=sitemind-service-secret | jq -r .access_token)
curl -s -H "Authorization: Bearer $TOKEN" 'http://localhost:4173/api/search?q=rollback'
```

**Device flow** — a command-line tool acting for a person:

```bash
curl -s http://localhost:8080/realms/sitemind/protocol/openid-connect/auth/device -d client_id=sitemind-mcp
# open verification_uri_complete in a browser and log in, then:
curl -s http://localhost:8080/realms/sitemind/protocol/openid-connect/token \
  -d grant_type=urn:ietf:params:oauth:grant-type:device_code \
  -d client_id=sitemind-mcp -d device_code=<device_code>
```

## MCP

`/mcp` accepts two credentials:

1. **An OAuth access token** (provider `keycloak`). With a provider configured
   `/mcp` exists even without `SITEMIND_MCP_TOKEN`, because the user's token is
   then the credential. Its roles decide the sources, exactly as on the website.
   This follows the MCP authorization spec: SiteMind is the resource server,
   Keycloak the authorization server.
   - `GET /.well-known/oauth-protected-resource/mcp` (and the bare
     `/.well-known/oauth-protected-resource`) serves RFC 9728 metadata naming
     the issuer under `authorization_servers` and `<publicUrl>/mcp` as the
     `resource`.
   - A request without a valid token gets a 401 with
     `WWW-Authenticate: Bearer realm="sitemind", resource_metadata="<that URL>"`,
     which is how an MCP client discovers where to log in.
   - The client then runs the authorization code flow with PKCE against
     Keycloak. It needs a client there: either a pre-registered public client
     such as the demo's `sitemind-mcp` (loopback redirect URIs, device flow on,
     an audience mapper for `sitemind`), or Keycloak's dynamic client
     registration if you enable it for the realm. Keycloak ignores the RFC 8707
     `resource` parameter, so the audience mapper is what makes the token
     acceptable to SiteMind.
2. **The static `SITEMIND_MCP_TOKEN`**, as before. It is a shared secret that
   identifies nobody, so by default it sees what an anonymous visitor sees: the
   sources without roles. `SITEMIND_MCP_TOKEN_ROLES=hr,engineering` gives it
   roles — a decision written down in the deployment, not a default. Setting
   that variable without `SITEMIND_MCP_TOKEN`, or under provider `none` (where
   no source can carry roles), is a startup error.

A session cookie is never an MCP credential.

The protected-resource metadata names `<publicUrl>/mcp` as the resource. With
`SITEMIND_MCP_PORT` set, `/mcp` lives on another port; an MCP client that checks
the resource against the URL it connected to then needs that port to be reached
under `publicUrl` as well (an ingress routing `/mcp` there).

## Local setup with docker compose

`docker-compose.yml` runs Keycloak 26 with a demo realm and SiteMind built from
the Dockerfile.

```bash
docker compose up --build
node scripts/upload.js --url http://localhost:4173 --token demo-upload-token --source handbook deploy/demo/handbook.json
node scripts/upload.js --url http://localhost:4173 --token demo-upload-token --source hr deploy/demo/hr.json
node scripts/upload.js --url http://localhost:4173 --token demo-upload-token --source engineering deploy/demo/engineering.json
```

Open http://localhost:4173 and log in:

| User | Password | Roles | Sees |
| --- | --- | --- | --- |
| alice | alice | `hr` | handbook, hr |
| bob | bob | `engineering` | handbook, engineering |
| carol | carol | — | handbook |
| dave | dave | `hr`, inherited from the group `HR` | handbook, hr |
| (anonymous) | | | handbook, plus the "log in to see more" hint |

Both the index and Keycloak's database live in named volumes (`sitemind-data`,
`keycloak-data`): they survive `docker compose down`, and `docker compose down -v`
deletes them. The demo realm is imported once, into an empty `keycloak-data`;
after that, changes made in the admin console are kept, and an edited realm file
only takes effect after `down -v`.

The Keycloak admin console is http://localhost:8080 (admin/admin). Port 8080
taken? `KEYCLOAK_PORT=18080 docker compose up --build` moves Keycloak and sets
`SITEMIND_KEYCLOAK_ISSUER` to match; SiteMind itself stays on 4173, because the
demo realm's redirect URIs name that port. The realm
export is `deploy/keycloak/sitemind-realm.json`; the SiteMind config
`deploy/sitemind.compose.json`. Every secret in the compose file is a demo
value.

**Two URLs, one issuer.** The browser reaches Keycloak at `localhost:8080`; the
sitemind container cannot (`localhost` is the container itself) and reaches it
at `keycloak:8080`. A token's `iss` has to be one fixed value regardless. The
compose file therefore sets `KC_HOSTNAME=http://localhost:8080` (the public
URL, and so the issuer) and `KC_HOSTNAME_BACKCHANNEL_DYNAMIC=true` (requests
arriving over the internal network get internal URLs for the token endpoint and
the key set). SiteMind reads the discovery document from
`backchannelUrl: http://keycloak:8080/realms/sitemind` and keeps checking `iss`
against `issuer: http://localhost:8080/realms/sitemind`. The authorization and
logout endpoints in that document stay on `localhost:8080`, which is where the
browser is sent.

The demo config has `"embed": null` — keyword search only — so the stack needs
no model to show login and the source filter. Answers need a chat model; it
points at an Ollama on the host (`host.docker.internal:11434`). For vector
search, start the embedding image as well:

```bash
SITEMIND_CONFIG=/app/deploy/sitemind.compose-embed.json docker compose --profile embed up --build
```

(That image is about 9 GB; see `embedding/README.md`.)

`docker compose down -v` removes the containers and the index volume.
