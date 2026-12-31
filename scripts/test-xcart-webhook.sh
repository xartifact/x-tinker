#!/usr/bin/env bash
# Run the real x-cartographer gateway against a disposable x-tinker deployment.
set -euo pipefail
cd "$(dirname "$0")/.."
cart=$(realpath "${1:?Pass the x-cartographer checkout with dependencies installed}")
test -f "$cart/apps/server/src/lib/task-webhook.ts"
tmp=$(mktemp -d)
export X_TINKER_CONTAINER_NAME="xtcart-$(openssl rand -hex 6)" PORT=127.0.0.1:0
X_TINKER_ADMIN_TOKEN=$(openssl rand -hex 32)
umask 077
mkdir "$tmp/receiver"
openssl rand -hex 32 >"$tmp/receiver/key"
openssl rand -hex 32 >"$tmp/sender"
printf 'services:\n  tinker:\n    image: %s:test\n    volumes:\n      - "%s/receiver:/run/xcart:ro"\n    healthcheck:\n      interval: 2s\n' "$X_TINKER_CONTAINER_NAME" "$tmp" > "$tmp/override.yml"
compose() {
  env -i PATH="$PATH" HOME="$HOME" X_TINKER_CONTAINER_NAME="$X_TINKER_CONTAINER_NAME" PORT="$PORT" \
    X_TINKER_ADMIN_TOKEN="$X_TINKER_ADMIN_TOKEN" X_TINKER_XCART_WEBHOOK_SECRET_FILE=/run/xcart/key \
    docker compose -p "$X_TINKER_CONTAINER_NAME" --env-file /dev/null -f docker-compose.yml -f "$tmp/override.yml" "$@"
}
cleanup() {
  compose down --volumes --rmi all
  rm -rf "$tmp"
}
trap cleanup EXIT
compose up --build -d --wait --wait-timeout 100
addr=$(compose port tinker 3200)
[[ "$addr" == 127.0.0.1:* ]]
env -i PATH="$PATH" HOME="$tmp" XPR_DB_DIR="$tmp/cart" DATABASE_URL="" \
 X_TINKER_ADMIN_TOKEN="$X_TINKER_ADMIN_TOKEN" X_CARTOGRAPHER_TASK_WEBHOOK_SECRET_FILE="$tmp/sender" \
 bun --no-env-file scripts/xcart-fixture.ts "$cart" "http://$addr"
