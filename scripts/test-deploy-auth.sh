#!/usr/bin/env bash
# Exercise workflow guards offline. A second image enables an isolated Compose upgrade.
set -euo pipefail
cd "$(dirname "$0")/.."
image=$(docker image inspect --format '{{.Id}}' "${1:?pass a local x-tinker candidate image}")
tmp=$(mktemp -d)
cid=
export IMAGE_REPOSITORY="local/xt-deploy-$(openssl rand -hex 8)" IMAGE_TAG=alpha
export IMAGE_DIGEST="$image"
export CONTAINER="${IMAGE_REPOSITORY#local/}"
export COMPOSE_PROJECT_NAME="$CONTAINER"
cleanup() {
  if [[ -n "$cid" ]]; then docker rm -fv "$cid" >/dev/null; fi
  if [[ -f "$tmp/upgrade" ]]; then
    docker-compose -f "$tmp/compose.yml" down -v >/dev/null 2>&1 || true
    docker image rm "$IMAGE_REPOSITORY:alpha" "$IMAGE_REPOSITORY:previous" "$IMAGE_REPOSITORY:rollback-${old#sha256:}" >/dev/null 2>&1 || true
  fi
  rm -rf "$tmp"
}
trap cleanup EXIT
umask 077
export DEPLOY_DIR="$tmp"
bun -e '
  const yaml = Bun.YAML.parse(await Bun.file(".github/workflows/ci.yml").text());
  const cmd = yaml.jobs.deploy.steps.at(-1).run;
  const end = cmd.indexOf("echo \"Pulling");
  const start = cmd.indexOf("docker exec \"$CONTAINER\" bun", cmd.indexOf("# Read the token"));
  const finish = cmd.indexOf("echo \"✓");
  if (end < 0 || start < end || finish < start) throw Error("Deployment checks missing");
  if (!cmd.includes(`docker pull "$candidate"`) || cmd.includes("prune")) throw Error("Unexpected deployment steps");
  const local = cmd.replace(`docker pull "$candidate"`, "true");
  await Bun.write(process.env.DEPLOY_DIR + "/local", local);
  await Bun.write(process.env.DEPLOY_DIR + "/check", cmd.slice(0, end));
  await Bun.write(process.env.DEPLOY_DIR + "/compare", cmd.slice(cmd.indexOf("actual=$("), cmd.indexOf("echo \"Waiting")));
  await Bun.write(process.env.DEPLOY_DIR + "/probe", cmd.slice(start, finish));
'
cd "$tmp"
unset COMPOSE_FILE X_TINKER_ADMIN_TOKEN
bash -n local
mkdir keys
cat >compose.yml <<EOF
services:
  $CONTAINER:
    image: $IMAGE_REPOSITORY:\${IMAGE_TAG}
    container_name: $CONTAINER
    network_mode: none
    env_file: admin.env
    environment:
      DB_DIR: /data
      CONFIG_ROOT: /config
    volumes:
      - ./keys:/run/xt-keys:ro
      - migrated:/data
      - config:/config
volumes:
  migrated: {}
  legacy: {}
  config: {}
EOF
if bash check >output 2>&1; then exit 1; fi
printf 'X_TINKER_ADMIN_TOKEN=\n' >admin.env
if bash check >output 2>&1; then exit 1; fi
grep -q 'Set X_TINKER_ADMIN_TOKEN' output
token=$(openssl rand -hex 32)
printf 'X_TINKER_ADMIN_TOKEN=%s\n' "$token" >admin.env
bash check >output 2>&1
[[ $(<output) != *"$token"* ]]
key=$(openssl rand -hex 32)
cp admin.env admin-only.env
for invalid in "X_TINKER_XCART_WEBHOOK_SECRET_FILE=relative/key" 'X_TINKER_XCART_WEBHOOK_SECRET="   "' \
  "X_TINKER_XCART_WEBHOOK_SECRET=$key"$'\n''X_TINKER_XCART_WEBHOOK_SECRET_FILE=/run/key'; do
  cp admin-only.env admin.env
  printf '%s\n' "$invalid" >>admin.env
  if bash check >output 2>&1; then exit 1; fi
  grep -q 'Invalid x-cart receiver configuration' output
  [[ $(<output) != *"$token"* && $(<output) != *"$key"* ]]
done
cp admin-only.env admin.env
printf 'X_TINKER_XCART_WEBHOOK_SECRET=%s\n' "$key" >>admin.env
bash check >output 2>&1
for invalid in '' invalid; do
  if IMAGE_DIGEST="$invalid" bash check >output 2>&1; then exit 1; fi
  grep -q 'invalid build digest' output
done
if IMAGE_REPOSITORY=local/wrong bash check >output 2>&1; then exit 1; fi
grep -q 'Compose image differs' output
[[ $(<output) != *"$token"* ]]

