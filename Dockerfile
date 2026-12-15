# syntax=docker/dockerfile:1
#
# SiteMind receives content, it does not fetch it.
#
# The app fetches no content itself. What is in it arrives through
# `POST /api/upload/<source>`, from a script on your laptop or from a cron job:
#
#   docker build -t sitemind .
#   docker run -p 4173:4173 \
#     -v sitemind-data:/data \
#     -e SITEMIND_CHAT_HOST=http://vllm:8000 \
#     -e SITEMIND_EMBED_HOST=http://ollama:11434 \
#     -e SITEMIND_ACCESS_TOKEN=… \
#     sitemind
#
# If you want the MCP side as well (the index as a tool for an AI client), add
# `-e SITEMIND_MCP_TOKEN=…`; with `-e SITEMIND_MCP_PORT=8000 -p 8000:8000`,
# `/mcp` and `/api/upload/*` both move to that second port, so you can shield
# them separately. See docs/MCP.md.
#
# Three things you need to know before you run this.
#
# 1. `/data` MUST be a volume. No index is baked into the image any more — and it
#    could not be, because the app cannot fetch anything itself. Without a volume
#    every restart throws your index away and everything has to be pushed again.
#    It is three files: index.db, index.db-wal and index.db-shm. The path sits
#    deliberately outside /app and arrives through `SITEMIND_DB_PATH`, not
#    through the config: in Kubernetes that is one volumeMount on /data in the
#    deployment, without having to get a config file of your own into the
#    container.
#
# 2. Without `SITEMIND_ACCESS_TOKEN` the upload routes do not exist. That is
#    deliberate: this is the only write path, and it writes into the index that
#    every visitor reads. So there is no empty default value here — that would
#    make "forgot to set it" indistinguishable from "deliberately off".
#
# 3. Even with a populated index, *the question itself* has to be embedded before
#    anything can be searched; after all it has to land in the same vector space
#    as the chunks. So point `SITEMIND_EMBED_HOST` at an embedding endpoint. If
#    you do not, it still works ("embed": null in the config), but then searching
#    falls back to keywords only and you lose exactly the ability to find a page
#    whose words are not in the question. The app says so out loud at startup.
#
# In Kubernetes: one replica on a ReadWriteOnce PVC (SQLite with WAL tolerates
# exactly one writer; two pods on one volume is not scaling up but corruption),
# and `fsGroup: 10001` so the sitemind user may write in the volume.

# ---- 1. dependencies ----
# Including devDependencies: `tsx` is needed to run, not only to build. The code
# uses TypeScript parameter properties, and Node's own type stripping does not
# support those.
FROM node:26-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN --mount=type=secret,id=npm_ca \
    if [ -f /run/secrets/npm_ca ]; then \
      NODE_EXTRA_CA_CERTS=/run/secrets/npm_ca npm ci; \
    else \
      npm ci; \
    fi
# pdfjs-dist and mammoth only serve scripts/upload-folder.js, which reads local
# files on your own machine and has no use inside a container. Together with
# their native canvas binding they were ~70 MB of the image. `--no-save` leaves
# package.json and the lock as they are; `--offline` because nothing is added.
# Not `--omit=optional`: esbuild (under tsx) ships its binary as an optional
# dependency, and without it the app does not start.
RUN npm uninstall --no-save --offline --ignore-scripts --no-audit --no-fund pdfjs-dist mammoth

# ---- 2. the runtime image ----
FROM node:26-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app

# Do not run as root: the image contains a complete Node toolchain, and the app
# feeds model output to a browser.
RUN useradd --system --create-home --uid 10001 sitemind

COPY --from=deps /app/node_modules ./node_modules
COPY package.json tsconfig.json ./
COPY src ./src
# In the image as well: a cron job in Kubernetes can upload with this without a
# second image.
COPY scripts ./scripts
COPY public ./public
COPY help ./help
COPY sitemind.config.json ./

# Empty, and owned by the sitemind user. Mount your volume over it; without a
# volume the index lives only as long as the container.
RUN mkdir -p /data && chown -R sitemind:sitemind /app /data
VOLUME /data
ENV SITEMIND_DB_PATH=/data/index.db
USER sitemind

# Listen outward by default; 127.0.0.1 inside a container would be reachable only
# by the container itself, and that reads as "the app does not start".
ENV SITEMIND_HOST=0.0.0.0
EXPOSE 4173
# Only in use if you set SITEMIND_MCP_PORT to 8000; without that variable nothing
# listens here and the machine side shares the port above.
EXPOSE 8000

# Checks whether the HTTP server answers, and deliberately not whether the model
# server is up: `/api/health` ignores the model connection — a vLLM that is
# briefly away must not cause a restart loop. It is 503 only once the search
# worker or the store writer has stopped for good, which needs a new process.
# The port comes from the environment, not hardcoded: with `-e SITEMIND_PORT=8080`
# the app ran fine while the container stayed permanently "unhealthy", and a
# compose service with `depends_on: service_healthy` then never started.
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s \
  CMD node -e "const p=process.env.SITEMIND_PORT||4173;fetch('http://127.0.0.1:'+p+'/api/health').then(r=>r.ok?process.exit(0):process.exit(1)).catch(()=>process.exit(1))"

# `docker stop` waits 10 s before its SIGKILL; a shutdown with an upload in
# flight may take up to 40 s (`CLOSE_BUDGET_MS` in src/shutdown.ts). Give it
# `docker stop -t 45`, or `stop_grace_period: 45s` in compose.
# NOT `npm start`. Measured with `docker stop`: npm exits on SIGTERM before the
# child process has finished shutting down, after which the container kills the
# rest — the WAL stayed behind (index.db 4 KB, index.db-wal 119 KB, exit 1), and
# `--init` changes nothing about that (exit 143, same WAL).
# And not the `tsx` binary either: that is a launcher process that relays the
# signal to a second node process, and SIGKILLs it when it does not acknowledge
# within about 60 ms. With an upload in flight the app's event loop is busy for
# longer than that; measured on 2026-09-29 with SIGTERM/SIGINT to the launcher
# only, the WAL stayed behind. `node --import tsx` is one process: the signal
# reaches the handler in server.ts directly.
CMD ["node", "--import", "tsx", "src/server.ts"]
