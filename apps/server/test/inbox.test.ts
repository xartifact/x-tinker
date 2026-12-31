import { claimDispatch, pendingDispatches, resetPendingAfterRestore } from "../src/work-items/store";
import { eq } from "drizzle-orm";
import { nativeRouter } from "../src/dispatch/worker";
import { runtimeBlocker } from "../src/runtime-events/repair";
import { recordRepositoryEvent, receiptBinding, recordVerifiedWebhook, verifiedRepositoryIds } from "../src/repository-events/store";
import { createDispatchRouter, signDispatchBody } from "../src/routes/dispatch";
import { beforeAll, afterAll, test, expect } from "bun:test";
import { createDb, events, fixes, repositoryEvents, workItems } from "@xartifact/x-tinker-db";
import { ciWorkItemKey, createErrorEvent } from "@xartifact/x-tinker-shared";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appRouter } from "../src/trpc/router";
import { recordEvent } from "../src/runtime-events/store";

let db: Awaited<ReturnType<typeof createDb>>;
let root: string;
const previous = process.env.CONFIG_ROOT;
const exitCode = process.exitCode;
const caller = appRouter.createCaller({});

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "inbox-"));
  process.env.CONFIG_ROOT = root;
  db = await createDb();
});
afterAll(async () => {
  if (previous === undefined) delete process.env.CONFIG_ROOT;
  else process.env.CONFIG_ROOT = previous;
  await db.$client.close();
  await rm(root, { recursive: true, force: true });
  if (process.exitCode === 99) process.exitCode = exitCode;
});

function errorEvent(projectId: string, line = 7) {
  return createErrorEvent({
    projectId,
    errorType: "TypeError",
    message: "bad value",
    stackTrace: "at handler (main.ts:7:1)",
    frames: [],
    severity: "medium",
    sourceContext: { filePath: "main.ts", line, before: [], lineContent: "", after: [] },
  });
}

