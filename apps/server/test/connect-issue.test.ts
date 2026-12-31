import { test, expect } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDb, workItems } from "@xartifact/x-tinker-db";
import { updateConfig } from "@xartifact/x-tinker-shared";
import { dispatchWorkItem } from "../src/dispatch/index";
import { issueRevision } from "../src/dispatch/issue-revision";
import { reviewRepair } from "../src/dispatch/approval";
import { appRouter } from "../src/trpc/router";
import { getWorkItem } from "../src/work-items/store";

test("App Connect pins the checked GitHub default branch for ordinary Issues without creating a review", async () => {
  const root = await mkdtemp(join(tmpdir(), "connect-issue-"));
  const db = await createDb();
  const env = process.env, fetchOriginal = globalThis.fetch;
  const caller = appRouter.createCaller({});
  const projectId = "demo", path = "org/demo", remote = "https://github.com/" + path;
  const ref = "release/active", sha = "a".repeat(40);
  const binding = {
    namespaceId: "default", remote, provider: "node-a", instance: "tinker-a", resource: "repo",
    origin: "https://connect.example", harness: "codex" as const, publish: true,
  };
  const connection = "connection";
  const capability = "repository.repair", version = "1.0";
  let head = sha, repoId = 101, accountId = 88, branchCalls = 0;
  const submissions: Record<string, string>[] = [];
  const tokenEnv = "X_TINKER_CONNECT_TOKEN_TEST";
  try {
    process.env = {
      ...env, CONFIG_ROOT: root, X_TINKER_CREDENTIAL_KEY_FILE: "",
      X_TINKER_CREDENTIAL_KEY: randomBytes(32).toString("hex"),
      X_TINKER_CONNECT_TARGETS: JSON.stringify([{ ...binding, tokenEnv, projectId }]),
      [tokenEnv]: "node-secret", [tokenEnv + "_FILE"]: "",
    };
    globalThis.fetch = (async (input, init) => {
      const url = new URL(String(input)), headers = new Headers(init?.headers);
      expect(init?.redirect).toBe("error");
      if (url.origin === "https://api.github.com") {
        expect(headers.get("authorization")).toBe("Bearer github-secret");
        if (url.pathname === "/user") return Response.json({ id: accountId });
        if (url.pathname === "/repos/org/demo") return Response.json({
          id: repoId, full_name: path, default_branch: ref, permissions: { pull: true },
        });
        if (url.pathname === "/repos/org/demo/branches/release%2Factive") {
          branchCalls++;
          return Response.json({ name: ref, commit: { sha: head } });
        }
      }
      expect(url.origin).toBe(binding.origin);
      const { provider, origin } = binding;
      if (url.pathname === "/.well-known/x-artifact.json") return Response.json({
        application: "x-arbiter", instance: provider, protocols: [version], issuer: origin, api: origin + "/connect/v1",
      });
      expect(headers.get("authorization")).toBe("Bearer node-secret");
      const payload = JSON.parse(String(init?.body));
      if (url.pathname === "/connect/v1/repair/preflight") return Response.json({ ...payload, provider, allowed: true });
      if (url.pathname === "/connect/v1/invocations") {
        submissions.push(payload.input);
        return Response.json({ id: "inv-1", provider, capability, version, connection, revision: 1, status: "accepted" }, { status: 202 });
      }
      throw new Error("Unexpected request");
    }) as typeof fetch;
    await updateConfig(root, config => config.projects.push({
      id: projectId, name: projectId, repo: { remote, projectPath: "" }, executionMode: "connect",
      repairConnection: { ...binding, connection, capability, version },
    }));
    const [item] = await db.insert(workItems).values({
      projectId, source: "issue", status: "approved", title: "Issue", policy: "approve",
      branch: ref, url: remote + "/issues/17", remote, repositoryId: "101", idempotencyKey: "issue:101:17",
    }).returning();
    const dispatch = () => dispatchWorkItem(item.id, { env: process.env, callbackUrl: "https://unused.example" });
    const grant = async (name: string) => {
      const credential = await caller.credentials.save({
        host: "github.com", name, source: { kind: "managed", token: "github-secret" },
        projects: [{ projectId, path }], expiresAt: null,
      });
      await caller.credentials.check({ id: credential.id, projectId });
      return credential;
    };
    expect((await dispatch()).dispatched).toBe(false);
    const original = await grant("one");
    const second = await grant("two");
    expect((await dispatch()).dispatched).toBe(false);
    await caller.credentials.revoke(second);
    for (const invalid of [
      { commitSha: sha }, { url: remote + "/pull/17" }, { branch: "attacker" },
      { repositoryId: "other" }, { remote: "https://untrusted.invalid/org/demo" },
    ]) await expect(issueRevision({ ...item, ...invalid })).rejects.toThrow();
    accountId++;
    expect((await dispatch()).dispatched).toBe(false);
    accountId--;
    repoId++;
    expect((await dispatch()).dispatched).toBe(false);
    repoId--;
    expect(branchCalls).toBe(0);
    expect(submissions).toHaveLength(0);
    head = "invalid";
    expect((await dispatch()).dispatched).toBe(false);
    head = sha;
    expect(await issueRevision({ ...item, branch: null })).toBe(sha);
    const approved = await getWorkItem(item.id);
    expect(await dispatch()).toMatchObject({ dispatched: true, runId: "inv-1" });
    const run = await getWorkItem(item.id);
    expect(run).toMatchObject({ status: "running", commitSha: null, connectRun: { sourceSha: sha, approvalId: approved!.decisionVersion } });
    expect(submissions).toHaveLength(1);
    expect(submissions[0].revision).toBe(sha);
    expect(JSON.stringify(submissions)).not.toContain("github-secret");
    const check = {
      provider: binding.provider, resource: binding.resource, harness: binding.harness, connection, publish: true,
      workItemId: item.id, stage: "execute", invocationId: "inv-1", revision: sha,
      approvalId: approved!.decisionVersion, attemptId: submissions[0].attemptId,
    };
    expect((await reviewRepair(process.env, check)).allowed).toBe(true);
    head = "b".repeat(40);
    await expect(reviewRepair(process.env, check)).rejects.toThrow();
    await expect(reviewRepair(process.env, { ...check, revision: head })).rejects.toThrow();
    head = sha;
    await caller.credentials.revoke(original);
    await expect(reviewRepair(process.env, check)).rejects.toThrow();
    expect((await getWorkItem(item.id))!.commitSha).toBeNull();
  } finally {
    process.env = env;
    globalThis.fetch = fetchOriginal;
    await db.$client.close();
    await rm(root, { recursive: true, force: true });
  }
}, 15000);
