// Opt-in integration test. Codex uses a real account. Git and draft publication stay local.
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { homedir, tmpdir } from "node:os";
import { createDb } from "../packages/db/src/index.ts";
import { appRouter } from "../apps/server/src/trpc/router.ts";
import { createDispatchRouter } from "../apps/server/src/routes/dispatch.ts";
import { createWebhookRouter } from "../apps/server/src/routes/webhooks.ts";
import { loadWebhookConnections } from "../apps/server/src/repository-events/connections.ts";

if (process.argv[2] !== "--codex")
  throw Error("Pass --codex to use your logged-in Codex account");
const src = resolve(
  process.argv[3] ?? join(import.meta.dir, "../../x-arbiter"),
  "packages/arbiterd/src",
);
const { Gateway } = await import(src + "/gateway.ts");
const { EventStore } = await import(src + "/store.ts");
const { DispatchService } = await import(src + "/dispatch.ts");
const { createCodexAdapter } = await import(src + "/harness/codex.ts");
const codex = realpathSync(
  process.env.CODEX_BIN ||
    join(homedir(), ".codex/packages/standalone/current/bin/codex"),
);
const auth = realpathSync(
  join(process.env.CODEX_HOME || join(homedir(), ".codex"), "auth.json"),
);
assert(Bun.which("bwrap") && existsSync(auth));
const dir = mkdtempSync(join(tmpdir(), "tinker-arbiter-"));
const runs = join(dir, "runs");
const token = randomUUID(),
  signing = randomUUID();
const projectId = "pilot",
  fullName = "example/pilot",
  repoId = "101";
const remote = "https://github.com/" + fullName;
const bare = join(dir, "origin.git");
const git = (...args) =>
  execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
const write = (name, body) =>
  writeFileSync(join(dir, name), body, { mode: 0o700 });