test("three filtered cursors return all 211 records exactly once with tied timestamps", async () => {
  const projectId = "pages";
  const ids = Array.from({ length: 211 }, () => crypto.randomUUID());
  const time = new Date();
  await db.insert(events).values(
    ids.map((id) => ({
      id,
      projectId,
      errorType: "TypeError",
      message: "bad",
      stackTrace: "trace",
      sourceFile: "main.ts",
      sourceLine: "7",
      createdAt: time,
      rawEvent: { ...errorEvent(projectId), id },
    })),
  );
  await db.insert(repositoryEvents).values(
    ids.map((id) => ({
      id,
      projectId,
      connectionId: "conn",
      deliveryId: id,
      provider: "github" as const,
      receivedAt: time,
      kind: "issue" as const,
      details: {
        repositoryId: "101",
        repositoryName: "demo",
        nativeId: id,
        action: "opened",
        title: "test",
        url: "",
      },
    })),
  );
  await db.insert(workItems).values(
    ids.map((id) => ({
      id,
      projectId,
      idempotencyKey: id,
      title: "test",
      url: "",
      status: "received" as const,
      source: "issue" as const,
      policy: "approve" as const,
      updatedAt: time,
    })),
  );
  for (const kind of ["events", "repositoryEvents", "work"] as const) {
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const result = await caller[kind].page({ projectId, cursor, limit: 47 });
      seen.push(...result.items.map((item) => ("event" in item ? item.event.id : item.id)));
      cursor = result.nextCursor ?? undefined;
    } while (cursor && seen.length <= ids.length);
    expect(seen).toEqual([...ids].sort().reverse());
    expect(cursor).toBeUndefined();
  }
  for (const kind of ["repositoryEvents", "work"] as const) {
    const lastId = [...ids].sort()[0]!;
    const hit = await caller[kind].page({ projectId, search: lastId.toUpperCase(), limit: 1 });
    expect(hit.items.map(row => row.id)).toEqual([lastId]);
    expect(hit.nextCursor).toBeNull();
    expect((await caller[kind].page({ projectId, search: "%_" })).items).toEqual([]);
    expect((await caller[kind].page({ projectId: "other", search: lastId })).items).toEqual([]);
    const first = await caller[kind].page({ projectId, search: " TEST ", limit: 1 });
    const second = await caller[kind].page({ projectId, search: "test", limit: 1, cursor: first.nextCursor! });
    expect(second.items[0]?.id).toBe([...ids].sort().reverse()[1]);
    await expect(caller[kind].page({ search: "x".repeat(257) })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  }
  await expect(caller.events.page({ cursor: "bad" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  const event = errorEvent("dedup");
  await recordEvent(event);
  await recordEvent(event);
  expect(await caller.events.list({ projectId: "dedup" })).toHaveLength(1);
});

test("runtime repair checks the displayed receipt after cleanup and event ID reuse", async () => {
  const projectId = "receipt-test";
  await caller.projects.create({ id: projectId, name: projectId, repo: { projectPath: "", remote: "" } });
  const event = errorEvent(projectId);
  await recordEvent(event);
  const { id } = event;
  const [{ receipt }] = (await caller.events.page({ projectId, grouped: true })).items;
  const input = { id, expected: { projectId, receipt } };
  expect(await caller.events.repair(input)).toBeNull();
  await db.delete(events).where(eq(events.id, id));
  await expect(caller.events.repair(input)).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(caller.events.createRepair(input)).rejects.toMatchObject({ code: "NOT_FOUND" });
  await recordEvent({ ...event, message: "replacement" });
  await expect(caller.events.repair(input)).rejects.toMatchObject({ code: "CONFLICT" });
  await expect(caller.events.createRepair(input)).rejects.toMatchObject({ code: "CONFLICT" });
  const [next] = (await caller.events.page({ projectId })).items;
  await expect(caller.events.createRepair({ id, expected: { projectId: "other", receipt: next.receipt } }))
    .rejects.toMatchObject({ code: "CONFLICT" });
  expect(await caller.events.repair({ id })).toBeNull();
  const fresh = { id, expected: { projectId, receipt: next.receipt } };
  const item = await caller.events.createRepair(fresh);
  expect((await caller.events.repair(fresh))?.id).toBe(item.id);
  expect((await caller.events.createRepair(fresh)).id).toBe(item.id);
});

test("fingerprints include project, type and frame, and expand all raw occurrences", async () => {
  const first = { ...errorEvent("groups"), timestamp: "2026-02-01T10:00:00Z" };
  const last = { ...first, id: crypto.randomUUID(), message: "second", timestamp: "2026-02-03T10:00:00Z" };
  for (const row of [
    first,
    last,
    errorEvent("groups", 8),
    errorEvent("isolated"),
    { ...errorEvent("groups"), errorType: "Other" },
  ])
    await recordEvent(row);
  const groups = await caller.events.page({ grouped: true, projectId: "groups" });
  expect(groups.items).toHaveLength(3);
  expect(groups.items.find((r) => r.group?.count === 2)?.group).toEqual({
    count: 2,
    first: "2026-02-01T10:00:00.000Z",
    last: "2026-02-03T10:00:00.000Z",
  });
  const raw = await caller.events.page({ groupEventId: first.id });
  expect(raw.items.map((r) => r.event.id).sort()).toEqual([last.id, first.id].sort());
  const page = await caller.events.page({ grouped: true, projectId: "groups", limit: 1 });
  const rest = await caller.events.page({ grouped: true, projectId: "groups", cursor: page.nextCursor! });
  expect(rest.items).toHaveLength(2);
  expect(rest.items.every((r) => r.event.id !== page.items[0].event.id)).toBe(true);
});

test("runtime repairs match the full subgroup and pin a verified project repository", async () => {
  const key = "X_TINKER_WEBHOOK_CONNECTIONS";
  const before = process.env[key];
  const origin = "https://lab.example.org";
  const remote = origin + "/company/team/service.git";
  const projectId = "nested";
  const project = await caller.projects.create({ id: projectId, name: "Nested", repo: { projectPath: "", remote } });
  const repair = async (owner: string) => {
    const event = { ...errorEvent(projectId), repository: {
      owner, name: "service", branch: "main", commitSha: "a".repeat(40), repositoryId: "999",
    }};
    await recordEvent(event);
    return caller.events.createRepair({ id: event.id });
  };
  const bind = (...ids: string[]) => {
    process.env[key] = JSON.stringify([{ id: "lab", provider: "gitlab", instanceUrl: origin,
      secretEnv: "XT_TEST_SECRET", repositories: ids.map(repositoryId => ({ repositoryId, projectId })) }]);
  };
  const receipt = (repositoryId: string, url = remote) => recordVerifiedWebhook({
    connectionId: "lab", repositoryId, deliveryId: crypto.randomUUID(), eventName: "Push Hook",
    binding: receiptBinding("gitlab", origin, projectId, url),
  });
  const oldSecret = process.env.XT_TEST_SECRET;
  try {
    process.env.XT_TEST_SECRET = "test";
    bind("17");
    const standalone = await repair("company/team");
    expect(standalone.repositoryId).toBeNull();
    expect(await runtimeBlocker(standalone, project)).toBeNull();
    expect(await runtimeBlocker(await repair("team"), project)).toContain("does not match");
    await receipt("17", origin + "/other/team/service.git");
    expect((await repair("company/team")).repositoryId).toBeNull();
    const router = nativeRouter();
    const pair = await caller.workers.pair({ name: "runtime" });
    const { secret } = await (await router.request("/pair", {
      method: "POST", headers: { Authorization: "Bearer " + pair.code },
    })).json() as { secret: string };
    const poll = async (body: object) => (await router.request("/poll", {
      method: "POST", headers: { Authorization: "Bearer " + secret, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })).json() as Promise<{ job: { id: string; repositoryId: string; provider: string } | null }>;
    await poll({ action: "heartbeat", agents: ["codex"] });
    await caller.projects.update({ id: projectId, executionMode: "worker", worker: { id: pair.id, agent: "codex" } });
    expect((await caller.work.approve({ id: standalone.id })).status).toBe("running");
    await receipt("17");
    expect(await poll({ action: "claim" })).toEqual({ job: null });
    expect((await caller.work.get({ id: standalone.id })).status).toBe("failed");
    const retry = await caller.work.retry({ id: standalone.id });
    expect(retry?.repositoryId).toBe("gitlab|" + origin + "|17");
    const { job } = await poll({ action: "claim" });
    expect(job).toMatchObject({ repositoryId: "17", provider: "gitlab" });
    const pinned = await repair("company/team");
    expect(pinned.repositoryId).toBe("gitlab|" + origin + "|17");
    expect(await runtimeBlocker(pinned, project)).toBeNull();
    bind("17", "18");
    await receipt("18");
    expect(await poll({ action: "progress", phase: "preparing", id: job!.id })).toEqual({ cancel: true });
    await poll({ action: "failure", id: job!.id, reason: "cancelled" });
    expect(await runtimeBlocker(await repair("company/team"), project)).toContain("multiple");
    const picked = { provider: "gitlab" as const, repositoryId: "18" };
    expect([...await verifiedRepositoryIds(db, projectId, remote, picked)]).toEqual(["gitlab|" + origin + "|18"]);
    bind("18");
    await expect(caller.work.retry({ id: standalone.id })).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await runtimeBlocker(pinned, project)).toContain("changed");
    expect((await caller.events.createRepair({ id: pinned.sourceEventId! })).repositoryId).toBe(pinned.repositoryId);
  } finally {
    if (before === undefined) delete process.env[key]; else process.env[key] = before;
    if (oldSecret === undefined) delete process.env.XT_TEST_SECRET; else process.env.XT_TEST_SECRET = oldSecret;
  }
});

test("runtime repairs require approval and a matching version, and resolve signed results by source", async () => {
  const keys = ["X_TINKER_ARBITER_TOKEN", "X_TINKER_DISPATCH_SECRET", "X_TINKER_WEBHOOK_CONNECTIONS", "XT_TEST_SECRET"];
  const original = keys.map(key => process.env[key]);
  const secret = "local-test-secret";
  process.env.X_TINKER_ARBITER_TOKEN = "local-test-token";
  process.env.X_TINKER_DISPATCH_SECRET = secret;
  let calls = 0;
  const revisions: string[] = [];
  const identities = new Map<string, object>();
  const node = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname === "/v1/dispatch/capabilities")
        return Response.json({ nodeId: "test", dispatchVersion: 1, features: ["node-binding","durable-idempotency","attempt-lookup","run-lookup"] });
      const payload = await request.json() as { commitSha: string; workItemId: string; attemptId: string };
      identities.set("runtime-" + (calls + 1), { nodeId: "test", workItemId: payload.workItemId, attemptId: payload.attemptId });
      revisions.push(payload.commitSha);
      return Response.json({ nodeId: "test", runId: "runtime-" + ++calls });
    },
  });
  const callback = createDispatchRouter();
  const settle = async (payload: { runId: string; [key: string]: unknown }) => {
    const body = JSON.stringify({ ...identities.get(payload.runId), ...payload });
    const result = await callback.request("/callback", {
      method: "POST",
      body,
      headers: { "X-XTinker-Signature-256": signDispatchBody(body, secret) },
    });
    return (await result.json()).status;
  };
  try {
    await caller.projects.create({
      id: "service",
      name: "Service",
      repo: { projectPath: "", remote: "git@github.com:org/service.git" },
      arbiterUrl: node.url.href,
      harness: "pi",
      runRoot: "/tmp/runs",
      ciFix: "draft_pr",
    });
    const repo = { owner: "org", name: "service", branch: "main", commitSha: "Ab".repeat(20) };
    for (const repository of [
      undefined, { ...repo, name: "wrong" }, { ...repo, commitSha: "short" },
      ...["HEAD", "release/.hidden", "branch.lock", "release.lock/main", "a//b"].map(branch => ({ ...repo, branch })),
    ]) {
      const event = { ...errorEvent("service"), repository };
      await recordEvent(event);
      const item = await caller.events.createRepair({ id: event.id });
      const approval = await caller.work.approve({ id: item.id });
      expect(approval.status).toBe("approved");
      expect(approval.error).toBeTruthy();
      expect(calls).toBe(0);
    }
    const event = { ...errorEvent("service"), repository: repo };
    await recordEvent(event);
    const [item, duplicate] = await Promise.all([1, 2].map(() => caller.events.createRepair({ id: event.id })));
    expect(duplicate.id).toBe(item.id);
    expect(item.commitSha).toBe(repo.commitSha.toLowerCase());
    const [originalEvent] = await db.select().from(events).where(eq(events.id, event.id));
    expect(originalEvent.rawEvent.repository?.commitSha).toBe(repo.commitSha);
    expect(item).toMatchObject({ source: "runtime", status: "received", sourceEventId: event.id });
    await expect(caller.work.dispatch({ id: item.id })).rejects.toMatchObject({ code: "CONFLICT" });
    expect(calls).toBe(0);
    await caller.work.approve({ id: item.id });
    expect(calls).toBe(1);
    expect(await settle({ runId: "runtime-1", error: "failed verification local-test-token " + secret })).toBe("settled");
    expect(await caller.events.repair({ id: event.id })).toMatchObject({
      status: "failed",
      error: "failed verification [redacted] [redacted]",
    });
    await caller.work.retry({ id: item.id });
    expect(revisions).toEqual(["ab".repeat(20), "ab".repeat(20)]);
    const result = { runId: "runtime-2", prUrl: "https://github.com/org/service/pull/1", commitSha: "d".repeat(40) };
    expect(await settle(result)).toBe("settled");
    expect(await settle(result)).toBe("duplicate");
    expect(await caller.events.repair({ id: event.id })).toMatchObject({
      id: item.id,
      status: "pr_open",
      prUrl: result.prUrl,
      resultSha: result.commitSha,
    });
    expect((await caller.events.createRepair({ id: event.id })).id).toBe(item.id);
    const log = await caller.work.history({ id: item.id });
    expect(log.map((entry) => entry.action)).toEqual([
      "created",
      "approved",
      "dispatch",
      "accepted",
      "result",
      "retry",
      "accepted",
      "result",
    ]);
    expect(log[1].actor).toBe("admin");
    expect(log[4]).toMatchObject({ actor: "callback", reason: "run_failed" });
    expect(JSON.stringify(log)).not.toMatch(/failed verification|local-test|example.org|bad value/);
    const rejected = { ...event, id: crypto.randomUUID() };
    await recordEvent(rejected);
    const other = await caller.events.createRepair({ id: rejected.id });
    await caller.work.reject({ id: other.id });
    expect((await caller.work.history({ id: other.id })).at(-1)).toMatchObject({
      actor: "admin",
      action: "rejected",
      beforeStatus: "received",
      afterStatus: "rejected",
    });

    // A signed receipt arriving between creation and approval also binds remote attempts.
    const early = { ...event, id: crypto.randomUUID() };
    await recordEvent(early);
    const unbound = await caller.events.createRepair({ id: early.id });
    expect(unbound.repositoryId).toBeNull();
    process.env.XT_TEST_SECRET = "test";
    const bind = (...ids: string[]) => {
      process.env.X_TINKER_WEBHOOK_CONNECTIONS = JSON.stringify([{
        id: "late", provider: "github", secretEnv: "XT_TEST_SECRET",
        repositories: ids.map(repositoryId => ({ repositoryId, projectId: "service" })),
      }]);
    };
    const receive = (repositoryId: string) => recordVerifiedWebhook({
      connectionId: "late", repositoryId, deliveryId: crypto.randomUUID(), eventName: "push",
      binding: receiptBinding("github", "https://github.com", "service", "git@github.com:org/service.git"),
    });
    bind("17");
    await receive("17");
    const run = await caller.work.approve({ id: unbound.id });
    expect(run).toMatchObject({ status: "running", repositoryId: "17", dispatchRunId: "runtime-3" });
    expect(await settle({ runId: "runtime-3", error: "verification failed" })).toBe("settled");
    const reviewed = await caller.work.get({ id: unbound.id });
    bind("17", "18");
    await receive("18");
    // Even if the binding changes after preflight, the transaction must fail closed.
    const target = { node: node.url.href, attemptId: crypto.randomUUID(), repository: reviewed.remote };
    expect(await claimDispatch(reviewed, true, target)).toBeNull();
    await expect(caller.work.retry({ id: unbound.id })).rejects.toThrow("multiple");
    bind("18");
    expect(await claimDispatch(reviewed, true, target)).toBeNull();
    await expect(caller.work.retry({ id: unbound.id })).rejects.toThrow("changed");
    expect(calls).toBe(3);
    expect(await caller.work.get({ id: unbound.id })).toMatchObject({ status: "failed", repositoryId: "17" });
    bind("17");
    expect(await caller.work.retry({ id: unbound.id })).toMatchObject({ repositoryId: "17", dispatchRunId: "runtime-4" });
    expect(await settle({ runId: "runtime-4", error: "verification failed" })).toBe("settled");
  } finally {
    await node.stop(true);
    for (const [i, key] of keys.entries()) {
      if (original[i] === undefined) delete process.env[key];
      else process.env[key] = original[i];
    }
  }
});

