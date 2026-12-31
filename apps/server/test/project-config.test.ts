import { resolvePort } from "../src/port";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appRouter } from "../src/trpc/router";

const caller = appRouter.createCaller({});
const originalRoot = process.env.CONFIG_ROOT;
let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "x-tinker-projects-"));
  process.env.CONFIG_ROOT = root;
});

afterEach(async () => {
  if (originalRoot === undefined) delete process.env.CONFIG_ROOT;
  else process.env.CONFIG_ROOT = originalRoot;
  await rm(root, { recursive: true, force: true });
});

function project(id: string) {
  return { id, name: id, repo: { projectPath: "", remote: "", branchPrefix: "auto-fix" } };
}

test("bulk configuration cannot activate a new App Connect binding", async () => {
  const before = await caller.appConfig.get();
  const attempted = { ...project("bypass"), executionMode: "connect" as const };
  const config = { ...before, projects: [...before.projects, attempted] };
  await expect(caller.appConfig.save(config)).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  await caller.projects.create(project("bypass"));
  await expect(caller.appConfig.save(config)).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  await expect(caller.projects.update({ id: "bypass", executionMode: "connect", selectedConnectionId: "unknown" }))
    .rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  expect((await caller.projects.get({ id: "bypass" })).executionMode).toBeUndefined();
});

test("only one concurrent execution change can replace the original project binding", async () => {
  const id = "concurrent";
  await caller.projects.create(project(id));
  const results = await Promise.allSettled((["off", "off"] as const).map(executionMode =>
    caller.projects.update({ id, executionMode, expectedExecution: {} })));
  expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
  expect(results.find(r => r.status === "rejected")?.reason.code).toBe("CONFLICT");
  const current = await caller.projects.get({ id });
  expect(current).not.toHaveProperty("expectedExecution");
  await caller.projects.update({ id, name: "renamed" });
  await caller.projects.update({ id, executionMode: "off", expectedExecution: { executionMode: current.executionMode } });
  expect((await caller.projects.get({ id })).name).toBe("renamed");
});

test("independent policy writes preserve a disabled rule and reject stale approvals", async () => {
  const id = "policies";
  const rule = { authorId: "123", label: "trusted" };
  await caller.projects.create({ ...project(id), issueRule: rule, ciFix: "draft_pr" });
  await Promise.all([
    caller.projects.update({ id, expectedIssueRule: rule, issueRule: null }),
    caller.projects.update({ id, expectedCiFix: "draft_pr", ciFix: "approve" }),
  ]);
  await expect(caller.projects.update({ id, expectedIssueRule: rule, issueRule: rule }))
    .rejects.toMatchObject({ code: "CONFLICT" });
  await expect(caller.projects.update({ id, expectedCiFix: "draft_pr", ciFix: "draft_pr" }))
    .rejects.toMatchObject({ code: "CONFLICT" });
  const current = await caller.projects.get({ id });
  expect(current.issueRule).toBeFalsy();
  expect(current.ciFix).toBe("approve");
  await caller.projects.update({ id, expectedIssueRule: null, issueRule: rule });
  for (const expectedIssueRule of [null, { ...rule, authorId: "456" }, { ...rule, label: "other" }]) {
    await expect(caller.projects.update({ id, expectedIssueRule, issueRule: null }))
      .rejects.toMatchObject({ code: "CONFLICT" });
  }
  expect((await caller.projects.get({ id })).issueRule).toEqual(rule);
});

test("checkout edits cannot cross repositories or overwrite a newer path or command", async () => {
  const id = "checkout";
  const expectedRepo = { remote: "https://github.com/test/source" };
  await caller.projects.create({ ...project(id), repo: { ...expectedRepo, projectPath: "/src" } });
  const edit = { id, expectedRepo, expectedCheckout: { projectPath: "/src", verifyCommand: "" } };
  const command = "pnpm build\npnpm test";
  await caller.projects.update({ ...edit, verifyCommand: command });
  await expect(caller.projects.update({ ...edit, verifyCommand: "" })).rejects.toMatchObject({ code: "CONFLICT" });
  edit.expectedCheckout.verifyCommand = command;
  await caller.projects.update({ id, repo: { projectPath: "/new" } });
  await expect(caller.projects.update({ ...edit, verifyCommand: "" })).rejects.toMatchObject({ code: "CONFLICT" });
  edit.expectedCheckout.projectPath = "/new";
  await caller.projects.update({ id, repo: { remote: "https://github.com/test/other" } });
  await expect(caller.projects.update({ ...edit, verifyCommand: "" })).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await caller.projects.get({ id })).toMatchObject({ verifyCommand: command, repo: { projectPath: "/new" } });
});

