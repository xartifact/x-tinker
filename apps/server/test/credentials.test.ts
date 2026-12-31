import { setSystemTime, beforeEach, afterEach, test, expect } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, stat, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appRouter } from "../src/trpc/router";
import { repoPath, suspendRestoredCredentials } from "../src/credentials";

const caller = appRouter.createCaller({});
const api = caller.credentials;
const original = process.env;
const originalFetch = globalThis.fetch;
let root: string;
const token = randomBytes(24).toString("hex");
const input = {
  name: "Test",
  host: "github.com",
  projects: [],
  expiresAt: null,
  source: { kind: "managed" as const, token },
};
const file = () => join(root, ".x-tinker", "credentials.json");
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "tinker-vault-"));
  process.env = {
    ...original,
    X_TINKER_CREDENTIAL_KEY_FILE: "",
    CONFIG_ROOT: root,
    X_TINKER_CREDENTIAL_KEY: randomBytes(32).toString("hex"),
    X_TINKER_GIT_HOSTS: '{"git.example.org":"gitlab","forge.example.org":"gitea"}',
  };
});
afterEach(async () => {
  process.env = original;
  globalThis.fetch = originalFetch;
  await rm(root, { recursive: true, force: true });
});
function mockApi() {
  const calls: { url: string; headers: Headers }[] = [];
  globalThis.fetch = (async (url, options) => {
    calls.push({ url: String(url), headers: new Headers(options?.headers) });
    return Response.json(
      String(url).endsWith("/user") ? { id: 123 } : { id: 17, full_name: "owner/repo", permissions: { push: true } },
    );
  }) as typeof fetch;
  return calls;
}
test("managed tokens never appear in metadata or cleartext, rotation and revocation are audited", async () => {
  const calls = mockApi();
  const { id } = await api.save(input);
  expect(JSON.stringify(await api.list())).not.toContain(token);
  expect(await readFile(file(), "utf8")).not.toContain(token);
  expect((await stat(file())).mode & 0o777).toBe(0o600);
  expect((await api.check({ id })).status).toBe("connected");
  expect(calls[0].headers.get("Authorization")).toBe("Bearer " + token);
  await api.save({
    ...input,
    id,
    revision: 1,
    source: { kind: "managed", token: "replacement" },
  });
  await api.check({ id });
  expect(calls[1].headers.get("Authorization")).toBe("Bearer replacement");
  process.env.X_TINKER_CREDENTIAL_KEY = randomBytes(32).toString("hex");
  expect((await api.check({ id })).status).toBe("missing");
  expect(calls.length).toBe(2);
  await api.revoke({ id, revision: 2 });
  expect((await api.list()).entries).toHaveLength(0);
  expect((await api.list()).audit.map((x) => x.action)).toEqual([
    "revoked",
    "missing",
    "connected",
    "rotated",
    "connected",
    "created",
  ]);
  await expect(api.check({ id })).rejects.toThrow();
});
test("checks are scoped to a project and the granted repository, including after remote changes", async () => {
  const calls = mockApi();
  await caller.projects.create({
    id: "p",
    name: "P",
    repo: { remote: "git@github.com:owner/repo.git", projectPath: "" },
  });
  const { id } = await api.save({
    ...input,
    projects: [{ projectId: "p", path: "owner/repo" }],
  });
  expect((await api.check({ id, projectId: "other" })).status).toBe("blocked");
  expect((await api.check({ id, projectId: "p" })).status).toBe("push");
  expect(calls[1].url).toBe("https://api.github.com/repos/owner/repo");
  await caller.projects.update({
    id: "p",
    repo: { remote: "https://github.com/owner/another.git" },
  });
  expect((await api.check({ id, projectId: "p" })).status).toBe("blocked");
  const before = await api.list();
  expect(before.entries[0].projects[0].valid).toBe(false);
  const projects = [{ projectId: "p", path: "owner/repo" }];
  await expect(api.save({ ...input, id, revision: 1, projects })).rejects.toMatchObject({ code: "CONFLICT" });
  await expect(api.save({ ...input, projects })).rejects.toMatchObject({
    code: "CONFLICT",
  });
  expect(await api.list()).toEqual(before);
  expect(calls.length).toBe(2);
});
test("expired grants and unsupported hosts cannot make outbound calls", async () => {
  const calls = mockApi();
  const { id } = await api.save({
    ...input,
    expiresAt: "2000-01-01T00:00:00.000Z",
  });
  expect((await api.check({ id })).status).toBe("expired");
  await expect(api.save({ ...input, host: "other.example.org" })).rejects.toThrow();
  await expect(api.save({ ...input, host: "git.example.org", source: { kind: "gh" } })).rejects.toThrow();
  delete process.env.X_TINKER_CREDENTIAL_KEY;
  await expect(api.save(input)).rejects.toThrow();
  expect(calls).toHaveLength(0);
});
test("external references are host-bound and mounted secrets are refreshed on use", async () => {
  const calls = mockApi();
  process.env.X_TINKER_GIT_TEAM_HOST = "git.example.org";
  process.env.X_TINKER_GIT_TEAM_FILE = join(root, "secret");
  await writeFile(join(root, "secret"), token);
  const source = { kind: "file" as const, alias: "TEAM" };
  await expect(api.save({ ...input, source })).rejects.toThrow();
  const { id } = await api.save({ ...input, host: "git.example.org", source });
  await api.check({ id });
  expect(calls[0].headers.get("PRIVATE-TOKEN")).toBe(token);
  await writeFile(join(root, "secret"), "newtoken\n");
  await api.check({ id });
  expect(calls[1].headers.get("PRIVATE-TOKEN")).toBe("newtoken");
  process.env.X_TINKER_GIT_FORGE_HOST = "forge.example.org";
  process.env.X_TINKER_GIT_FORGE_TOKEN = token;
  const other = await api.save({
    ...input,
    host: "forge.example.org",
    source: { kind: "env", alias: "FORGE" },
  });
  await api.check(other);
  expect(calls[2].url).toBe("https://forge.example.org/api/v1/user");
  expect(calls[2].headers.get("Authorization")).toBe("token " + token);
  expect(JSON.stringify(await api.list())).not.toContain(token);
  expect(await readFile(file(), "utf8")).not.toContain(token);
});
test("repository parsing handles SSH, GitLab groups and rejects credentials and non-repository paths", () => {
  expect(repoPath("https://git.example.org/a/b/c.git", "git.example.org")).toBe("a/b/c");
  for (const url of [
    "https://github.com/a/..",
    "https://github.com/a/../owner/repo",
    "https://github.com.evil/a/b",
    "https://me:secret@github.com/a/b",
    "https://github.com/a/b?x",
  ]) {
    expect(repoPath(url, "github.com")).toBeNull();
  }
});

