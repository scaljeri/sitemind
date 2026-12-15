# SiteMind

SiteMind indexes documents you upload and answers questions about them with
citations. It does not crawl sources itself: you push content with the included
scripts or HTTP API, and run the models locally (Ollama) or on an
OpenAI-compatible server (vLLM, llama.cpp). Run it on your own machine or
deploy it to Kubernetes. Login is optional; see
[Optional Keycloak login](#optional-keycloak-login).

![SiteMind answering a question with numbered citations to the uploaded pages](docs/images/sitemind.png)

## Quick start

### 1. Choose your model server

SiteMind uses a chat model for answers and an embedding model for search.
If you already run an OpenAI-compatible server (such as vLLM or llama.cpp),
skip the downloads and set its URL and model names in `.env` in step 2.

For a local setup with Ollama, start Ollama first (`ollama serve` if it is
not already running), then download SiteMind's two default models:

```bash
ollama pull mistral-small:24b   # chat
ollama pull bge-m3              # embeddings
```

For help choosing models, see [MODEL-CHOICE.md](MODEL-CHOICE.md).

### 2. Create `.env`

Requires Node.js 24 or newer:

```bash
node scripts/setup.js
```

This configures your model servers and generates `SITEMIND_ACCESS_TOKEN`
(required for uploading content). You can also copy `.env.example` and edit it
by hand.

### 3. Start SiteMind

**With Docker Compose** (Docker or Podman):

```bash
# Without login
docker compose up --build

# With local Keycloak login (sign in as alice / alice)
docker compose -f compose.yaml -f compose.keycloak.yaml up --build
```

Using Podman? Run `./start.sh --build` to start the Keycloak stack (it also
handles an internal `ca-bundle.pem` automatically). See
[Docker Compose and Podman](#docker-compose-and-podman) for details.

**With Node** (Node.js 24+ with built-in SQLite):

```bash
npm ci
npm start
```

Open **http://127.0.0.1:4173** (use this exact address, not `localhost`).

### 4. Add your first content

The index starts empty. Push a local folder of documents (Markdown, text, HTML,
PDF, Word `.docx`) or crawl a website:

```bash
# Upload a local folder
node scripts/upload-folder.js --source my-docs --title "My documents" ./documents

# Or crawl a website
node scripts/crawl.js --source my-site --title "My docs" https://docs.example.com/
```

See [Adding content](#adding-content) for Jira imports, prepared JSON exports
and the upload API.

## Configuration

Settings come from two files:

- [`.env`](.env.example): tokens, model hosts, optional Keycloak settings and
  per-host overrides.
- [`sitemind.config.json`](sitemind.config.json): shared defaults for answers,
  chunking, search and the server. No source or model endpoint needs to be
  added to this file to use the import scripts.

Set personal model hosts and names in `.env`. Without overrides SiteMind uses
`mistral-small:24b` and `bge-m3` on local Ollama. Protocol detection is automatic;
existing `chat` and `embed` overrides (including `protocol`) remain supported.
Set a model name to an empty string for model discovery, or `"embed": null` in
JSON for keyword-only search.

By default sources are registered through the upload API and stored in the
database. Existing `sources` declarations still work. If an existing index
contains unregistered sources, omitting `sources` stops startup instead of
deleting their pages: restore the previous declarations, including their roles.
An explicit `sources` array still prunes removed declarations as before.

Key environment variables (full list in [`.env.example`](.env.example)):

| Variable | Purpose |
| --- | --- |
| `SITEMIND_ACCESS_TOKEN` | Enables upload and delete endpoints (`/api/upload/*`). Without it they are disabled. |
| `SITEMIND_MCP_TOKEN` | Enables the read-only `/mcp` endpoint for AI clients ([docs/MCP.md](docs/MCP.md)). |
| `SITEMIND_CHAT_HOST`, `SITEMIND_EMBED_HOST` | Model server URLs (override `sitemind.config.json`). |
| `SITEMIND_CHAT_MODEL`, `SITEMIND_EMBED_MODEL` | Model names (override `sitemind.config.json`). |
| `SITEMIND_DATA_DIR` | Host directory for SQLite storage in Docker Compose (default: named volume). |
| `SITEMIND_DEBUG` | Set `true` to log per-step question timings (default `true` in Compose). |

## Adding content

All import scripts read `SITEMIND_ACCESS_TOKEN` and `SITEMIND_URL` (default
`http://127.0.0.1:4173`) from `.env`, register new sources automatically, skip
unchanged items on reruns, and never delete items that disappeared at the
source. Run any script with `--help` for all options.

An item is identified by its `id` within the source; a SHA-256 hash of its
content decides whether it changed. The same `id` with new content replaces the
old version, and the same content under a new `id` is stored as a second item.
The crawler and the folder uploader derive the `id` from the URL, so a moved
page becomes a new item and the old one stays until you delete it. See
[docs/README.md](docs/README.md#identity-and-updates-id-plus-a-content-hash).

### Local documents

Requires `npm ci` (run from a local checkout, not inside the container image):

```bash
node scripts/upload-folder.js --source local-docs --title "Local documents" ./documents
```

Supports text, Markdown, HTML, searchable PDF and `.docx` (scanned PDFs need
OCR first; old `.doc` files must be converted). Run without arguments for
interactive prompts; settings are remembered in `.upload-folder.json` so reruns
need only `--source local-docs`. Citations use `file://` links. See
[docs/README.md](docs/README.md#uploading-a-folder-of-documents) for details.

### Website crawler

Requires `npm ci`:

```bash
node scripts/crawl.js --source my-docs --title "My documentation" https://docs.example.com/
```

Crawls links on the same origin under the starting path (default limit: 500
pages, override with `--max-pages`). Run without arguments for interactive
prompts; settings are saved in `.crawl.json` so reruns need only `--source`.
For a website that requires a Bearer token, set `CRAWL_TOKEN` in `.env`
(without `Bearer `; sent only to the crawled origin). Does not render
JavaScript or interpret `robots.txt`.

### Jira Data Center / Server

Add your Jira settings to `.env`:

```dotenv
JIRA_URL=https://jira.example.com
JIRA_TOKEN=your-personal-access-token
JIRA_PROJECT=PROJ
```

Then run:

```bash
node scripts/jira.js --project PROJ
```

Uploads each issue and its comments with deep-link anchors. Reruns use the
last completed run for the same Jira instance, project, SiteMind address and
source, with one hour of overlap. An empty source or an older checkpoint
without endpoint information gets a full import. Use `--full` to request one.
Behind an internal CA, pass `--ca ca-bundle.pem` or set `JIRA_CA_FILE` in `.env`. Jira Cloud is
not supported. See [docs/JIRA.md](docs/JIRA.md).

### Prepared JSON items and HTTP API

```bash
node scripts/upload.js --source my-docs --title "My docs" ./export
```

Uploads UTF-8 JSON files containing items with `id`, `url`, `title` and `body` (no
`npm ci` needed — `scripts/upload.js` is standalone). See
[docs/README.md](docs/README.md) for the item format.

You can also manage sources directly via HTTP using `SITEMIND_ACCESS_TOKEN`:
- `POST /api/upload` with `{ "id", "title", "url"? }` registers a source.
- `DELETE /api/upload/<id>` removes an API-registered source and its pages.
  (Sources defined in `sitemind.config.json` are removed by editing the config
  and restarting.)

## Docker Compose and Podman

The Compose setup is for local testing and binds to `127.0.0.1`. In Compose,
use container-reachable model addresses such as `host.docker.internal` (not
`localhost`). `sitemind.config.json` is baked into the image, so changes there
require `--build`.

- **Without login:** `docker compose up --build`
- **With Keycloak:** `docker compose -f compose.yaml -f compose.keycloak.yaml up --build`
  Sign in at http://127.0.0.1:4173 as **alice / alice** (Keycloak admin at
  http://127.0.0.1:8080 as **admin / admin**, realm `sitemind`). These are
  public test credentials — never use them in production.
- **Linux (Docker Engine):** add `-f compose.linux.yaml` for
  `host.docker.internal` and ensure Ollama listens on an interface reachable
  from containers.
- **Host storage:** set `SITEMIND_DATA_DIR=./data` in `.env` (folder must be
  writable by UID `10001`). Always stop the stack (`docker compose down`,
  without `-v`) before switching modes or copying SQLite files (`index.db` plus
  its `-wal`/`-shm` files).
- **Internal HTTPS CA:** place your PEM bundle in `ca-bundle.pem` at the repo
  root (ignored by Git):
  - Docker (BuildKit): add `-f compose.ca.yaml` to your `docker compose`
    command.
  - Podman: run `./start.sh --build`, or build manually with
    `podman build --secret id=npm_ca,src=ca-bundle.pem -t localhost/sitemind:local .`
    and start with `podman compose ... up --no-build`.
- **Slow first answer?** Compose enables `SITEMIND_DEBUG=true` so logs show
  where time is spent (queue, embedding, index lookup, first token). A long
  wait before the first token is usually Ollama loading the chat model.
  `chat.firstTokenTimeoutMs` (default: 600,000 ms) includes waiting for response
  headers; once tokens arrive, only silence times out, not the whole answer.
  Set `SITEMIND_DEBUG=false` in `.env` to quiet the logs.

The bundled Keycloak demo uses port 8080 by default. Set `KEYCLOAK_PORT` in `.env` to change it. The `keycloak-data` volume preserves demo users and roles across container recreation.

SiteMind indexes its built-in help at startup and includes it in source-filtered searches. Set `"help": false` in `sitemind.config.json` to disable it.

`npm run test:e2e` builds the images and checks both stacks end to end: health, the login gate, signing in as alice and signing out. It uses its own Compose project and removes it afterwards, but needs ports 4173 and 8080 free. Set `CONTAINER_ENGINE=podman` to use Podman.

## Optional Keycloak login

Login is off by default. To enable it in your own environment, create a
confidential OpenID Connect client in your Keycloak realm with **Standard Flow**
enabled, set its redirect URI to `https://sitemind.example/auth/callback`, and
add `https://sitemind.example/` to **Valid post logout redirect URIs**.

Add these variables to `.env` (or your secret manager):

```dotenv
KEYCLOAK_ENABLED=true
KEYCLOAK_ISSUER_URL=https://keycloak.example/realms/sitemind
KEYCLOAK_CLIENT_ID=sitemind
KEYCLOAK_CLIENT_SECRET=your-client-secret
KEYCLOAK_REDIRECT_URI=https://sitemind.example/auth/callback
SITEMIND_AUTH_SESSION_SECRET=at-least-32-random-bytes
```

Generate a session secret with:

```bash
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

Notes:
- `KEYCLOAK_ISSUER_URL` is the **realm** URL, not the Keycloak server root.
- HTTPS is required outside localhost.
- The UI and user APIs require login; `/api/health` stays open for probes, and
  `/api/upload/*` and `/mcp` keep their separate bearer tokens.
- **Role-based access (optional):** set `KEYCLOAK_REQUIRED_ROLES` to restrict
  app entry to users holding one of those Keycloak roles (leave unset to allow
  all signed-in users). Set `KEYCLOAK_SOURCE_ROLES` (e.g.
  `jira:jira,hr:hr|admin`) or add `"roles": ["jira"]` to a source in
  `sitemind.config.json` / `POST /api/upload` to restrict specific sources while
  leaving all other sources open to every signed-in user. Search results and
  index statistics (including chunk counts, model and last upload) reflect
  only that user's current sources. See
  [`.env.example`](.env.example) for details.
- Signing out ends both the SiteMind session and the Keycloak session. Active
  sessions are stored in `<dbPath>.sessions` so logout survives restarts.
- Keep `.env` and real secrets out of Git.

## Deploy to Kubernetes

`k8s/deployment.yaml` defines a single-replica Deployment, PVC and internal
ClusterIP Service:

1. Build and push the image. Set `REGISTRY_HOST` and `REGISTRY_PROJECT` in
   `.env` (optionally `CONTAINER_ENGINE=podman` and `BUILD_PLATFORM`), then:

   ```bash
   npm run build   # sitemind:latest; passes ca-bundle.pem as a build secret when present
   npm run push    # tags and pushes <REGISTRY_HOST>/<REGISTRY_PROJECT>/sitemind:<package version>
   ```

2. Edit `k8s/deployment.yaml` for your image, model URLs, PVC storage class and
   upload/MCP tokens (do not commit real tokens).
3. *(Optional)* For Keycloak login, create the Secret from a private env file
   containing the `KEYCLOAK_*` and `SITEMIND_AUTH_SESSION_SECRET` values:

   ```bash
   kubectl create secret generic sitemind-keycloak \
     --from-env-file=/secure/path/sitemind-keycloak.env \
     --dry-run=client -o yaml | kubectl apply -f -
   ```

4. Apply the manifest and expose Service `sitemind` (port `4173`) behind your
   TLS Ingress:

   ```bash
   kubectl apply -f k8s/deployment.yaml
   kubectl get pods,svc -l app=sitemind
   ```

   For a quick check without an Ingress: `kubectl port-forward svc/sitemind 4173:4173`.

Keep **one replica** on a `ReadWriteOnce` volume (SQLite WAL). Readiness and
liveness probes use `/api/health`. After updating a Secret, run
`kubectl rollout restart deployment/sitemind`.

## More documentation

- [MODEL-CHOICE.md](MODEL-CHOICE.md) — Choosing chat and embedding models
- [docs/README.md](docs/README.md) — Export formats, folder upload and upload API
- [docs/JIRA.md](docs/JIRA.md) and [docs/CONFLUENCE.md](docs/CONFLUENCE.md) — Importing from Jira and Confluence
- [docs/MCP.md](docs/MCP.md) — Connecting AI clients via MCP
- [`.env.example`](.env.example) and [`sitemind.config.json`](sitemind.config.json) — Full configuration reference

## License

Copyright (C) 2026 Lucas Calje.

SiteMind is licensed under the [GNU Affero General Public License v3.0](LICENSE)
(`AGPL-3.0-only`). You may use, modify and redistribute it. If you distribute a
modified version, or run one as a network service for others, you must make
the source of your modifications available under the same license.
Contributions back to this project are welcome.