test("rename guards the name only and removal guards the complete project snapshot", async () => {
  const id = "catalog";
  await caller.projects.create(project(id));
  await caller.projects.update({ id, verifyCommand: "pnpm test" });
  await caller.projects.update({ id, name: "new", expectedName: id });
  await expect(caller.projects.update({ id, name: "old", expectedName: id }))
    .rejects.toMatchObject({ code: "CONFLICT" });
  const snapshot = await caller.projects.get({ id });
  expect(snapshot).toMatchObject({ name: "new", verifyCommand: "pnpm test" });
  expect(snapshot).not.toHaveProperty("expectedName");
  await caller.projects.update({ id, repo: { remote: "https://github.com/example/new" } });
  await expect(caller.projects.delete({ id, expectedProject: { ...snapshot } }))
    .rejects.toMatchObject({ code: "CONFLICT" });
  const latest = await caller.projects.get({ id });
  expect(latest.repo.remote).toContain("example/new");
  await caller.projects.create(project("other"));
  await caller.projects.delete({ id, expectedProject: { ...latest } });
  await expect(caller.projects.get({ id })).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect((await caller.projects.get({ id: "other" })).id).toBe("other");
});

test("settings guard only the edited field including initial defaults and clearing execution", async () => {
  const update = caller.appConfig.updateSettings;
  await Promise.all([
    update({ expected: { retentionDays: 0 }, server: { retentionDays: 30 } }),
    update({ expected: { port: 3200 }, server: { port: 3201 } }),
  ]);
  await expect(update({ expected: { retentionDays: 0 }, server: { retentionDays: 1 } }))
    .rejects.toMatchObject({ code: "CONFLICT" });
  await expect(update({ expected: { port: 3200 }, server: { port: 9000 } }))
    .rejects.toMatchObject({ code: "CONFLICT" });
  const execution = { arbiterUrl: "https://example.org", runRoot: "/jobs", harness: "codex" as const };
  await update({ expected: { execution: null }, server: { execution } });
  await expect(update({ expected: { execution: { ...execution, runRoot: "/old" } }, server: { execution: null } }))
    .rejects.toMatchObject({ code: "CONFLICT" });
  expect((await caller.appConfig.get()).server).toMatchObject({ retentionDays: 30, port: 3201, execution });
  await update({ expected: { execution }, server: { execution: null } });
  expect((await caller.appConfig.get()).server.execution).toBeNull();
});

test("concurrent project changes and partial settings saves preserve all projects", async () => {
  await Promise.all([
    caller.projects.create(project("alpha")),
    caller.appConfig.updateSettings({ server: { port: 3300 } }),
    caller.projects.create(project("beta")),
  ]);

  const config = await caller.appConfig.get();
  expect(config.projects.map(({ id }) => id).sort()).toEqual(["alpha", "beta", "default"]);
  expect(config.server.port).toBe(3300);
  expect((await stat(join(root, ".x-tinker/config.json"))).mode & 0o777).toBe(0o600);
});