test("GitLab reports project and inherited membership without inferring token write scope", async () => {
  await caller.projects.create({
    id: "demo",
    name: "Demo",
    repo: {
      remote: "https://git.example.org/group/tools/demo.git",
      projectPath: "",
    },
  });
  const { id } = await api.save({
    ...input,
    host: "git.example.org",
    projects: [{ projectId: "demo", path: "group/tools/demo" }],
  });
  let access: number | null = 40;
  globalThis.fetch = (async (url) =>
    Response.json(
      String(url).endsWith("/user")
        ? { id: 1 }
        : {
            id: 17,
            path_with_namespace: "group/tools/demo",
            permissions: {
              project_access: { access_level: 20 },
              group_access: access ? { access_level: access } : null,
            },
          },
    )) as typeof fetch;
  expect((await api.check({ id, projectId: "demo" })).status).toBe("gitlab_maintainer");
  access = null;
  expect((await api.check({ id, projectId: "demo" })).status).toBe("gitlab_reporter");
});

test("self-hosted repository selection respects namespace, pages, audit and revocation", async () => {
  for (const [host, lab] of [
    ["git.example.org", true],
    ["forge.example.org", false],
  ] as const) {
    const { id } = await api.save({ ...input, host, namespace: "team" });
    let calls = 0;
    globalThis.fetch = (async (url, init) => {
      calls++;
      const path = lab ? "path_with_namespace" : "full_name";
      const rows = ["team/demo", "team2/sibling", "team/../escape", "other/private"].map((name, i) => ({
        [path]: name,
        id: i + 1,
        clone_url: "https://untrusted.invalid/private",
      }));
      if (
        String(url) !==
          "https://" +
            host +
            (lab
              ? "/api/v4/projects?membership=true&simple=true&per_page=50"
              : "/api/v1/user/repos?limit=50") +
            "&page=2" ||
        init?.redirect !== "error" ||
        new Headers(init.headers).get(lab ? "PRIVATE-TOKEN" : "Authorization") !==
          (lab ? token : "token " + token)
      )
        return new Response(null, { status: 403 });
      return Response.json(rows, {
        headers: {
          "x-next-page": "3",
          link: '<https://untrusted.invalid/>; rel="next"',
        },
      });
    }) as typeof fetch;
    expect(await api.repositories({ id, page: 2 })).toEqual({
      status: "browsed",
      nextPage: 3,
      items: [
        {
          repositoryId: "1",
          path: "team/demo",
          remote: "https://" + host + "/team/demo.git",
        },
      ],
    });
    expect((await api.list()).audit[0].action).toBe("browsed");
    expect((await api.check({ id, projectId: "demo" })).status).toBe("blocked");
    await api.save({ ...input, id, host, revision: 1 });
    expect((await api.repositories({ id, page: 1 })).status).toBe("blocked");
    await api.revoke({ id, revision: 2 });
    await expect(api.repositories({ id, page: 1 })).rejects.toThrow();
    expect(calls).toBe(1);
  }
});