test("retention is opt-in, protects linked records and keeps delivery deduplication", async () => {
  const projectId = "retention";
  await caller.projects.create({ id: projectId, name: "Cleanup", repo: { projectPath: "", remote: "" } });
  const linked = errorEvent(projectId);
  const legacy = errorEvent(projectId);
  const expired = errorEvent(projectId);
  const old = new Date(Date.now() - 40 * 86_400_000);
  for (const event of [linked, legacy, expired]) {
    await recordEvent(event);
    await db.update(events).set({ createdAt: old }).where(eq(events.id, event.id));
  }
  await caller.events.createRepair({ id: linked.id });
  await db.insert(fixes).values({ eventId: legacy.id, status: "verified" });
  const repo = {
    projectId,
    connectionId: "retention",
    deliveryId: "old",
    provider: "github" as const,
    kind: "issue" as const,
    receivedAt: old,
    details: {
      repositoryId: "300",
      number: 1,
      nativeId: "1",
      repositoryName: "org/demo",
      title: "old",
      action: "opened",
      url: "",
    },
  };
  await db
    .insert(repositoryEvents)
    .values([repo, { ...repo, deliveryId: "linked", details: { ...repo.details, number: 2 } }]);
  await db.insert(workItems).values({
    projectId,
    source: "issue",
    status: "received",
    idempotencyKey: "issue:300:2",
    title: "keep",
    url: "",
    policy: "approve",
  });
  expect((await caller.retention.preview()).cutoff).toBeNull();
  await expect(caller.retention.purge({ confirm: true, cutoff: old.toISOString() })).rejects.toMatchObject({
    code: "PRECONDITION_FAILED",
  });
  await caller.appConfig.updateSettings({ server: { port: 3200, retentionDays: 30 } });
  const preview = await caller.retention.preview();
  expect(preview).toMatchObject({ runtime: 1, repository: 1 });
  expect(await caller.events.get({ id: expired.id })).toBeTruthy();
  await expect(caller.retention.purge({ confirm: true, cutoff: new Date().toISOString() })).rejects.toMatchObject({
    code: "BAD_REQUEST",
  });
  const request = { confirm: true as const, cutoff: preview.cutoff! };
  const guarded = { ...request, expected: preview };
  await caller.appConfig.updateSettings({ server: { retentionDays: 10 } });
  await expect(caller.retention.purge(guarded)).rejects.toMatchObject({ code: "CONFLICT" });
  await caller.appConfig.updateSettings({ server: { retentionDays: 30 } });
  await db.update(workItems).set({ status: "rejected" }).where(eq(workItems.idempotencyKey, "issue:300:2"));
  await expect(caller.retention.purge(guarded)).rejects.toMatchObject({ code: "CONFLICT" });
  await db.update(workItems).set({ status: "received" }).where(eq(workItems.idempotencyKey, "issue:300:2"));
  await expect(caller.retention.purge({ ...request, expected: { ...preview, runtime: 0 } }))
    .rejects.toMatchObject({ code: "CONFLICT" });
  expect(await caller.events.get({ id: expired.id })).toBeTruthy();
  expect(await caller.retention.purge(guarded)).toEqual(preview);
  await expect(caller.retention.purge(guarded)).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await caller.retention.purge(request)).toMatchObject({ runtime: 0, repository: 0 });
  expect(await caller.events.get({ id: expired.id })).toBeNull();
  expect(await caller.events.get({ id: linked.id })).toBeTruthy();
  expect((await caller.events.list({ projectId })).find((r) => r.event.id === legacy.id)?.fix?.status).toBe(
    "verified",
  );
  expect((await caller.repositoryEvents.list({ projectId }))[0].details.number).toBe(2);
  expect((await recordRepositoryEvent(repo, "issues", async () => "unexpected")).inserted).toBe(false);
});