let gateway, dispatch, store, server, db;
try {
  mkdirSync(runs);
  for (const name of Object.keys(process.env)) {
    if (name.startsWith("X_TINKER_") || name === "PILOT_KEY_FILE")
      delete process.env[name];
  }
  Object.assign(process.env, {
    CONFIG_ROOT: dir,
    X_TINKER_ARBITER_TOKEN: token,
    X_TINKER_DISPATCH_SECRET: randomUUID(),
    X_TINKER_WEBHOOK_CONNECTIONS: JSON.stringify([
      {
        provider: "github",
        id: "pilot",
        secretEnv: "PILOT_KEY",
        repositories: [{ projectId, repositoryId: repoId }],
      },
    ]),
    PILOT_KEY: signing,
    PATH: dir + ":" + process.env.PATH,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "url." + bare + ".insteadOf",
    GIT_CONFIG_VALUE_0: remote,
    GIT_ALLOW_PROTOCOL: "file",
    PILOT_BIN: codex,
    PILOT_TOOLS: resolve(codex, ".."),
    PILOT_AUTH: auth,
  });
  git("init", "-q", "--bare", "-b", "main", bare);
  git("clone", "-q", bare, "seed");
  write("seed/add.js", "export const add = (a,b) => a - b;\n");
  git("-C", "seed", "add", "add.js");
  git(
    "-C",
    "seed",
    "-c",
    "user.name=test",
    "-c",
    "user.email=test@localhost",
    "commit",
    "-qm",
    "initial",
  );
  git("-C", "seed", "push", "-q", "origin", "main");
  const before = git("--git-dir", bare, "rev-parse", "main");
  write(
    "gh",
    `#!/bin/sh
set -eu
test "$1 $2 $3" = "pr create --draft"
test "$(git rev-parse HEAD)" = "$(git ls-remote origin "refs/heads/$(git branch --show-current)" | cut -f1)"
echo https://github.com/example/pilot/pull/1
`,
  );
  // The host alone has Git metadata and the node's secrets. Pass the prompt via stdin.
  write(
    "pilot-codex",
    `#!/bin/sh
set -eu
exec timeout 240 bwrap --die-with-parent --new-session --unshare-all --share-net \\
  --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64 \\
  --dev /dev --proc /proc --tmpfs /tmp --dir /home/runner \\
  --ro-bind-try "$PILOT_TOOLS/codex-exec-server" /tools/codex-exec-server \\
  --ro-bind-try "$PILOT_TOOLS/codex-code-mode-host" /tools/codex-code-mode-host \\
  --ro-bind "$PILOT_BIN" /tools/codex --ro-bind "$PILOT_AUTH" /home/runner/.codex/auth.json \\
  --ro-bind /etc/ssl /etc/ssl --ro-bind /etc/hosts /etc/hosts --ro-bind /etc/resolv.conf /etc/resolv.conf \\
  --ro-bind-try /etc/ca-certificates /etc/ca-certificates --ro-bind-try /etc/pki /etc/pki \\
  --bind "$PWD" /work --ro-bind /dev/null /work/.git --chdir /work --clearenv \\
  --setenv HOME /home/runner --setenv PATH /tools:/usr/bin --setenv LANG C.UTF-8 \\
  -- /tools/codex "$@" --sandbox workspace-write --ignore-user-config --ephemeral -
`,
  );
  const adapter = createCodexAdapter({
    binary: join(dir, "pilot-codex"),
    version: null,
    historyDir: null,
  });
  store = new EventStore({ path: join(dir, "node.sqlite") });
  const nodeId = "pilot-node";
  dispatch = new DispatchService({
    ledgerPath: join(dir, "dispatch.sqlite"),
    runRoots: [runs],
    harnesses: [adapter],
    nodeId,
  });
  gateway = new Gateway(
    {
      port: 0,
      hostname: "127.0.0.1",
      allowedOrigins: [],
      operatorCapability: "pilot/console",
      nodeId,
      runRoots: [runs],
      serviceToken: token,
      dispatch,
    },
    {
      store,
      sessions: new Map(),
      launch: async () => {
        throw Error("PTY disabled");
      },
    },
  );
  const arbiterUrl = "http://127.0.0.1:" + gateway.start();
  db = await createDb(join(dir, "tinker-db"));
  const callbacks = createDispatchRouter();
  let received;
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname != "/api/dispatch/callback")
        return new Response(null, { status: 404 });
      const callback = new Request(new URL("/callback", url), request);
      received = callback.clone();
      return callbacks.fetch(callback);
    },
  });
  process.env.X_TINKER_PUBLIC_URL = server.url.origin;
  const api = appRouter.createCaller({});
  const verifyCommand = `test -f add.js && test ! -L add.js && test "$(cat add.js)" = 'export const add = (a,b) => a + b;' && test "$(git status --porcelain)" = " M add.js"`;
  await api.projects.create({
    id: projectId,
    name: "Pilot",
    repo: { projectPath: "", remote },
    ciFix: "off",
    arbiterUrl,
    arbiterNodeId: nodeId,
    runRoot: runs,
    harness: "codex",
    verifyCommand,
  });
  const hooks = createWebhookRouter(loadWebhookConnections(process.env));
  const body = JSON.stringify({
    action: "opened",
    repository: {
      id: Number(repoId),
      full_name: fullName,
      default_branch: "main",
    },
    issue: {
      id: 1,
      number: 1,
      title: "Fix add.js addition",
      body: "Replace the minus sign in add.js with a plus sign. Change no other characters or files.",
      html_url: remote + "/issues/1",
      updated_at: new Date().toISOString(),
    },
  });
  const headers = {
    "Content-Type": "application/json",
    "X-GitHub-Event": "issues",
    "X-GitHub-Delivery": randomUUID(),
    "X-Hub-Signature-256":
      "sha256=" + createHmac("sha256", signing).update(body).digest("hex"),
  };
  for (const code of [202, 200])
    assert.equal(
      (await hooks.request("/pilot", { method: "POST", headers, body })).status,
      code,
    );
  const items = await api.work.list({ projectId, source: "issue" });
  assert.equal(items.length, 1);
  const [item] = items;
  assert.equal(item.status, "received");
  assert(!existsSync(join(runs, projectId)));
  const approved = await api.work.approve({
    id: item.id,
    version: item.decisionVersion,
  });
  assert.equal(approved.status, "running", approved.error);
  assert(
    approved.dispatchRunId && !approved.dispatchRunId.startsWith("worker-"),
  );
  console.log("arbiterd accepted", item.id, approved.dispatchRunId);
  const deadline = Date.now() + 300000;
  let result;
  do {
    await Bun.sleep(500);
    result = await api.work.get({ id: item.id });
  } while (result.status === "running" && Date.now() < deadline);
  assert.equal(result.status, "pr_open", result.error);
  assert.equal(result.dispatchRunId, approved.dispatchRunId);
  assert(received);
  const invalid = received.clone();
  invalid.headers.delete("X-XTinker-Signature-256");
  assert.equal((await callbacks.fetch(invalid)).status, 401);
  assert.equal((await callbacks.fetch(received)).status, 200);
  assert.deepEqual(await api.work.get({ id: item.id }), result);
  assert.equal(result.prUrl, remote + "/pull/1");
  assert.equal(git("--git-dir", bare, "rev-parse", "main"), before);
  assert.equal(
    git("--git-dir", bare, "rev-parse", "x-tinker/fix/" + item.id),
    result.resultSha,
  );
  assert.equal(
    git("--git-dir", bare, "diff", "--name-only", before, result.resultSha),
    "add.js",
  );
  console.log(
    "PASS signed callback, verified commit and local draft",
    result.resultSha,
  );
} finally {
  await gateway?.stop();
  dispatch?.close();
  store?.close();
  await server?.stop(true);
  await db?.$client.close();
  rmSync(dir, { recursive: true, force: true });
}