test("legacy credentials can be rotated once per revision and stale forms cannot revoke the replacement", async () => {
  const { id } = await api.save(input);
  const existing = JSON.parse(await readFile(file(), "utf8"));
  delete existing.entries[0].revision;
  await writeFile(file(), JSON.stringify(existing));
  const [legacy] = (await api.list()).entries;
  expect(legacy.revision).toBe(0);
  const edit = { ...input, id, revision: legacy.revision };
  const calls = mockApi();
  await api.check({ id });
  const results = await Promise.allSettled([
    api.save({ ...edit, source: { kind: "managed", token: "new-token" } }),
    api.save(edit),
  ]);
  expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
  await expect(api.revoke({ id, revision: 0 })).rejects.toMatchObject({
    code: "CONFLICT",
  });
  await expect(api.save({ ...input, id })).rejects.toMatchObject({
    code: "CONFLICT",
  });
  await api.check({ id });
  expect(calls[1].headers.get("Authorization")).toBe("Bearer new-token");
  expect((await api.list()).entries[0].revision).toBe(1);
});

test("checks and namespace pagination cannot use a replacement credential from a stale view", async () => {
  const first = { ...input, host: "git.example.org", namespace: "team" };
  const { id, revision } = await api.save(first);
  const calls = mockApi();
  await api.check({ id, revision });
  const next = await api.save({
    ...first,
    id,
    revision,
    namespace: "other",
    source: { kind: "managed", token: randomBytes(24).toString("hex") },
  });
  await expect(api.check({ id, revision })).rejects.toMatchObject({
    code: "CONFLICT",
  });
  await expect(api.repositories({ id, page: 2, revision })).rejects.toMatchObject({ code: "CONFLICT" });
  expect(calls).toHaveLength(1);
  expect((await api.check(next)).status).toBe("connected");
  await api.revoke(next);
  await expect(api.check(next)).rejects.toMatchObject({ code: "CONFLICT" });
  expect(calls).toHaveLength(2);
  expect((await api.list()).audit.map((a) => [a.action, a.revision])).toEqual([
    ["revoked", 2],
    ["connected", 2],
    ["rotated", 2],
    ["connected", 1],
    ["created", 1],
  ]);
});

