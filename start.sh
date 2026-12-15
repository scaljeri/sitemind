#!/usr/bin/env bash
# Usage: ./start.sh [--build]
#   --build  rebuild the images first, so code changes end up in the containers.
#
# The build uses native Podman rather than `compose up --build`: Podman's
# Compose provider does not pass build secrets, so behind a network with its
# own HTTPS CA `npm ci` fails. A `ca-bundle.pem` in the repository root is
# handed to the build as the `npm_ca` secret (see README.md).
set -euo pipefail
cd "$(dirname "$0")"

build=false
case "${1:-}" in
  --build) build=true ;;
  "") ;;
  *) echo "Usage: $0 [--build]" >&2; exit 2 ;;
esac

if $build; then
  secret=()
  [ -f ca-bundle.pem ] && secret=(--secret id=npm_ca,src=ca-bundle.pem)
  # bash 3.2 (macOS) treats an empty array as unbound under set -u.
  podman build ${secret[@]+"${secret[@]}"} -t localhost/sitemind:local .
  podman build -t localhost/sitemind-keycloak:local ./keycloak
fi

env -u DOCKER_HOST podman compose \
  -f compose.yaml -f compose.keycloak.yaml down

env -u DOCKER_HOST podman compose \
  -f compose.yaml -f compose.keycloak.yaml up --no-build
