# syntax=docker/dockerfile:1
#
# The embedding endpoint, as a self-contained image.
#
# SiteMind needs two model endpoints: one that writes answers (chat) and one
# that turns text into vectors (embedding). This image is the second one. It is
# Ollama with the model already inside, so the container starts ready — no
# download on first request, no surprise when the network is unavailable.
#
#   docker build -t sitemind-embed .
#   docker run -d -p 11435:11434 --name sitemind-embed sitemind-embed
#
# Then point the app at it:
#
#   SITEMIND_EMBED_HOST=http://localhost:11435
#
# Build a different model in without editing this file:
#
#   docker build --build-arg MODEL=nomic-embed-text -t sitemind-embed .
#
# Switching models later is not free — every vector in the index was made by one
# model and is meaningless to another. See README.md.

FROM ollama/ollama:latest

ARG MODEL=bge-m3
ENV SITEMIND_EMBED_MODEL=${MODEL}

# The model has to be pulled while a server is running, so both happen in one
# layer: start Ollama in the background, wait for it to answer, pull, stop.
# Without the wait the pull races the server and fails on a closed port.
RUN set -eux; \
    ollama serve & \
    for i in $(seq 1 60); do \
      if ollama list >/dev/null 2>&1; then break; fi; \
      sleep 1; \
    done; \
    ollama pull "${MODEL}"; \
    pkill ollama; \
    sleep 2

# Listen on every interface: 127.0.0.1 inside a container is reachable only by
# the container itself, which reads from outside as "the service is down".
ENV OLLAMA_HOST=0.0.0.0:11434

# Embedding is a short, stateless request. Keeping the model resident avoids
# paying the load time again on every batch; -1 means never unload.
ENV OLLAMA_KEEP_ALIVE=-1

EXPOSE 11434

# Checks that the server answers, not that a model is loaded — a model that has
# been unloaded is normal and must not restart the container.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD ollama list >/dev/null 2>&1 || exit 1

ENTRYPOINT ["ollama"]
CMD ["serve"]