for (const during of ["account", "repository"]) {
  test(`rebinding during the ${during} request blocks stale repository permissions`, async () => {
    await caller.projects.create({
      id: "p", name: "P", repo: { remote: "https://github.com/owner/repo", projectPath: "" },
    });
    const { id } = await api.save({ ...input, projects: [{ projectId: "p", path: "owner/repo" }] });
    const calls: string[] = [];
    globalThis.fetch = (async (url) => {
      calls.push(String(url));
      const account = String(url).endsWith("/user");
      if (account === (during === "account")) {
        await caller.projects.update({ id: "p", repo: { remote: "https://github.com/owner/new" } });
      }
      return Response.json(account ? { id: 1 } : { id: 17, full_name: "owner/repo", permissions: { push: true } });
    }) as typeof fetch;
    expect(await api.check({ id, projectId: "p" })).toEqual({ status: "blocked" });
    expect(calls).toHaveLength(during === "account" ? 1 : 2);
    const inventory = await api.list();
    expect(inventory.entries[0].last?.status).toBe("blocked");
    expect(inventory.audit[0].action).toBe("blocked");
  });
}

test("expiry during a request discards account and repository list results", async () => {
  const now = Date.now;
  const deadline = now() + 60000;
  const { id } = await api.save({
    ...input, host: "git.example.org", namespace: "team", expiresAt: new Date(deadline).toISOString(),
  });
  let requests = 0;
  globalThis.fetch = (async (url) => {
    requests++;
    Date.now = () => deadline;
    return Response.json(String(url).endsWith("/user") ? { id: 1 } : [{ id: 2, path_with_namespace: "team/demo" }]);
  }) as typeof fetch;
  try {
    expect(await api.check({ id })).toEqual({ status: "expired" });
    Date.now = now;
    expect(await api.repositories({ id, page: 1 })).toEqual({ status: "expired", items: [], nextPage: null });
    expect(requests).toBe(2);
    expect((await api.list()).audit.slice(0, 2).map((row) => row.action)).toEqual(["expired", "expired"]);
  } finally {
    Date.now = now;
  }
});

test("permission checks reject malformed identity and access fields without overstating access", async () => {
  for (const [projectId, host] of [
    ["gh", "github.com"],
    ["tea", "forge.example.org"],
    ["lab", "git.example.org"],
  ] as const) {
    const lab = projectId === "lab";
    const path = "team/demo";
    await caller.projects.create({
      id: projectId,
      name: projectId,
      repo: { remote: "https://" + host + "/" + path, projectPath: "" },
    });
    const { id } = await api.save({ ...input, host, projects: [{ projectId, path }] });
    const repo = lab ? { id: 17, path_with_namespace: path } : { id: 17, full_name: path };
    let account: unknown = { id: 123 };
    let body: unknown = {
      ...repo,
      permissions: lab ? { project_access: { access_level: "40" } } : { push: "false" },
    };
    globalThis.fetch = (async (url) =>
      Response.json(String(url).endsWith("/user") ? account : body)) as typeof fetch;
    const check = async () => (await api.check({ id, projectId })).status;
    expect(await check()).toBe("unavailable");
    expect((await api.list()).audit[0]?.action).toBe("unavailable");
    body = lab ? { full_name: path } : { path_with_namespace: path };
    expect(await check()).toBe("unavailable");
    body = lab ? { id: 18, path_with_namespace: "other/demo" } : { id: 18, full_name: "other/demo" };
    expect(await check()).toBe("denied");
    body = repo;
    expect(await check()).toBe("visible");
    if (!lab) {
      body = { ...repo, permissions: { push: false, pull: "false" } };
      expect(await check()).toBe("unavailable");
      body = { ...repo, permissions: { push: false, pull: true } };
      expect(await check()).toBe("pull");
    }
    body = { ...repo, id: 18 };
    expect(await check()).toBe("repository_changed");
    expect((await api.list()).audit[0]).toMatchObject({ action: "repository_changed", repositoryId: "17" });
    const update = { ...input, host, id, projects: [{ projectId, path }] };
    const rotated = await api.save({ ...update, revision: 1, source: { kind: "managed", token: "rotated" } });
    expect(await check()).toBe("repository_changed");
    const removed = await api.save({ ...update, revision: rotated.revision, projects: [] });
    expect(await check()).toBe("blocked");
    await api.save({ ...update, revision: removed.revision });
    for (const invalid of [undefined, "18", -1, 1.5, false]) {
      body = { ...repo, id: invalid };
      expect(await check()).toBe("unavailable");
    }
    expect((await api.list()).entries[0].projects[0].repositoryId).toBeUndefined();
    body = { ...repo, id: 18 };
    expect(await check()).toBe("visible");
    expect((await api.list()).entries[0].projects[0].repositoryId).toBe("18");
    for (const bad of ["false", -1, 1.5, true]) {
      account = { id: bad };
      expect((await api.check({ id })).status).toBe("unavailable");
    }
  }
});