test("retention scopes live issue, PR and published CI history to the original forge", async () => {
  await caller.appConfig.updateSettings({ server: { port: 3200, retentionDays: 30 } });
  const receivedAt = new Date(Date.now() - 45 * 86400000);
  const resultSha = "d".repeat(40);
  for (const provider of ["gitlab", "gitea"] as const) {
    const projectId = "retention-" + provider;
    const prPath = provider === "gitlab" ? "/-/merge_requests/5" : "/pulls/5";
    const base = "https://one.example.org/team/repo";
    const repositoryId = provider + "|https://one.example.org|300";
    await db.insert(workItems).values({
      projectId, repositoryId, resultSha, prUrl: base + prPath,
      source: "issue", status: "pr_open", idempotencyKey: "issue:" + repositoryId + ":2",
      title: "keep", url: base + "/issues/2", policy: "approve",
    });
    for (const host of ["one", "two"]) {
      for (const kind of ["issue", "change_request", "ci_run"] as const) {
        const path = kind === "issue" ? "/issues/2" : kind === "change_request" ? prPath : "/runs/1";
        await db.insert(repositoryEvents).values({
          projectId, provider, kind, receivedAt, connectionId: projectId + host, deliveryId: kind,
          details: {
            repositoryId: "300", number: 2, nativeId: "12", repositoryName: "team/repo",
            title: "test", action: kind === "change_request" ? "closed" : "updated", url: base.replace("one.", host + ".") + path,
            commitSha: kind === "ci_run" ? resultSha : undefined,
          },
        });
      }
    }
    const tagRun = (deliveryId: string) => db.insert(repositoryEvents).values({
      projectId, provider, kind: "ci_run", receivedAt, connectionId: projectId + "one", deliveryId,
      details: {
        repositoryId: "300", nativeId: "13", repositoryName: "team/repo", tag: "release",
        title: "Pipeline", action: "completed", url: base + "/-/pipelines/13", commitSha: resultSha,
      },
    });
    if (provider === "gitlab") await tagRun("tag-open");
    const purge = async () => {
      const { cutoff } = await caller.retention.preview();
      await caller.retention.purge({ cutoff: cutoff!, confirm: true });
      return caller.repositoryEvents.list({ projectId });
    };
    const retained = await purge();
    expect(retained).toHaveLength(3);
    expect(retained.every((row) => row.details.url.startsWith(base))).toBe(true);
    await db.update(workItems).set({ status: "pr_closed" }).where(eq(workItems.projectId, projectId));
    if (provider === "gitlab") await tagRun("tag-closed");
    const closed = await purge();
    expect(closed.map((row) => row.kind).sort()).toEqual(["change_request", "ci_run"]);
    await db.update(workItems).set({ status: "merged" }).where(eq(workItems.projectId, projectId));
    expect(await purge()).toHaveLength(0);
  }
});