if [[ -n "${2:-}" ]]; then
  old=$(docker image inspect --format '{{.Id}}' "$2")
  [[ "$image" != "$old" ]]
  for ref in "$old" "$image"; do
    [[ $(docker image inspect --format '{{len .RepoTags}}' "$ref") -gt 0 ]] || { echo "Use tagged local images"; exit 1; }
  done
  touch upgrade
  docker image tag "$image" "$IMAGE_REPOSITORY:alpha"
  docker image tag "$old" "$IMAGE_REPOSITORY:previous"
  digest=$(docker image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$IMAGE_REPOSITORY:alpha" | awk -F@ -v repo="$IMAGE_REPOSITORY" '$1 == repo {print $2; exit}')
  export IMAGE_DIGEST="${digest:-$image}"
  IMAGE_TAG=previous docker-compose up -d --no-build --pull never
  if expected="$image" bash compare >output 2>&1; then exit 1; fi
  grep -q 'Running image differs' output
  previous_id=$(docker container inspect --format '{{.Id}}' "$CONTAINER")
  cp compose.yml original.yml
  for change in 's|migrated:/data|legacy:/data|' 's|config:/config|legacy:/config|' 's|config:/config|config:/config:ro|' 's|DB_DIR: /data|DB_DIR: /tmp|' '/migrated:\/data/d'; do
    sed "$change" original.yml >compose.yml
    if bash local >output 2>&1; then exit 1; fi
    grep -Eq 'Storage mismatch|Require writable persistent storage' output
    [[ $(docker container inspect --format '{{.Id}} {{.State.Running}}' "$CONTAINER") == "$previous_id true" ]]
  done
  mv original.yml compose.yml
  echo "PASS wrong, missing, read-only or redirected storage preserves the existing instance"
  cp admin.env direct.env
  cp admin-only.env admin.env
  printf 'X_TINKER_XCART_WEBHOOK_SECRET_FILE=/run/xt-keys/webhook.key\n' >>admin.env
  for state in absent multiline; do
    if [[ "$state" == multiline ]]; then printf '%s\ninvalid\n' "$key" >keys/webhook.key; fi
    if bash local >output 2>&1; then exit 1; fi
    grep -q 'Cannot validate x-cart receiver key' output
    [[ $(<output) != *"$token"* && $(<output) != *"$key"* ]]
    [[ $(docker container inspect --format '{{.Id}} {{.State.Running}}' "$CONTAINER") == "$previous_id true" ]]
  done
  echo "PASS missing and malformed receiver files leave the original container running"
  printf '%s\n' "$key" >keys/webhook.key
  bash local >output 2>&1
  [[ $(<output) != *"$token"* && $(<output) != *"$key"* ]]
  [[ $(docker container inspect --format '{{.Image}}' "$CONTAINER") == "$image" ]]
  [[ $(docker image inspect --format '{{.Id}}' "$IMAGE_REPOSITORY:rollback-${old#sha256:}") == "$old" ]]
  cp direct.env admin.env
  IMAGE_TAG="rollback-${old#sha256:}" docker-compose up -d --no-build --pull never
  [[ $(docker container inspect --format '{{.Image}}' "$CONTAINER") == "$old" ]]
  echo "PASS isolated upgrade, running image check and rollback"
fi

printf '%s\n' "$key" >webhook.key
for state in missing disabled configured file missing-file; do
  flags=()
  case "$state" in
    disabled) flags+=(--env-file admin-only.env) ;;
    configured) flags+=(--env-file admin.env) ;;
    file|missing-file)
      flags+=(--env-file admin-only.env -e X_TINKER_XCART_WEBHOOK_SECRET_FILE=/run/webhook.key)
      if [[ "$state" == file ]]; then flags+=(-v "$tmp/webhook.key:/run/webhook.key:ro"); fi ;;
  esac
  cid=$(docker run --pull never --network none -d "${flags[@]}" "$image")
  export CONTAINER="$cid"
  for _ in {1..30}; do
    if docker exec "$cid" bun -e 'process.exit((await fetch("http://127.0.0.1:3200/health")).ok ? 0 : 1)' 2>/dev/null; then break; fi
    sleep 1
  done
  docker exec "$cid" bun -e 'process.exit((await fetch("http://127.0.0.1:3200/health")).ok ? 0 : 1)'
  if bash probe >output 2>&1; then
    [[ "$state" == configured || "$state" == disabled || "$state" == file ]]
  elif [[ "$state" == missing-file ]]; then
    grep -q 'Configured x-cart receiver check failed' output
  else
    [[ "$state" == missing ]]
    grep -q 'Management authentication check failed' output
  fi
  [[ $(<output) != *"$token"* && $(<output) != *"$key"* ]]
  docker rm -fv "$cid" >/dev/null
  cid=
done
echo "PASS deploy guard, management authentication and optional x-cart receiver"
