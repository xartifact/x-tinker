#!/usr/bin/env bash
# Exercise actual receiver storage code from two local images on a disposable volume.
set -euo pipefail
new=$(docker image inspect --format '{{.Id}}' "${1:?candidate receiver image}")
old=$(docker image inspect --format '{{.Id}}' "${2:?pre-suspension receiver image}")
[[ $new != "$old" ]]
volume=$(docker volume create)
trap 'docker volume rm "$volume" >/dev/null' EXIT

run_receiver() {
  docker run --pull never --rm -i --network none --read-only --tmpfs /tmp \
    --mount "type=volume,src=$volume,dst=/config,volume-nocopy" -e CONFIG_ROOT=/config \
    --entrypoint bun "$1" --no-env-file -
}

id=$(run_receiver "$new" <<'JS'
import {save, suspendRestoredCredentials} from "./src/credentials/index.ts";
const {id} = await save({name:"paused",host:"github.com",projects:[],source:{kind:"gh"},expiresAt:null});
await suspendRestoredCredentials();
console.log(id);
JS
)
[[ $id =~ ^[0-9a-f-]{36}$ ]]
run_receiver "$old" <<JS
import assert from "node:assert/strict";
import {inventory, check, save} from "./src/credentials/index.ts";
assert.deepEqual((await inventory()).entries, []);
await assert.rejects(check({id:"$id"}));
await save({name:"active",host:"github.com",projects:[],source:{kind:"gh"},expiresAt:null});
assert.deepEqual((await inventory()).entries.map(e=>e.name), ["active"]);
JS
run_receiver "$new" <<JS
import assert from "node:assert/strict";
import {inventory, check} from "./src/credentials/index.ts";
const {entries} = await inventory();
assert.equal(entries.length, 2);
assert.ok(entries.find(e=>e.id==="$id").restoreId);
assert.equal((await check({id:"$id"})).status, "restore_pending");
JS
echo "PASS rollback excluded suspended credentials and preserved them across a legacy write"