test("offline restore returns only startup dispatches to review and audits once", async () => {
  const common = {
    projectId: "restore", title: "Restore", url: "", status: "approved" as const,
    policy: "approve" as const, source: "issue" as const, dispatchPending: true,
  };
  const [issue, ci, manual, active, completed] = await db.insert(workItems).values([
    { ...common, idempotencyKey: "restore-issue", approvalRule: {
      label: "fix", authorId: "123", workerId: crypto.randomUUID(), agent: "codex",
    } },
    { ...common, idempotencyKey: "restore-ci", source: "ci_run", policy: "draft_pr" },
    { ...common, idempotencyKey: "restore-manual", dispatchPending: false },
    { ...common, idempotencyKey: "restore-running", status: "running", dispatchRunId: "run" },
    { ...common, idempotencyKey: "restore-done", status: "merged", dispatchPending: false },
  ]).returning();
  const pending = await pendingDispatches();
  expect(pending).toContainEqual({ id: issue.id });
  expect(pending).toContainEqual({ id: ci.id });
  expect(await resetPendingAfterRestore()).toBe(2);
  expect(await resetPendingAfterRestore()).toBe(0);
  expect(await pendingDispatches()).toEqual([]);
  for (const { id } of [issue, ci]) {
    expect(await caller.work.get({ id })).toMatchObject({
      status: "received", dispatchPending: false, approvalRule: null,
    });
    const history = await caller.work.history({ id });
    expect(history).toHaveLength(2);
    expect(history[1]).toMatchObject({ actor: "system", action: "returned", reason: "snapshot_restore" });
  }
  for (const { id, status } of [manual, active, completed]) {
    expect((await caller.work.get({ id })).status).toBe(status);
    expect(await caller.work.history({ id })).toHaveLength(1);
  }
});

