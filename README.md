# SiteMind

> Give your static site a mind.

You upload your own documents — Jira issues, Confluence pages, a website, notes.
People ask questions in plain language and get an answer with numbered links to
the pages it came from. SiteMind never fetches anything itself: a script pushes
the content in. The AI models run on your own machine or server.

## Quick start with Docker Compose

The fastest way to try it: SiteMind plus a login server (Keycloak) with demo
users and demo content.

```bash
docker compose up --build
```

Port 8080 already in use? Start with `KEYCLOAK_PORT=18080 docker compose up --build`
(the login server's admin console then moves to that port too).

In a second terminal, upload the demo content (Node 24 or newer):

```bash
node scripts/upload.js --url http://localhost:4173 --token demo-upload-token --source handbook deploy/demo/handbook.json
node scripts/upload.js --url http://localhost:4173 --token demo-upload-token --source hr deploy/demo/hr.json
node scripts/upload.js --url http://localhost:4173 --token demo-upload-token --source engineering deploy/demo/engineering.json
```

Open **http://localhost:4173** and log in. Each user sees different content:

| User / password | Sees |
| --- | --- |
| `alice` / `alice` | handbook, HR |
| `bob` / `bob` | handbook, engineering |
| `carol` / `carol` | handbook only |
| `dave` / `dave` | handbook, HR (through his group) |
| not logged in | handbook only |

The login server's admin console is http://localhost:8080 (`admin` / `admin`).

**Answers need a chat model.** The demo uses Ollama on your own machine
(port 11434) with `llama3.1:8b` (`ollama pull llama3.1:8b`). Another server or
model: `CHAT_HOST=http://192.168.1.20:8000 CHAT_MODEL=my-model docker compose up`.
Without one, login and search still work, but the answer says the model server
is offline. See [OLLAMA.md](OLLAMA.md) to install Ollama.

**Smarter search (optional).** By default the demo matches exact words. To also
find passages that say the same thing in other words, add the search model:
`SITEMIND_CONFIG=/app/deploy/sitemind.compose-embed.json docker compose --profile embed up --build`
(the first build downloads about 9 GB).

**Your data is kept.** `docker compose down` keeps uploaded content and users;
`docker compose down -v` wipes everything and starts over from the demo.

All passwords and tokens in `docker-compose.yml` are demo values. Replace them
before running this anywhere but your own machine.

## Run without Docker

You need:

- Node 24 or newer.
- A model server, such as [Ollama](OLLAMA.md), with the two models named in
  `sitemind.config.json`:

  ```bash
  ollama pull bge-m3              # turns text into searchable meaning
  ollama pull mistral-small:24b   # writes the answers
  ```

Then:

```bash
npm ci
cp .env.example .env     # then set SITEMIND_ACCESS_TOKEN in .env
npm start
```

Open http://127.0.0.1:4173.

To build the Docker image on its own: `docker build -t sitemind .`
(details in [docs/OPERATIONS.md](docs/OPERATIONS.md#docker-and-backups)).

## Upload your own content

Add a source to `sitemind.config.json` (see below), restart, and push a folder
of `.json` files to it:

```bash
node scripts/upload.js --source astro-docs ./export
```

The script reads the app's address and token from `.env`
(`SITEMIND_URL`, `SITEMIND_ACCESS_TOKEN`), or from `--url` and `--token`.
Each file holds one item or a list of items:

```json
{
  "id": "plugins",
  "url": "https://example.test/plugins",
  "title": "Configuring plugins",
  "body": "## Configuration\n\nAdd the plugin and restart the application."
}
```

`id` identifies the item within its source; uploading the same `id` again
replaces it. `url` is where a citation links to. Running the same upload twice
is safe: unchanged items are skipped. The full format, with examples for Jira,
Confluence, HTML and plain text, is in [docs/README.md](docs/README.md).

## The settings that matter

All in `sitemind.config.json`. Every setting is in
[docs/CONFIGURATION.md](docs/CONFIGURATION.md).

| Setting | What it is for | Example / default |
| --- | --- | --- |
| `title`, `subtitle` | Name and tagline shown on the site | `"SiteMind"` |
| `sources` | Your document collections. Each has an `id` (used when uploading; never change it, or its content is lost) and a `title` (shown to people) | `[{ "id": "hr", "title": "HR policies" }]` |
| `sources[].roles` | Who may see a source. No `roles` = everyone. Needs a login (`auth`) | `["hr"]` |
| `chat.host`, `chat.model` | The model that writes the answers, and where it runs | `http://127.0.0.1:11434`, `mistral-small:24b` |
| `embed.host`, `embed.model` | The model that turns text into searchable meaning, so a question also finds passages worded differently. `"embed": null` turns it off: search then matches exact words only | `http://127.0.0.1:11434`, `bge-m3` |
| `auth.provider` | Who logs in: `none` (nobody, the default) or `keycloak`. `builtin` is not available yet | `"none"` |
| `auth.keycloak.issuer` | The address of your Keycloak realm (a realm is one set of users, roles and settings in Keycloak) | `https://login.example.com/realms/acme` |
| `auth.keycloak.clientId` | The name SiteMind is registered under in Keycloak | `"sitemind"` |
| `auth.keycloak.publicUrl` | The address people use to open SiteMind | `https://ask.example.com` |
| `auth.keycloak.backchannelUrl` | Only when SiteMind itself reaches Keycloak at a different address than browsers do (e.g. inside Docker) | `http://keycloak:8080/realms/acme` |
| `help` | Built-in help pages about SiteMind, searched with every question. `false` turns them off | `true` |
| `server.port` | The port the site listens on | `4173` |

Setting up the login is explained in [docs/AUTH.md](docs/AUTH.md).

### Environment variables

Secrets and per-machine addresses go in the environment or in `.env`, not in the
config file. All names start with `SITEMIND_` so they cannot clash with other
software sharing the same environment.

| Variable | What it is for |
| --- | --- |
| `SITEMIND_ACCESS_TOKEN` | Password for uploading and deleting content. Not set = uploading is switched off. |
| `SITEMIND_MCP_TOKEN` | Read-only password for AI assistants that query SiteMind ([docs/MCP.md](docs/MCP.md)). Not set = switched off. |
| `SITEMIND_SESSION_SECRET` | With Keycloak only: a random text of at least 32 characters that protects logins. |
| `SITEMIND_KEYCLOAK_CLIENT_SECRET` | With Keycloak only: the password SiteMind uses towards Keycloak. |
| `SITEMIND_KEYCLOAK_ISSUER`, `SITEMIND_KEYCLOAK_BACKCHANNEL_URL`, `SITEMIND_PUBLIC_URL` | Override the three Keycloak addresses above for one machine, without editing the config file. |
| `SITEMIND_DB_PATH` | Where the stored content lives (default `data/index.db`). |
| `SITEMIND_CONFIG` | Which config file to use (default `sitemind.config.json`). |

Make a random value with
`node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"`.
The full list is in [docs/CONFIGURATION.md](docs/CONFIGURATION.md#environment-variables)
and [.env.example](.env.example).

## More

- [docs/CONFIGURATION.md](docs/CONFIGURATION.md) — every setting and environment variable, with defaults.
- [docs/README.md](docs/README.md) — the upload item format, with examples per source system.
- [docs/UPLOADING.md](docs/UPLOADING.md) — large imports, updating and deleting items.
- [docs/AUTH.md](docs/AUTH.md) — login with Keycloak and who sees which source.
- [docs/MCP.md](docs/MCP.md) — letting AI assistants search SiteMind.
- [docs/OPERATIONS.md](docs/OPERATIONS.md) — endpoints, Docker, Kubernetes, backups, measuring quality.
- [OLLAMA.md](OLLAMA.md) — installing Ollama and choosing models.
- [embedding/README.md](embedding/README.md) — running the search model on its own server.
- [help/](help/) — the built-in help pages, also readable inside the app.

## Development

```bash
npm test            # all tests; no model server needed
npm run typecheck   # TypeScript checks
```
