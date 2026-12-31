// Started by test-ecosystem.sh with an isolated loopback certificate.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, writeFile, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { spawn } from "node:child_process";

const root = await mkdtemp(join(tmpdir(), "xt-cart-"));
const cart = resolve("../x-cartographer/apps/server/src");
let provider: ReturnType<typeof Bun.serve> | undefined;
let closeCart: (() => Promise<void>) | undefined;
let db: { $client: { close(): Promise<void> } } | undefined;
const apiKey = randomUUID(),
  admin = randomUUID();
const file = join(root, "grant.json");
assert.equal(
  await readFile("apps/server/src/vendor/x-connect-read-only.ts", "utf8"),
  await readFile("../x-connect/src/read-only.ts", "utf8"),
  "Refresh x-connect SDK snapshot",
);
Object.assign(process.env, {
  DATABASE_URL: "",
  XPR_DB_DIR: join(root, "cart"),
  CONFIG_ROOT: root,
  DB_DIR: join(root, "tinker"),
  X_CARTOGRAPHER_TASK_WEBHOOK_URL: "",
  XCART_CONNECT_FILE: file,
  X_TINKER_CART_CONNECT_TOKEN: apiKey,
  X_TINKER_CART_CONNECT_TOKEN_FILE: "",
});
try {
  const { app } = await import(cart + "/app.ts");
  closeCart = (await import(cart + "/../../../packages/db/src/index.ts"))
    .closeDb;
  provider = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: app.fetch,
    tls: {
      cert: Bun.file(process.env.NODE_EXTRA_CA_CERTS!),
      key: Bun.file(process.env.TEST_TLS_KEY!),
    },
  });
  const origin = provider.url.origin;
  const { createWorkspaceFixture } = await import(
    cart + "/__tests__/support/scope-harness.ts"
  );
  const scope = await createWorkspaceFixture(app, randomUUID());
  async function create(path: string, data: object) {
    const res = await scope.request("POST", "/api/" + path, {
      description: "local",
      ...data,
    });
    assert.equal(res.status, 201);
    return (await res.json()).id;
  }
  const productId = await create("products", { name: "demo" });
  const taskId = await create("dev-tasks", {
    productId,
    moduleId: "api-routes",
    title: "Test task",
    priority: "P2",
    estimation: 2,
  });
  const connection = "tinker",
    instance = "cart";
  const pin = { projectId: "demo", namespaceId: "default", productId };
  const grant = {
    id: connection,
    workspaceId: scope.workspaceId,
    products: [productId],
    tokenSha256: createHash("sha256").update(apiKey).digest("hex"),
  };
  const configure = (allow: boolean) =>
    writeFile(
      file,
      JSON.stringify({ origin, instance, connections: allow ? [grant] : [] }),
    );
  await configure(true);
  process.env.X_TINKER_CART_CONNECT = JSON.stringify({
    origin,
    instance,
    connection,
    projects: [pin],
  });
  const { createDb } = await import("../packages/db/src/index");
  const { saveConfig } = await import("../packages/shared/src/config-store");
  db = await createDb(process.env.DB_DIR);
  await saveConfig(root, {
    server: { port: 3200 },
    projects: [
      {
        id: "demo",
        name: "Demo",
        repo: { remote: "", projectPath: "", branchPrefix: "fix" },
        xcartProductId: productId,
      },
    ],
  });
  const { importCartTask } =
    await import("../apps/server/src/work-items/cart-connect");
  const input = { ...pin, taskId };
  const pull = () => importCartTask(root, input);
  await assert.rejects(pull(), { code: "BAD_REQUEST" });
  assert.equal(
    (
      await scope.request("POST", "/api/dev-tasks/" + taskId + "/status", {
        status: "todo",
        reason: "ready",
      })
    ).status,
    200,
  );
  await configure(false);
  await assert.rejects(pull(), { code: "BAD_GATEWAY" });
  await configure(true);
  await assert.rejects(
    importCartTask(root, { ...input, namespaceId: "other" }),
    { code: "NOT_FOUND" },
  );
  console.log("PASS real x-cart backlog, revocation, namespace isolation");
  if (process.env.CHROMIUM) {
    const { createTrpcRouter } = await import("../apps/server/src/routes/trpc");
    const { Hono } =
      await import("../apps/server/node_modules/hono/dist/index.js");
    const ui = new Hono().route("/trpc", createTrpcRouter(admin));
    ui.get("*", (c) => {
      const path = c.req.path;
      return new Response(
        Bun.file(
          "apps/ui/dist" +
            (/^\/assets\/[a-zA-Z0-9_.-]+$/.test(path) ? path : "/index.html"),
        ),
      );
    });
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: ui.fetch,
    });
    try {
      const proc = spawn("node", ["scripts/test-connect-cart.cjs"], {
        stdio: "inherit",
        env: {
          ...process.env,
          TEST_ORIGIN: server.url.origin,
          TEST_ADMIN: admin,
          TEST_TASK: taskId,
        },
      });
      assert.equal(
        await new Promise((resolve) => proc.once("exit", resolve)),
        0,
      );
    } finally {
      server.stop(true);
    }
  }
  const result = await pull();
  const again = await pull();
  assert.equal(again.id, result.id);
  assert.equal(again.created, false);
  const { getWorkItem, decideWorkItem, applyXCartStatus } =
    await import("../apps/server/src/work-items/store");
  assert.equal((await getWorkItem(result.id))?.status, "received");
  await decideWorkItem(result.id, "rejected");
  assert.deepEqual(await pull(), { id: result.id, created: false });
  assert.equal((await getWorkItem(result.id))?.status, "rejected");
  await applyXCartStatus({
    projectId: pin.projectId,
    taskId,
    productId,
    title: "Test task",
    url: "",
    status: "done",
  });
  assert.equal((await getWorkItem(result.id))?.status, "superseded");
  // A read started before the closing webhook must not reopen the item.
  assert.equal((await pull()).created, false);
  assert.equal((await getWorkItem(result.id))?.status, "superseded");
  console.log(
    "PASS real task.read import, deduplication, manual decision and webhook precedence",
  );
} finally {
  provider?.stop(true);
  await db?.$client.close();
  await closeCart?.();
  await rm(root, { recursive: true, force: true });
}