test("runtime search filters before pagination and ranking, using only the latest repair", async () => {
  const first = { ...errorEvent("find"), message: "Unique 10%_value" };
  const second = { ...errorEvent("find"), message: "Unique 1000value" };
  const third = errorEvent("find", 11);
  for (const row of [first, second, third]) await recordEvent(row);
  await db.insert(fixes).values([
    { eventId: first.id, status: "failed", createdAt: new Date(1) },
    { eventId: first.id, status: "verified", createdAt: new Date(2) },
    { eventId: second.id, status: "failed", createdAt: new Date(3) },
  ]);
  await caller.projects.create({ id: "find", name: "Checkout Console", repo: { projectPath: "", remote: "" } });
  const named = await caller.events.page({ search: "CHECKOUT console" });
  expect(named.items.map(i => i.event.projectId)).toEqual(["find", "find", "find"]);
  const other = await caller.events.page({ projectId: "isolated", search: "Checkout Console" });
  expect(other.items).toHaveLength(0);
  const scope = { projectId: "find", limit: 1 };
  const literal = await caller.events.page({ ...scope, search: " 10%_VaLuE " });
  expect(literal.items.map(i => i.event.id)).toEqual([first.id]);
  expect(literal.nextCursor).toBeNull();
  const hit = await caller.events.page({ ...scope, search: "main.ts:7", repairStatus: "failed" });
  expect(hit.items.map(i => i.event.id)).toEqual([second.id]);
  expect(hit.nextCursor).toBeNull();
  const noFix = await caller.events.page({ ...scope, repairStatus: "unrecorded" });
  expect(noFix.items.map(i => i.event.id)).toEqual([third.id]);
  expect(noFix.nextCursor).toBeNull();
  const group = await caller.events.page({ ...scope, search: "UNIQUE", grouped: true });
  expect(group.items[0].group?.count).toBe(2);
  const detail = await caller.events.page({ ...scope, groupEventId: first.id, repairStatus: "verified" });
  expect(detail.items[0].event.id).toBe(first.id);
  expect(detail.items[0].fix?.status).toBe("verified");
  const result = await caller.events.page({ ...scope, search: "main.ts:7" });
  expect(result.nextCursor).toBeTruthy();
  const rest = await caller.events.page({ ...scope, search: "main.ts:7", cursor: result.nextCursor! });
  expect([result.items[0].event.id, rest.items[0].event.id].sort()).toEqual([first.id, second.id].sort());
  expect(rest.nextCursor).toBeNull();
});

test("repository work links are scoped to the forge, project and exact workflow", async () => {
  const projectId = "links";
  const repositoryId = "gitlab|https://one.example.org|501";
  const sha = "c".repeat(40);
  const common = { projectId, repositoryId, status: "received" as const, title: "build", url: "", policy: "approve" as const };
  const [issue, ci, review] = await db.insert(workItems).values([
    { ...common, source: "issue", idempotencyKey: "issue:" + repositoryId + ":4" },
    { ...common, source: "ci_run", branch: "main", commitSha: sha,
      idempotencyKey: ciWorkItemKey(repositoryId, "build", sha, "12", "main") },
    { ...common, source: "issue", idempotencyKey: "review:" + repositoryId + ":90" },
  ]).returning();
  const details = { nativeId: "90", number: 4, repositoryId: "501", repositoryName: "team/repo",
    url: "https://one.example.org/team/repo/-/issues/4", action: "opened", title: "build" };
  const base = { projectId, provider: "gitlab" as const, connectionId: "links", kind: "issue" as const, details };
  const run = { ...base, kind: "ci_run" as const, details: { ...details, workflowId: "12", commitSha: sha, branch: "main" } };
  const deliveries = await db.insert(repositoryEvents).values([
    { ...base, deliveryId: "issue" },
    { ...base, deliveryId: "host", details: { ...details, url: details.url.replace("one.", "two.") } },
    { ...base, deliveryId: "project", projectId: "another-project" },
    { ...run, deliveryId: "ci" },
    { ...run, deliveryId: "branch", details: { ...run.details, branch: "dev" } },
    { ...run, deliveryId: "foreign", details: { ...run.details, headRepositoryId: "502" } },
    { ...base, deliveryId: "review", kind: "change_request", details: { ...details, action: "changes_requested" } },
  ]).returning();
  const first = await caller.repositoryEvents.page({ projectId, limit: 3 });
  const second = await caller.repositoryEvents.page({ projectId, limit: 3, cursor: first.nextCursor! });
  const linked = new Map([...first.items, ...second.items].map(row => [row.id, row.workItem]));
  expect(linked.size).toBe(6);
  expect(linked.get(deliveries[0]!.id)).toEqual({ id: issue!.id, status: "received" });
  expect(linked.get(deliveries[1]!.id)).toBeNull();
  expect((await caller.repositoryEvents.get({ id: deliveries[2]!.id }))?.workItem).toBeNull();
  expect(linked.get(deliveries[3]!.id)?.id).toBe(ci!.id);
  expect(linked.get(deliveries[4]!.id)).toBeNull();
  expect(linked.get(deliveries[5]!.id)).toBeNull();
  expect(linked.get(deliveries[6]!.id)?.id).toBe(review!.id);
});

test("PR lifecycle links distinguish publishers from follow-up reviews and skip ambiguous matches", async () => {
  const projectId = "published-links";
  const prUrl = "https://github.com/team/repo/pull/15";
  const details = { nativeId: "12", repositoryId: "881", repositoryName: "team/repo",
    url: prUrl, action: "merged", title: "Fix", number: 15 };
  const [event] = await db.insert(repositoryEvents).values({
    projectId, provider: "github", connectionId: "publisher", deliveryId: "merged", kind: "change_request", details,
  }).returning();
  const link = async () => (await caller.repositoryEvents.get({ id: event!.id }))?.workItem;
  const common = { projectId, prUrl, repositoryId: "881", source: "issue" as const, title: "fix", url: "",
    policy: "approve" as const, status: "merged" as const };
  await db.insert(workItems).values([
    { ...common, idempotencyKey: "review:881:12" },
    { ...common, idempotencyKey: "other-project:881", projectId: "other" },
    { ...common, idempotencyKey: "other-repo:881", repositoryId: "882" },
    { ...common, idempotencyKey: "other-remote:881", repositoryId: null, remote: "https://github.com/team/wrong" },
  ]);
  expect(await link()).toBeNull();
  const [publisher] = await db.insert(workItems).values({
    ...common, idempotencyKey: "publisher:881", repositoryId: null, remote: "https://github.com/team/repo.git",
    source: "runtime",
  }).returning();
  expect(await link()).toEqual({ id: publisher!.id, status: "merged" });
  await db.insert(workItems).values({ ...common, idempotencyKey: "second-publisher:881" });
  expect(await link()).toBeNull();
});

