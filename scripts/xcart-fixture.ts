import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

const [cart, base] = process.argv.slice(2);
assert.match(base, /^http:\/\/127\.0\.0\.1:\d+$/);
assert.ok(process.env.XPR_DB_DIR && !process.env.DATABASE_URL);
const { createApp } = await import(join(cart, "apps/server/src/app.ts"));
const { createWorkspaceFixture } = await import(join(cart, "apps/server/src/__tests__/support/scope-harness.ts"));
const { ensureDb, closeDb } = await import(join(cart, "packages/db/src/index.ts"));
const deliveries: number[] = [];
const relay = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  async fetch(req) {
    const res = await fetch(base + "/api/xcart/tasks", {
      method: "POST", body: await req.arrayBuffer(),
      headers: { "X-XCart-Signature-256": req.headers.get("X-XCart-Signature-256")!, "Content-Type": "application/json" },
    });
    deliveries.push(res.status);
    return new Response(await res.text(), { status: res.status });
  },
});
process.env.X_CARTOGRAPHER_TASK_WEBHOOK_URL = relay.url.href;
async function rpc(route: string, input: object, get = false) {
  const json = JSON.stringify(input);
  const res = await fetch(base + "/trpc/" + route + (get ? "?input=" + encodeURIComponent(json) : ""), {
    method: get ? "GET" : "POST", body: get ? undefined : json,
    headers: { Authorization: "Bearer " + process.env.X_TINKER_ADMIN_TOKEN, "Content-Type": "application/json" },
  });
  assert.ok(res.ok, route + " " + res.status);
  return (await res.json()).result.data;
}
try {
  await ensureDb();
  const scope = await createWorkspaceFixture(createApp(), "tinker");
  async function post(path: string, body: object) {
    const res = await scope.request("POST", "/api/" + path, body);
    assert.ok(res.ok, path + " " + res.status);
    return (await res.json()).id;
  }
  async function task(name: string) {
    const productId = await post("products", { name, description: "fixture" });
    const activityId = await post("user-activities", { productId, name, description: "fixture" });
    const storyId = await post("stories", { activityId, title: name, description: "fixture", priority: "high", estimation: 1 });
    const id = await post("dev-tasks", { storyId, title: name, description: "fixture", priority: "P2", estimation: 1, dependencies: [] });
    return { id, productId, path: "dev-tasks/" + id };
  }
  const list = () => rpc("work.list", { source: "xcart_task" }, true);
  const bound = await task("Bound");
  await rpc("projects.create", { id: "fixture", name: "Fixture", xcartProductId: bound.productId,
    repo: { remote: "https://github.com/example/fixture", projectPath: "" } });
  const todo = { status: "todo", reason: "验收" };
  const sender = join(process.env.HOME!, "sender");
  const receiver = join(process.env.HOME!, "receiver/key");
  assert.equal(process.env.X_CARTOGRAPHER_TASK_WEBHOOK_SECRET_FILE, sender);
  async function rotate(file: string, value: string) {
    await writeFile(file + ".new", value, { mode: 0o600, flag: "wx" });
    await rename(file + ".new", file);
  }
  await post((await task("Rejected")).path + "/status", todo);
  assert.deepEqual(deliveries, [401]);
  assert.equal((await list()).length, 0);
  await rotate(sender, await readFile(receiver, "utf8"));
  process.env.X_CARTOGRAPHER_TASK_WEBHOOK_SCOPE = scope.workspaceId + ":" + bound.productId;
  // Run the operator command as a separate process against the deployed endpoint.
  async function check(bindings: string[], expected: string, scopeOverride?: string) {
    const proc = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "check-xcart-webhook.ts"), ...bindings], {
      env: {
        X_CARTOGRAPHER_TASK_WEBHOOK_SECRET_FILE: sender,
        X_CARTOGRAPHER_TASK_WEBHOOK_URL: base + "/api/xcart/tasks",
        X_CARTOGRAPHER_TASK_WEBHOOK_SCOPE: scopeOverride ?? process.env.X_CARTOGRAPHER_TASK_WEBHOOK_SCOPE!,
      }, stdout: "pipe", stderr: "pipe",
    });
    const output = (await new Response(proc.stdout).text()) + (await new Response(proc.stderr).text());
    assert.equal(await proc.exited, expected.startsWith("Verified") ? 0 : 1);
    assert.ok(output.includes(expected), expected);
    assert.ok(!output.includes((await readFile(sender, "utf8")).trim()));
  }
  const pair = scope.workspaceId + ":" + bound.productId;
  await check([pair + "=fixture"], "Verified x-cart bindings 1");
  await check([pair + "=different"], "wrong_project");
  await check([pair + "=fixture"], "scope differs", pair + ",WS-000:PROD-999");
  const excluded = await task("Excluded");
  await post(excluded.path + "/status", todo);
  await post(excluded.path + "/claim", { reason: "out of scope" });
  assert.deepEqual(deliveries, [401]);
  assert.equal((await list()).length, 0);
  await post(bound.path + "/status", todo);
  const [row] = await list();
  assert.equal(row.status, "received");
  assert.equal(row.projectId, "fixture");
  const approved = await rpc("work.approve", { id: row.id, version: row.decisionVersion });
  assert.equal(approved.status, "approved");
  const { sendTaskStatusWebhook } = await import(join(cart, "apps/server/src/lib/task-webhook.ts"));
  const replay = { ...todo, workspaceId: scope.workspaceId, taskId: bound.id, previousStatus: "backlog", title: "Bound" };
  const next = randomBytes(32).toString("hex") + "\n";
  await unlink(receiver);
  await sendTaskStatusWebhook(replay);
  await rotate(receiver, next);
  await sendTaskStatusWebhook(replay);
  assert.deepEqual(deliveries.slice(-2), [503, 401]);
  await check([pair + "=fixture"], "HTTP 401");
  await rotate(sender, next);
  await check([pair + "=fixture"], "Verified x-cart bindings 1");
  await sendTaskStatusWebhook(replay);
  assert.equal((await list())[0].decisionVersion, approved.decisionVersion);
  await sendTaskStatusWebhook({ ...replay, title: "Revised" });
  const [changed] = await list();
  assert.equal(changed.status, "received");
  assert.equal(changed.title, "Revised");
  assert.notEqual(changed.decisionVersion, approved.decisionVersion);
  await post(bound.path + "/claim", { reason: "详细认领说明".repeat(300) });
  assert.equal((await list())[0].status, "superseded");
  const unbound = await task("Unbound");
  process.env.X_CARTOGRAPHER_TASK_WEBHOOK_SCOPE += "," + scope.workspaceId + ":" + unbound.productId;
  const second = scope.workspaceId + ":" + unbound.productId + "=second";
  await check([second, pair + "=fixture"], "unbound");
  await post(unbound.path + "/status", todo);
  assert.deepEqual(deliveries, [401, 200, 503, 401, 200, 200, 200, 202]);
  const rows = await list();
  assert.equal(rows.length, 2);
  assert.ok(rows.some((r: {projectId:string;status:string}) => r.projectId === "" && r.status === "received"));
  for (const id of ["second", "third"]) {
    await rpc("projects.create", { id, name: id, xcartProductId: unbound.productId, repo: { remote: "", projectPath: "" } });
    await check([second, pair + "=fixture"], id === "second" ? "Verified x-cart bindings 2" : "ambiguous");
  }
  assert.deepEqual(await list(), rows);
  const pending = rows.find((r: { projectId: string }) => !r.projectId);
  await sendTaskStatusWebhook({ ...replay, taskId: unbound.id, title: "Edited before binding" });
  const bind = (version: string) => Bun.spawnSync([
    process.execPath, "--no-env-file", join(import.meta.dir, "../packages/cli/src/index.ts"),
    "work", "bind", pending.id, "--project", "second", "--if-version", version,
  ], { env: { X_TINKER_URL: base, X_TINKER_ADMIN_TOKEN: process.env.X_TINKER_ADMIN_TOKEN! } });
  const stale = bind(pending.decisionVersion);
  assert.equal(stale.exitCode, 1);
  assert.match(stale.stderr.toString(), /CONFLICT/);
  const latest = await rpc("work.get", { id: pending.id }, true);
  assert.equal(latest.projectId, "");
  assert.equal(latest.title, "Edited before binding");
  await sendTaskStatusWebhook({ ...replay, taskId: unbound.id, title: pending.title });
  const restored = await rpc("work.get", { id: pending.id }, true);
  assert.equal(restored.title, pending.title);
  assert.notEqual(restored.decisionVersion, pending.decisionVersion);
  assert.match(bind(pending.decisionVersion).stderr.toString(), /CONFLICT/);
  const fresh = bind(restored.decisionVersion);
  assert.equal(fresh.exitCode, 0);
  assert.equal(JSON.parse(fresh.stdout.toString()).projectId, "second");
  const manual = await rpc("work.get", { id: pending.id }, true);
  await sendTaskStatusWebhook({ ...replay, taskId: unbound.id, title: manual.title });
  assert.deepEqual(await rpc("work.get", { id: pending.id }, true), manual);
  const denied = await rpc("work.reject", { id: pending.id, version: manual.decisionVersion });
  await sendTaskStatusWebhook({ ...replay, taskId: unbound.id, title: manual.title });
  assert.deepEqual(await rpc("work.get", { id: pending.id }, true), denied);
  await post(unbound.path + "/claim", { reason: "close rejected cycle" });
  assert.equal((await rpc("work.get", { id: pending.id }, true)).status, "superseded");
  await post(unbound.path + "/status", todo);
  const reopened = await rpc("work.get", { id: pending.id }, true);
  assert.equal(reopened.status, "received");
  assert.equal(reopened.projectId, "");
  assert.equal(reopened.dispatchRunId, null);
  console.log("PASS rejection survives replay and expires after claim and return to todo");
  await sendTaskStatusWebhook(replay);
  await rpc("work.approve", { id: row.id });
  await rpc("projects.update", { id: "fixture", xcartProductId: null });
  await sendTaskStatusWebhook(replay);
  assert.equal(deliveries.at(-1), 202);
  const detached = await rpc("work.get", { id: row.id }, true);
  assert.equal(detached.projectId, "");
  assert.equal(detached.status, "received");
  console.log("PASS x-cart replay preserves manual binding and removes stale automatic approval");
  console.log("PASS x-cart CLI rejects stale project binding and accepts reviewed version");
  console.log("PASS x-cart preflight, file rotation, scoped exclusion, stable replay + approval reset, signed status + long claim reason, received → superseded, invalid signature 401, unbound 202");
} finally {
  relay.stop(true);
  await closeDb();
}