test("a mounted master key reads existing credentials and remains stable until restart", async () => {
  const calls = mockApi();
  const secret = process.env.X_TINKER_CREDENTIAL_KEY!;
  const path = join(root, "master");
  await writeFile(path, secret + "\r\n");
  const { id } = await api.save(input);
  process.env.X_TINKER_CREDENTIAL_KEY_FILE = path;
  expect((await api.list()).managed).toBe(false);
  await expect(api.save(input)).rejects.toThrow();
  delete process.env.X_TINKER_CREDENTIAL_KEY;
  expect((await api.list()).managed).toBe(true);
  expect(await api.check({ id })).toEqual({ status: "connected" });
  await writeFile(path, randomBytes(32).toString("hex"));
  await api.save({ ...input, id, revision: 1, source: { kind: "managed", token: "replacement" } });
  delete process.env.X_TINKER_CREDENTIAL_KEY_FILE;
  process.env.X_TINKER_CREDENTIAL_KEY = secret;
  expect(await api.check({ id })).toEqual({ status: "connected" });
  expect(calls[1].headers.get("Authorization")).toBe("Bearer replacement");
  for (const raw of [JSON.stringify(await api.list()), await readFile(file(), "utf8")]) {
    expect(raw).not.toContain(secret);
    expect(raw).not.toContain(path);
    expect(raw).not.toContain("replacement");
  }
});

test("invalid master key mounts disable managed credentials without blocking external references", async () => {
  const secret = process.env.X_TINKER_CREDENTIAL_KEY!;
  delete process.env.X_TINKER_CREDENTIAL_KEY;
  for (const [index, value] of [null, "", "z".repeat(64), secret + "\n\n", secret + " ", secret + "0"].entries()) {
    const path = join(root, "bad-" + index);
    process.env.X_TINKER_CREDENTIAL_KEY_FILE = path;
    if (value !== null) await writeFile(path, value);
    expect((await api.list()).managed).toBe(false);
    await expect(api.save(input)).rejects.toThrow();
  }
  process.env.X_TINKER_GIT_LOCAL_HOST = "github.com";
  process.env.X_TINKER_GIT_LOCAL_TOKEN = token;
  mockApi();
  const { id } = await api.save({ ...input, source: { kind: "env", alias: "LOCAL" } });
  expect(await api.check({ id })).toEqual({ status: "connected" });
});

test("a different master key cannot append to the vault or overwrite a token", async () => {
  const calls = mockApi();
  const originalKey = process.env.X_TINKER_CREDENTIAL_KEY!;
  const saved = await api.save(input);
  const before = await readFile(file(), "utf8");
  process.env.X_TINKER_CREDENTIAL_KEY = randomBytes(32).toString("hex");
  await expect(api.save({ ...input, ...saved })).rejects.toThrow();
  await expect(api.save(input)).rejects.toThrow();
  expect(await readFile(file(), "utf8")).toBe(before);
  expect(await api.list()).toMatchObject({ managed: false, managedKeyMismatch: true });
  expect(calls).toHaveLength(0);
  const external = await api.save({ ...input, source: { kind: "gh" } });
  await api.revoke(external);
  process.env.X_TINKER_CREDENTIAL_KEY = originalKey;
  expect(await api.list()).toMatchObject({ managed: true, managedKeyMismatch: false });
  expect(await api.check(saved)).toEqual({ status: "connected" });
  expect(calls[0].headers.get("Authorization")).toBe("Bearer " + token);
});