test("validates IDs, rejects duplicate projects and continues accepting writes", async () => {
  await expect(caller.projects.create(project("bad path/id"))).rejects.toMatchObject({ code: "BAD_REQUEST" });
  const outcomes = await Promise.allSettled([
    caller.projects.create(project("same")),
    caller.projects.create(project("same")),
  ]);
  expect(outcomes.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
  expect(outcomes.find(({ status }) => status === "rejected")).toMatchObject({ reason: { code: "CONFLICT" } });
  await caller.projects.update({ ...project("same"), name: "Renamed" });
  expect((await caller.projects.list()).find(({ id }) => id === "same")?.name).toBe("Renamed");
  await Promise.all([
    caller.projects.update({ id: "same", repo: { remote: "https://example.org/same" } }),
    caller.projects.update({ id: "same", name: "Updated", verifyCommand: "pnpm test" }),
  ]);
  expect(await caller.projects.get({ id: "same" })).toMatchObject({
    name: "Updated",
    verifyCommand: "pnpm test",
    repo: { ...project("same").repo, remote: "https://example.org/same" },
  });
  await caller.projects.delete({ id: "same" });
  expect((await caller.projects.list()).some(({ id }) => id === "same")).toBe(false);
});

test("migrates a legacy single-project file while preserving settings and repository", async () => {
  await mkdir(join(root, ".x-tinker"));
  await writeFile(join(root, ".x-tinker/config.json"), JSON.stringify({
    repo: { projectPath: "/legacy/source", remote: "https://example.org/legacy", branchPrefix: "fix" },
    server: { port: 3301 },
    llm: { apiKey: "old-model-key" },
    agent: { provider: "pi" },
  }));
  await caller.projects.create(project("new"));
  const config = await caller.appConfig.get();
  expect(config.server.port).toBe(3301);
  expect(config.projects.find(({ id }) => id === "default")?.repo.projectPath).toBe("/legacy/source");
  expect(config.projects.map(({ id }) => id)).toEqual(["default", "new"]);
});

test("omits legacy model credentials on read and from the next normal config write", async () => {
  await mkdir(join(root, ".x-tinker"));
  const path = join(root, ".x-tinker/config.json");
  await writeFile(path, JSON.stringify({
    projects: [{ ...project("old"), agent: { config: "old-project-credential" } }],
    llm: { apiKey: "old-model-key" },
    agent: { provider: "pi" },
  }));
  const config = await caller.appConfig.get();
  expect(config).not.toHaveProperty("llm");
  expect(config).not.toHaveProperty("agent");
  expect(config.projects[0]).not.toHaveProperty("agent");
  await caller.appConfig.updateSettings({ server: { port: 3300 } });
  expect(await readFile(path, "utf-8")).not.toMatch(/old-(?:model-key|project-credential)/);
  expect(await caller.projects.get({ id: "old" })).toMatchObject(project("old"));
});

test("leaves an unreadable configuration intact and reports a write failure", async () => {
  await mkdir(join(root, ".x-tinker"));
  const path = join(root, ".x-tinker/config.json");
  const broken = '{ "projects": ';
  await writeFile(path, broken);
  await expect(caller.projects.create(project("example"))).rejects.toBeDefined();
  expect(await readFile(path, "utf-8")).toBe(broken);
});

test("explicit null clears bindings while omitted fields survive a reload", async () => {
  const base = { ...project("bound"), verifyCommand: "", ciFix: "off" as const };
  await caller.projects.create({
    ...base, arbiterUrl: "https://node", runRoot: "/runs", harness: "pi", xcartProductId: "PROD-004",
  });
  await caller.projects.update({ id: base.id, arbiterUrl: null, xcartProductId: null });
  expect(await caller.projects.get({ id: base.id })).toEqual({ ...base, runRoot: "/runs", harness: "pi" });
  await caller.projects.update({ id: base.id, runRoot: null, harness: null });
  expect(await caller.projects.get({ id: base.id })).toEqual(base);
});

test("startup port follows PORT, persisted settings and default in order", async () => {
  const env = { CONFIG_ROOT: root };
  expect(await resolvePort(env)).toBe(3200);
  await caller.appConfig.updateSettings({ server: { port: 3999 } });
  expect(await resolvePort(env)).toBe(3999);
  expect(await resolvePort({ ...env, PORT: "4000" })).toBe(4000);
  await expect(resolvePort({ ...env, PORT: "4000abc" })).rejects.toThrow("PORT");
  for (const port of [0, 1.5, 65536]) {
    await expect(caller.appConfig.updateSettings({ server: { port } })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  }
});

test("shared execution is opt-in, reversible and independent of port or retention updates", async () => {
  const { dispatchProject } = await import("@xartifact/x-tinker-shared");
  let ready = false;
  const node = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    if (request.headers.get("authorization") !== "Bearer fixture-token") return new Response(null, { status: 401 });
    return Response.json({ nodeId: "local", dispatchVersion: 1,
      features: ready ? ["attempt-lookup", "run-lookup", "node-binding","durable-idempotency"] : ["run-lookup"] });
  } });
  const keys = ["X_TINKER_ARBITER_TOKEN", "X_TINKER_DISPATCH_SECRET"];
  const before = keys.map(key => process.env[key]);
  try {
    process.env.X_TINKER_ARBITER_TOKEN = "wrong";
    process.env.X_TINKER_DISPATCH_SECRET = "fixture-secret";
    const execution = { arbiterUrl: node.url.origin, runRoot: "/runs", harness: "pi" as const };
    await caller.projects.create({ ...project("old"), ...execution, arbiterUrl: node.url.origin.replace("127.0.0.1", "localhost") });
    await caller.projects.create(project("new"));
    await caller.appConfig.updateSettings({ server: { execution } });
    await caller.appConfig.updateSettings({ server: { retentionDays: 31 } });
    const load = async (id: string) => dispatchProject(await caller.appConfig.get(), id);
    expect((await load("old"))?.arbiterUrl).toBe(node.url.origin.replace("127.0.0.1", "localhost"));
    expect((await load("new"))?.arbiterUrl).toBeUndefined();
    await expect(caller.projects.create({ ...project("unverified"), executionMode: "shared" }))
      .rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    const check = () => caller.projects.arbiter({ id: "old", mode: "shared" });
    expect(await check()).toEqual({ state: "denied" });
    process.env.X_TINKER_ARBITER_TOKEN = "fixture-token";
    expect(await check()).toEqual({ state: "unsupported" });
    await expect(caller.projects.update({ id: "old", executionMode: "shared" })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    ready = true;
    expect(await check()).toEqual({ state: "ready", nodeId: "local" });
    await expect(caller.projects.update({ id: "old", executionMode: "shared", selectedNodeId: "other" }))
      .rejects.toMatchObject({ code: "CONFLICT" });
    await caller.projects.update({ id: "old", executionMode: "shared", selectedNodeId: "local" });
    expect((await load("old"))?.arbiterNodeId).toBe("local");
    expect(await load("old")).toMatchObject(execution);
    expect((await caller.projects.get({ id: "old" })).arbiterUrl).toBe(node.url.origin.replace("127.0.0.1", "localhost"));
    await caller.appConfig.updateSettings({ server: { execution: null } });
    expect((await load("old"))?.arbiterUrl).toBeUndefined();
    await caller.projects.update({ id: "old", executionMode: "custom" });
    expect((await load("old"))?.arbiterUrl).toBe(node.url.origin.replace("127.0.0.1", "localhost"));
    await caller.projects.update({ id: "old", executionMode: "off" });
    expect((await load("old"))?.arbiterUrl).toBeUndefined();
    expect((await caller.appConfig.get()).server.retentionDays).toBe(31);
  } finally {
    await node.stop(true);
    keys.forEach((key, i) => {
      if (before[i] === undefined) delete process.env[key];
      else process.env[key] = before[i];
    });
  }
});

