#!/usr/bin/env bash
# Run from x-tinker with sibling checkouts and their dependencies installed.
set -euo pipefail
cd "$(dirname "$0")/.."
umask 077
tls=$(mktemp -d)
trap 'unlink "$tls/key.pem" 2>/dev/null || true; unlink "$tls/ca.pem" 2>/dev/null || true; rmdir "$tls"' EXIT
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=127.0.0.1 \
  -addext subjectAltName=IP:127.0.0.1 -keyout "$tls/key.pem" -out "$tls/ca.pem" -quiet
if [[ -n ${CHROMIUM:-} ]]; then pnpm build:ui; fi
NODE_EXTRA_CA_CERTS="$tls/ca.pem" TEST_TLS_KEY="$tls/key.pem" bun --no-env-file scripts/test-connect-cart.ts
bun --no-env-file scripts/test-connect-herald.ts
bash scripts/test-app-connect.sh ../x-arbiter ../x-connect