test("one unreadable older entry blocks new managed writes until explicitly removed", async () => {
  const old = await api.save(input);
  const newer = await api.save(input);
  const data = JSON.parse(await readFile(file(), "utf8"));
  data.entries[1].sealed = "";
  await writeFile(file(), JSON.stringify(data));
  expect((await api.list()).managedKeyMismatch).toBe(true);
  await expect(api.save({ ...input, ...newer })).rejects.toThrow();
  await api.revoke(old);
  expect((await api.list()).managed).toBe(true);
  expect((await api.save({ ...input, ...newer })).revision).toBe(2);
});
test("project creation rechecks a picked repository and preserves its ID through the first grant", async () => {
  for (const [provider, host] of [["gitlab", "git.example.org"], ["gitea", "forge.example.org"]] as const) {
    const path = "team/demo";
    const lab = provider === "gitlab";
    const entry = await api.save({ ...input, host, namespace: "team" });
    const row = lab ? { path_with_namespace: path } : { full_name: path };
    let repo = { ...row, id: 17, archived: false };
    globalThis.fetch = (async (url) => Response.json(
      String(url).endsWith("/user") ? { id: 1 } : String(url).includes("?") ? [repo] : repo,
    )) as typeof fetch;
    const [picked] = (await api.repositories({ ...entry, page: 1 })).items;
    const draft = {
      id: provider, name: provider, repo: { remote: picked.remote, projectPath: "" },
      selection: { ...entry, page: 1, repositoryId: picked.repositoryId },
    };
    repo.archived = true;
    await expect(caller.projects.create(draft)).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    repo.archived = false;
    repo.id = 18;
    await expect(caller.projects.create(draft)).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    repo.id = 17;
    const project = await caller.projects.create(draft);
    expect(project.repo.selectedRepository).toEqual({ provider, repositoryId: "17" });
    expect(JSON.stringify(project)).not.toContain(entry.id);
    await caller.appConfig.save(await caller.appConfig.get());
    expect((await caller.projects.get({ id: provider })).repo.selectedRepository).toEqual(project.repo.selectedRepository);
    expect((await api.list()).entries[0].projects).toHaveLength(0);
    const grant = { projectId: provider, path };
    const authorize = (repositoryId?: string) => api.save({
      ...entry, ...input, host, namespace: "team", projects: [{ ...grant, repositoryId }],
    });
    const beforeGrant = await api.list();
    await expect(authorize("16")).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(authorize()).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await api.list()).toEqual(beforeGrant);
    const changed = await authorize("17");
    await expect(caller.projects.create({ ...draft, id: "stale" })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    repo.id = 18;
    expect(await api.check({ ...changed, projectId: provider })).toEqual({ status: "repository_changed" });
    expect((await caller.projects.get({ id: provider })).repo.selectedRepository).toEqual(project.repo.selectedRepository);
    const selection = { ...changed, page: 1, repositoryId: "18" };
    await caller.projects.update({ id: provider, ciFix: "draft_pr" });
    await expect(caller.projects.update({ id: provider, selection: draft.selection, repo: draft.repo }))
      .rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    const rebound = await caller.projects.update({ id: provider, selection, repo: draft.repo, expectedRepo: project.repo });
    expect(rebound.repo.selectedRepository).toEqual({ provider, repositoryId: "18" });
    expect(rebound.ciFix).toBe("approve");
    expect(JSON.stringify(rebound)).not.toContain(entry.id);
    expect((await api.list()).entries[0].projects[0].valid).toBe(false);
    await expect(caller.projects.update({ id: provider, expectedRepo: project.repo, ciFix: "draft_pr" }))
      .rejects.toMatchObject({ code: "CONFLICT" });
    const moved = await caller.projects.update({ id: provider, repo: { remote: "https://" + host + "/team/new.git" } });
    expect(moved.repo.selectedRepository).toBeUndefined();
  }
});