test("concurrent approval and rejection cannot both decide the same version", async () => {
  const [row] = await db.insert(workItems).values({
    projectId: "concurrent-approval", source: "issue", status: "received", policy: "approve",
    title: "Review this change", url: "", idempotencyKey: "concurrent-approval",
  }).returning();
  const { id, decisionVersion: version } = await caller.work.get({ id: row!.id });
  const results = await Promise.allSettled([
    caller.work.reject({ id, version }), caller.work.approve({ id, version }),
  ]);
  expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
  expect(results.find(r => r.status === "rejected")).toMatchObject({ reason: { code: "CONFLICT" } });
});

test("project overview totals include closed work and match project-scoped queue filters", async () => {
  const projectId = "overview-counts";
  expect(await caller.projects.overview({ id: projectId })).toEqual({
    runtime: 0, repository: 0, work: 0, workByStatus: [],
  });
  const states = ["received", "received", "approved", "running", "failed", "pr_open", "merged", "rejected"] as const;
  const base = { projectId, source: "issue" as const, title: "counts", url: "", policy: "approve" as const };
  await db.insert(workItems).values([
    ...states.map((status, index) => ({ ...base, status, idempotencyKey: "overview-" + index })),
    { ...base, status: "received", projectId: "other", idempotencyKey: "overview-other" },
  ]);
  const overview = await caller.projects.overview({ id: projectId });
  expect(overview.work).toBe(states.length);
  expect(overview.workByStatus).toHaveLength(new Set(states).size);
  for (const { status, total } of overview.workByStatus) {
    expect((await caller.work.page({ projectId, status })).items).toHaveLength(total);
  }
});

test("work search distinguishes exact forge references and preserves scope and pagination", async () => {
  const projectId = "reference-search";
  const inputs = [
    [9, "https://host/team/repo/pull/90"],
    [90, "https://host/team/repo/pulls/9/?tab=files"],
    [91, "https://host/group/team/repo/-/merge_requests/9#changes"],
    [92, "https://host/team/repo/pull/92?return=/pull/9"],
  ] as const;
  await db.insert(workItems).values(inputs.map(([number, prUrl]) => ({
    projectId, idempotencyKey: "issue:reference:" + number, title: "Ticket #" + number,
    url: "", prUrl, source: "issue" as const, status: "received" as const, policy: "approve" as const,
  })));
  const scope = { projectId, search: "#9", limit: 1 };
  const first = await caller.work.page(scope);
  expect(first.nextCursor).toBeTruthy();
  const second = await caller.work.page({ ...scope, cursor: first.nextCursor! });
  expect(second.nextCursor).toBeNull();
  expect([...first.items, ...second.items].map(row => row.title).sort()).toEqual(["Ticket #9", "Ticket #90"]);
  expect((await caller.work.page({ ...scope, search: "!9" })).items.map(i => i.title)).toEqual(["Ticket #91"]);
  expect((await caller.work.page({ ...scope, search: "Ticket #92" })).items).toHaveLength(1);
  expect((await caller.work.page({ ...scope, status: "approved" })).items).toHaveLength(0);
  expect((await caller.work.page({ ...scope, projectId: "missing-project" })).items).toHaveLength(0);
});

test("repository reference search separates GitLab merge requests and ignores longer numbers", async () => {
  const projectId = "event-references";
  const base = { projectId, provider: "gitlab" as const, connectionId: "search", kind: "issue" as const };
  const details = { number: 9, title: "Example", repositoryId: "17", repositoryName: "team/repo",
    nativeId: "78", action: "opened", url: "" };
  await db.insert(repositoryEvents).values([
    { ...base, deliveryId: "issue9", details },
    { ...base, deliveryId: "issue90", details: { ...details, number: 90 } },
    { ...base, deliveryId: "mr9", kind: "change_request", details },
    { ...base, deliveryId: "pr9", kind: "change_request", provider: "github", details },
  ]);
  const find = async (search: string) => (await caller.repositoryEvents.page({ projectId, search }))
    .items.map(row => row.provider + row.kind).sort();
  expect(await find("#9")).toEqual(["githubchange_request", "gitlabissue"]);
  expect(await find("!9")).toEqual(["gitlabchange_request"]);
  expect(await find("!90")).toEqual([]);
});