test("repository changes retire automatic approvals and stale forms cannot restore them", async () => {
  const id = "guard";
  const remote = "https://github.com/org/old.git";
  const rule = { label: "ready", authorId: "9" };
  await caller.projects.create({ ...project(id), repo: { remote, projectPath: "" }, issueRule: rule, ciFix: "draft_pr" });
  const same = await caller.projects.update({ id, repo: { remote: "git@github.com:org/old.git" } });
  expect(same).toMatchObject({ issueRule: rule, ciFix: "draft_pr" });
  const moved = await caller.projects.update({ id, repo: { remote: "https://github.com/org/new" } });
  expect(moved.issueRule).toBeFalsy();
  expect(moved.ciFix).toBe("approve");
  const expectedRepo = same.repo;
  await expect(caller.projects.update({ id, expectedRepo, issueRule: rule })).rejects.toMatchObject({ code: "CONFLICT" });
  await expect(caller.projects.update({ id, expectedRepo, repo: { remote } })).rejects.toMatchObject({ code: "CONFLICT" });
  const explicit = await caller.projects.update({ id, repo: { remote }, ciFix: "draft_pr", issueRule: rule });
  expect(explicit).toMatchObject({ ciFix: "draft_pr", issueRule: rule });
  const config = await caller.appConfig.get();
  config.projects.find((p) => p.id === id)!.repo.remote = "https://github.com/org/other";
  await caller.appConfig.save(config);
  const bulk = await caller.projects.get({ id });
  expect(bulk.issueRule).toBeFalsy();
  expect(bulk.ciFix).toBe("approve");
});