test("inventory follows server expiry boundaries without changing grants or revision", async () => {
  const end = Date.UTC(2031, 0, 10);
  const week = 7 * 86400000;
  try {
    setSystemTime(end - week - 1);
    const { id } = await api.save({ ...input, expiresAt: new Date(end).toISOString() });
    const stored = await readFile(file(), "utf8");
    const inventory = await api.list();
    expect(inventory.entries[0].expiry).toBeNull();
    expect(inventory.nextExpiryCheckMs).toBe(1);
    setSystemTime(end - week);
    const warning = await api.list();
    expect(warning.entries[0].expiry).toBe("soon");
    expect(warning.nextExpiryCheckMs).toBe(week);
    setSystemTime(end);
    const expired = await api.list();
    expect(expired.entries[0].expiry).toBe("expired");
    expect(expired.nextExpiryCheckMs).toBeNull();
    expect(await readFile(file(), "utf8")).toBe(stored);
    expect((await api.check({ id })).status).toBe("expired");
  } finally {
    setSystemTime();
  }
});

test("restored credentials require approval tied to this restore before any forge access", async () => {
  const calls = mockApi();
  const original = { ...input, host: "git.example.org", namespace: "team" };
  const saved = await api.save(original);
  const before = await readFile(file(), "utf8");
  expect(await suspendRestoredCredentials()).toBe(1);
  const [entry] = (await api.list()).entries;
  expect(entry.restoreId).toBeTruthy();
  expect(entry.revision).toBe(2);
  await expect(api.check(saved)).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await api.check({ id: saved.id })).toEqual({ status: "restore_pending" });
  expect((await api.repositories({ id: saved.id, page: 1 })).status).toBe("restore_pending");
  expect(calls).toHaveLength(0);
  const edit = { ...original, id: saved.id, revision: entry.revision, source: { kind: "managed" as const } };
  await expect(api.save(edit)).rejects.toMatchObject({ code: "CONFLICT" });
  await writeFile(file(), before);
  await suspendRestoredCredentials();
  await expect(api.save({ ...edit, confirmRestore: entry.restoreId })).rejects.toMatchObject({ code: "CONFLICT" });
  const confirmRestore = (await api.list()).entries[0].restoreId;
  const active = await api.save({ ...edit, confirmRestore });
  await api.check(active);
  expect(calls[0].headers.get("PRIVATE-TOKEN")).toBe(token);
  expect((await api.list()).audit.map(a => a.action)).toContain("restore_confirmed");
  expect((await api.list()).entries[0].restoreId).toBeUndefined();
});

test("legacy readers see only confirmed credentials after migration and partial review", async () => {
  const first = await api.save(input);
  const second = await api.save({ ...input, name: "Second" });
  await suspendRestoredCredentials();
  const disk = async () => JSON.parse(await readFile(file(), "utf8"));
  const snapshot = await disk();
  expect(snapshot.entries).toEqual([]);
  expect(snapshot.suspended).toHaveLength(2);

  // Simulate an earlier restore with paused records still in the active array.
  const { suspended, ...legacy } = snapshot;
  await writeFile(file(), JSON.stringify({ ...legacy, entries: suspended }));
  const inventory = await api.list();
  expect((await disk()).entries).toEqual([]);
  expect(inventory.audit).toEqual(snapshot.audit);
  const review = inventory.entries.find(e => e.id === first.id)!;
  await api.save({ ...input, id: first.id, revision: review.revision,
    source: { kind: "managed" }, confirmRestore: review.restoreId });
  const partial = await disk();
  expect(partial.entries.map((e: { id: string }) => e.id)).toEqual([first.id]);
  expect(partial.suspended.map((e: { id: string }) => e.id)).toEqual([second.id]);
  await api.revoke({ id: second.id, revision: partial.suspended[0].revision });
  expect((await disk()).suspended).toBeUndefined();
  expect((await api.list()).entries).toHaveLength(1);
});

test("a malformed suspended entry is never promoted to active", async () => {
  await api.save(input);
  await suspendRestoredCredentials();
  const broken = JSON.parse(await readFile(file(), "utf8"));
  delete broken.suspended[0].restoreId;
  const raw = JSON.stringify(broken);
  await writeFile(file(), raw);
  await expect(api.list()).rejects.toThrow();
  await expect(api.save(input)).rejects.toThrow();
  expect(await readFile(file(), "utf8")).toBe(raw);
});