test("history pages read backwards within one work item even when new operations arrive", async () => {
  const [item, sibling] = await db.insert(workItems).values(["first", "other"].map(key => ({
    projectId: "paged-history", idempotencyKey: "history:" + key, title: key, url: "",
    status: "received" as const, source: "issue" as const, policy: "approve" as const,
  }))).returning();
  const id = item.id;
  for (let i = 0; i < 12; i++) {
    await db.update(workItems).set({ status: i % 2 ? "received" : "approved" }).where(eq(workItems.id, id));
  }
  const all = await caller.work.history({ id });
  expect(all).toHaveLength(13);
  const first = await caller.work.historyPage({ id });
  expect(first.items).toHaveLength(10);
  expect(first.nextCursor).toBe(first.items.at(-1)!.id);
  await db.update(workItems).set({ status: "approved" }).where(eq(workItems.id, id));
  const second = await caller.work.historyPage({ id, cursor: first.nextCursor! });
  expect(second.nextCursor).toBeNull();
  expect([...first.items, ...second.items]).toEqual([...all].reverse());
  const other = await caller.work.historyPage({ id: sibling.id, cursor: first.nextCursor! });
  expect(other.items.map(row => row.workItemId)).toEqual([sibling.id]);
  for (const invalid of [{ cursor: 0 }, { cursor: 1.5 }, { limit: 101 }]) {
    await expect(caller.work.historyPage({ id, ...invalid })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  }
});

test("namespaces isolate projects, grouped errors, repository and work pages across atomic moves", async () => {
  const space = await caller.namespaces.create({ name: "Personal" });
  const namespaceId = space.id;
  const id = "namespace-project";
  const repo = { remote: "", projectPath: "" };
  await expect(caller.namespaces.create({ name: " personal " })).rejects.toMatchObject({ code: "CONFLICT" });
  await caller.projects.create({ id, name: "Private project", repo, namespaceId });
  await expect(caller.projects.create({ id: "no-space", name: "Bad", repo, namespaceId: "missing" }))
    .rejects.toMatchObject({ code: "NOT_FOUND" });
  await recordEvent(errorEvent(id));
  const [work] = await db.insert(workItems).values({ projectId: id, idempotencyKey: "namespace-case",
    title: "Example", url: "", status: "received", source: "issue", policy: "approve" }).returning();
  await db.insert(repositoryEvents).values({ connectionId: "scope", deliveryId: "scope", projectId: id,
    provider: "github", kind: "issue", details: { action: "opened", title: "Example", url: "", nativeId: "3",
    repositoryId: "2", repositoryName: "test/repo" } });
  expect((await caller.projects.list({ namespaceId })).map(p => p.id)).toEqual([id]);
  const scope = { namespaceId };
  const groupEventId = (await caller.events.page(scope)).items[0]!.event.id;
  const repoId = (await caller.repositoryEvents.page(scope)).items[0]!.id;
  expect((await caller.events.get({ ...scope, id: groupEventId }))?.projectId).toBe(id);
  expect((await caller.repositoryEvents.get({ ...scope, id: repoId }))?.projectId).toBe(id);
  expect((await caller.projects.get({ ...scope, id })).id).toBe(id);
  expect((await caller.events.page({ ...scope, groupEventId, search: "no such frame" })).groupUnavailable).toBeUndefined();
  expect((await caller.events.page({ ...scope, groupEventId })).items).toHaveLength(1);
  await expect(caller.work.page({ ...scope, unbound: true })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  expect((await caller.events.page({ ...scope, grouped: true })).items).toHaveLength(1);
  expect((await caller.repositoryEvents.page(scope)).items).toHaveLength(1);
  expect((await caller.work.page(scope)).items.map(i => i.id)).toEqual([work.id]);
  expect((await caller.work.page({ ...scope, projectId: "other" })).items).toHaveLength(0);
  await expect(caller.work.get({ id: work.id, namespaceId: "default" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(caller.namespaces.edit({ id: namespaceId, expectedName: space.name, name: null }))
    .rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  await expect(caller.namespaces.move({ ids: [id, "missing"], from: namespaceId, to: "default" }))
    .rejects.toMatchObject({ code: "CONFLICT" });
  const renamed = await caller.projects.update({ ...scope, id, name: "My project" });
  expect(renamed.namespaceId).toBe(namespaceId);
  expect((await caller.projects.overview({ ...scope, id })).work).toBe(1);
  const beforeMove = await caller.work.get({ ...scope, id: work.id });
  const action = { ...scope, id: work.id, version: beforeMove.decisionVersion };
  await caller.namespaces.move({ ids: [id], from: namespaceId, to: "default" });
  for (const decision of ["approve", "reject", "dispatch", "retry"] as const) {
    await expect(caller.work[decision](action)).rejects.toMatchObject({ code: "NOT_FOUND" });
  }
  expect(await caller.work.get({ id: work.id })).toEqual(beforeMove);
  await expect(caller.projects.update({ ...scope, id, name: "Stale" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(caller.projects.update({ ...scope, id, repo: { remote: "https://example.org/stale/repo" } })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(caller.projects.delete({ ...scope, id })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(caller.projects.overview({ ...scope, id })).rejects.toMatchObject({ code: "NOT_FOUND" });
  const moved = await caller.projects.get({ id, namespaceId: "default" });
  expect(moved.name).toBe(renamed.name);
  expect(moved.repo).toEqual(renamed.repo);
  expect(moved.namespaceId).toBeUndefined();
  await expect(caller.work.bind(action)).rejects.toMatchObject({ code: "BAD_REQUEST" });
  expect(await caller.events.get({ ...scope, id: groupEventId })).toBeNull();
  expect(await caller.repositoryEvents.get({ ...scope, id: repoId })).toBeNull();
  expect((await caller.events.page({ ...scope, groupEventId })).groupUnavailable).toBe(true);
  await expect(caller.events.createRepair({ ...scope, id: groupEventId })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(caller.projects.get({ ...scope, id })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(caller.work.history({ ...scope, id: work.id })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(caller.work.historyPage({ ...scope, id: work.id })).rejects.toMatchObject({ code: "NOT_FOUND" });
  for (const kind of ["events", "repositoryEvents", "work"] as const) {
    expect((await caller[kind].page(scope)).items).toHaveLength(0);
    expect((await caller[kind].page({ projectId: id, namespaceId: "default" })).items).toHaveLength(1);
  }
  const current = { ...action, namespaceId: "default" };
  expect((await caller.work.approve(current)).status).toBe("approved");
  await expect(caller.work.reject(current)).rejects.toMatchObject({ code: "CONFLICT" });
  const approved = await caller.work.get(current);
  expect((await caller.work.reject({ ...current, version: approved.decisionVersion })).status).toBe("rejected");
  await caller.namespaces.edit({ id: namespaceId, expectedName: space.name, name: null });
  await expect(caller.work.approve(action)).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(caller.work.page(scope)).rejects.toMatchObject({ code: "NOT_FOUND" });
});