test("shared and project nodes require a plain origin, including at dispatch for legacy files", async () => {
  const { dispatchBlocker } = await import("../src/dispatch/index");
  const { loadConfig } = await import("@xartifact/x-tinker-shared");
  await caller.projects.create({ ...project("legacy"), arbiterUrl: "http://[::1]:3000/" });
  const legacy = (await loadConfig(root)).projects.find(p => p.id === "legacy")!;
  for (const arbiterUrl of ["invalid", "ftp://node", "https://name:secret@node", "https://node/path", "https://node?token=x", "http://node#x"]) {
    await expect(caller.projects.update({ id: "legacy", arbiterUrl })).rejects.toThrow("origin");
    await expect(caller.appConfig.updateSettings({ server: {
      execution: { arbiterUrl, runRoot: "/runs", harness: "pi" },
    } })).rejects.toThrow("origin");
    expect(dispatchBlocker({ ...legacy, arbiterUrl }, {})).toContain("origin");
  }
  expect((await caller.projects.get({ id: "legacy" })).arbiterUrl).toBe("http://[::1]:3000/");
});

test("guarded x-cart edits cannot overwrite a newer binding or introduce a second owner", async () => {
  const ids = ["first", "second"];
  await Promise.all(ids.map(id => caller.projects.create(project(id))));
  const bind = (id: string, expectedXcartProductId: string | null, xcartProductId: string | null) =>
    caller.projects.update({ id, xcartProductId, expectedXcartProductId });
  const attempts = await Promise.allSettled(ids.map(id => bind(id, null, "PROD-004")));
  const owner = ids[attempts.findIndex(result => result.status === "fulfilled")];
  const other = ids.find(id => id !== owner)!;
  expect(attempts.filter(result => result.status === "fulfilled")).toHaveLength(1);
  expect(attempts.find(result => result.status === "rejected")?.reason.code).toBe("PRECONDITION_FAILED");
  await expect(bind(owner, null, "PROD-005")).rejects.toMatchObject({ code: "CONFLICT" });
  await expect(bind(other, null, " PROD-004 ")).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  await expect(caller.projects.update({ id: owner, expectedXcartProductId: "PROD-004", name: "stale" }))
    .rejects.toMatchObject({ code: "BAD_REQUEST" });
  const changes = await Promise.allSettled([
    bind(owner, "PROD-004", "PROD-005"), bind(owner, "PROD-004", null),
  ]);
  expect(changes.filter(result => result.status === "fulfilled")).toHaveLength(1);
  expect(changes.find(result => result.status === "rejected")?.reason.code).toBe("CONFLICT");
  const current = await caller.projects.get({ id: owner });
  expect(current.name).toBe(owner);
  expect(current).not.toHaveProperty("expectedXcartProductId");
  expect(current.xcartProductId).not.toBe("PROD-004");
  await bind(other, null, "PROD-004");
  await bind(other, "PROD-004", null);
  expect(await caller.projects.get({ id: other })).not.toHaveProperty("xcartProductId");
});

test("project write responses can be reused as exact removal snapshots", async () => {
  const space = await caller.namespaces.create({ name: "Snapshot test" });
  const key = { id: "new-project", namespaceId: space.id };
  const created = await caller.projects.create({ ...project(key.id), ...key });
  expect(created).toStrictEqual(await caller.projects.get(key));
  expect(created).toMatchObject({ ciFix: "off", verifyCommand: "" });
  await caller.projects.delete({ ...key, expectedProject: created });

  await caller.projects.create({ ...project(key.id), ...key, verifyCommand: "bun test" });
  const updated = await caller.projects.update({ ...key, name: "Updated", verifyCommand: "", runRoot: "   " });
  expect(updated).toStrictEqual(await caller.projects.get(key));
  await expect(caller.projects.delete({ ...key, expectedProject: created })).rejects.toMatchObject({ code: "CONFLICT" });
  await caller.projects.delete({ ...key, expectedProject: updated });
  expect(await caller.projects.list({ namespaceId: space.id })).toEqual([]);
});