test("repository checks survive sibling and account checks, but not credential changes", async () => {
  const projects = ["a", "b"].map(projectId => ({ projectId, path: "owner/" + projectId }));
  for (const { projectId, path } of projects) {
    await caller.projects.create({ id: projectId, name: projectId, repo: { remote: "https://github.com/" + path, projectPath: "" } });
  }
  let invalid = false;
  globalThis.fetch = (async url => {
    if (invalid) return new Response(null, { status: 401 });
    if (String(url).endsWith("/user")) return Response.json({ id: 42 });
    const a = String(url).endsWith("/a");
    return Response.json({ id: a ? 1 : 2, full_name: a ? "owner/a" : "owner/b", permissions: { push: a, pull: true } });
  }) as typeof fetch;
  const { id } = await api.save({ ...input, projects });
  const read = async () => (await api.list()).entries[0];
  const results = async () => (await read()).projects.map(g => g.lastCheck?.status);
  await api.check({ id, projectId: "a" });
  await api.check({ id, projectId: "b" });
  await api.check({ id });
  expect(await results()).toEqual(["push", "pull"]);
  expect((await read()).accountCheck?.status).toBe("connected");
  invalid = true;
  await api.check({ id, projectId: "a" });
  expect(await results()).toEqual(["invalid", undefined]);
  expect((await read()).accountCheck?.status).toBe("invalid");
  invalid = false;
  await api.check({ id, projectId: "b" });
  expect(await results()).toEqual(["invalid", "pull"]);
  await api.save({ ...input, projects, id, revision: 1 });
  expect(await results()).toEqual([undefined, undefined]);
  expect((await read()).accountCheck).toBeUndefined();
  await api.check({ id, projectId: "a" });
  await suspendRestoredCredentials();
  expect(await results()).toEqual([undefined, undefined]);
  expect((await read()).accountCheck).toBeUndefined();
});

test("distinguishes account and repository failures and drops checks across account changes", async () => {
  const projects = ["one", "two"].map(projectId => ({ projectId, path: "org/" + projectId }));
  for (const { projectId, path } of projects) {
    await caller.projects.create({ id: projectId, name: projectId, repo: { remote: "https://github.com/" + path, projectPath: "" } });
  }
  const { id } = await api.save({ ...input, projects });
  const check = (projectId?: string) => api.check({ id, projectId });
  const read = async () => (await api.list()).entries[0];
  let account = 8, accountStatus = 200, repoStatus = 200;
  globalThis.fetch = (async url => {
    if (String(url).endsWith("/user")) return Response.json({ id: account }, { status: accountStatus });
    const first = String(url).endsWith("/one");
    return Response.json({ id: first ? 1 : 2, full_name: first ? "org/one" : "org/two", permissions: { push: true } },
      { status: repoStatus });
  }) as typeof fetch;
  await check("one");
  repoStatus = 403;
  expect(await check("two")).toEqual({ status: "denied" });
  expect((await read()).projects[0].lastCheck?.status).toBe("push");
  expect((await read()).accountCheck?.status).toBe("connected");
  accountStatus = 403;
  await check("two");
  expect((await read()).accountCheck?.status).toBe("denied");
  expect((await read()).projects[0].lastCheck).toBeUndefined();
  expect((await read()).projects[0].recheck).toBe("account");
  accountStatus = repoStatus = 200;
  await check("one");
  account++;
  await check("two");
  const changed = await read();
  expect(changed).not.toHaveProperty("accountId");
  expect(changed.projects[0].lastCheck).toBeUndefined();
  expect(changed.projects[0].recheck).toBe("identity");
  expect(changed.projects[1].lastCheck?.status).toBe("push");
  account = 0;
  await check("one");
  expect((await read()).accountCheck?.status).toBe("unavailable");
  expect((await read()).projects[1].lastCheck).toBeUndefined();
  account = 9;
  await check("one");
  repoStatus = 401;
  expect(await check("two")).toEqual({ status: "invalid" });
  expect((await read()).projects[0].lastCheck).toBeUndefined();
  expect((await read()).accountCheck?.status).toBe("invalid");
});
