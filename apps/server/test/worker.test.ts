import { claimDispatch, recordDispatchBlocker } from "../src/work-items/store";
import { test, expect } from "bun:test";
import { updateConfig } from "@xartifact/x-tinker-shared";
import { createDb, workItems } from "@xartifact/x-tinker-db";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appRouter } from "../src/trpc/router";
import { dispatchBlocker } from "../src/dispatch";
import { matchesSelection } from "../src/repository-events/repository-scope";
import { policyReport } from "../../../packages/cli/src/native-worker";
import { nativeRouter } from "../src/dispatch/worker";
import { applyIssueEvent } from "../src/work-items/store";

test("single-use pairing, native dispatch, replay, permission boundaries and revocation", async () => {
  const saved = process.env.CONFIG_ROOT;
  const root = await mkdtemp(join(tmpdir(), "worker-"));
  process.env.CONFIG_ROOT = root;
  const db = await createDb();
  try {
    const api = appRouter.createCaller({});
    const router = nativeRouter();
    const post = (secret: string, body?: unknown) =>
      router.request(body ? "/poll" : "/pair", {
        method: "POST",
        headers: { Authorization: "Bearer " + secret, "Content-Type": "application/json" },
        body: body ? JSON.stringify(body) : undefined,
      });
    const expired = await api.workers.pair({ name: "expired" });
    await db.$client.query("update workers set seen=now()-interval '11 minutes' where id=$1", [expired.id]);
    expect(await api.workers.discard({ id: expired.id })).toBe(false);
    expect((await post(expired.code)).status).toBe(401);
    const unused = await api.workers.pair({ name: "unused" });
    const pending = await api.workers.pending();
    expect(pending).toEqual([{ id: unused.id, name: "unused", expiresAt: expect.any(Date) }]);
    expect(await api.workers.revoke({ id: unused.id })).toBe(false);
    expect(await api.workers.discard({ id: unused.id })).toBe(true);
    expect(await api.workers.discard({ id: unused.id })).toBe(false);
    expect((await post(unused.code)).status).toBe(401);
    const race = await api.workers.pair({ name: "race" });
    const [registration, discarded] = await Promise.all([post(race.code), api.workers.discard({ id: race.id })]);
    expect(registration.status).toBe(discarded ? 401 : 200);
    if (!discarded) expect(await api.workers.revoke({ id: race.id })).toBe(true);
    const pair = await api.workers.pair({ name: "node" });
    const { secret } = (await (await post(pair.code)).json()) as { secret: string };
    expect((await post(pair.code)).status).toBe(401);
    expect(await api.workers.pending()).toEqual([]);
    expect(await api.workers.discard({ id: pair.id })).toBe(false);
    const call = async (body: unknown) => (await (await post(secret, body)).json()) as any;
    await call({ action: "heartbeat", agents: ["codex"] });
    expect((await api.workers.list())[0]).toMatchObject({ agents: ["codex"], online: true });
    await db.$client.query("update workers set seen=now()-interval '2 minutes' where id=$1", [pair.id]);
    expect((await api.workers.list())[0].online).toBe(false);
    await call({ action: "heartbeat", agents: ["codex"] });
    const remote = "https://github.com/test/repo.git";
    await api.projects.create({
      id: "app",
      name: "App",
      repo: { remote, projectPath: "" },
      executionMode: "worker",
      worker: { id: pair.id, agent: "codex" },
    });
    const binding = { executionMode: "worker" as const, worker: { id: pair.id, agent: "codex" as const } };
    const save = { id: "app", ...binding, expectedExecution: binding };
    await expect(api.projects.update({ ...save, worker: { id: pair.id, agent: "pi" } }))
      .rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    await expect(api.projects.update({ ...save, worker: { ...binding.worker, id: crypto.randomUUID() } }))
      .rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    await expect(api.projects.update({ ...save, expectedExecution: { ...binding, worker: { ...binding.worker, agent: "pi" } } }))
      .rejects.toMatchObject({ code: "CONFLICT" });
    await call({ action: "heartbeat", agents: [], pauseReason: "worker_storage_low" });
    await expect(api.projects.update(save)).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    await call({ action: "heartbeat", agents: ["codex"] });
    await db.$client.query("update workers set seen=now()-interval '2 minutes' where id=$1", [pair.id]);
    expect((await api.projects.update(save)).worker).toEqual(binding.worker);
    await call({ action: "heartbeat", agents: ["codex"] });
    await db.transaction((tx) =>
      applyIssueEvent(tx, {
        projectId: "app",
        repositoryId: "33",
        number: 1,
        action: "opened",
        title: "Fix",
        url: "https://github.com/test/repo/issues/1",
        defaultBranch: "main",
        remote,
      }),
    );
    const [{ id }] = await db.select().from(workItems);
    // Two approved snapshots of the same Issue while the agent is unavailable.
    for (const pauseReason of ["worker_recovery_pending", "worker_invalid_limit", "worker_storage_unknown", "worker_storage_low"]) {
      expect(await call({ action: "heartbeat", agents: [], pauseReason })).toEqual({ ok: true });
      expect((await api.workers.list())[0]).toMatchObject({ agents: [], pauseReason });
    }
    for (const bad of [{ agents: ["codex"], pauseReason: "worker_storage_low" }, { agents: [], pauseReason: "untrusted" }])
      expect((await post(secret, { action: "heartbeat", ...bad })).status).toBe(400);
    expect(await call({ action: "claim" })).toEqual({ job: null });
    const original = await api.work.approve({ id });
    expect(original.status).toBe("approved");
    expect((await api.work.get({ id })).error).toBe("worker_storage_low");
    await call({ action: "heartbeat", agents: [] });
    expect((await api.workers.list())[0].pauseReason).toBeNull();
    await db.transaction((tx) => applyIssueEvent(tx, {
      projectId: "app", repositoryId: "33", number: 1, action: "edited", title: "Fix",
      url: "https://github.com/test/repo/issues/1", defaultBranch: "main", remote, body: "Revised scope",
    }));
    const revisedApproval = await api.work.approve({ id });
    expect(revisedApproval.status).toBe("approved");
    await call({ action: "heartbeat", agents: ["codex"] });
    // A preflight started before the edit must not claim or annotate the new approval.
    await recordDispatchBlocker(original, "old preflight");
    expect(await claimDispatch(original, false)).toBeNull();
    await expect(api.work.dispatch({ id, version: original.decisionVersion })).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await api.workers.history({ id })).toEqual([]);
    expect(await api.work.get({ id })).toEqual(revisedApproval);
    const scoped = () => api.workers.list({ id: "app", namespaceId: "default" });
    expect((await scoped())[0].policy?.codex).toBe("unknown");
    await call({ action: "heartbeat", agents: ["codex"], policies: [] });
    expect((await scoped())[0].policy?.codex).toBe("mismatch");
    await expect(api.projects.update(save)).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    await expect(api.work.dispatch({ id, version: revisedApproval.decisionVersion })).rejects.toThrow("worker_policy_mismatch");
    expect(await api.workers.history({ id })).toEqual([]);
    const report = async () => {
      const policies = await policyReport(root, secret, ["codex", "pi"]);
      expect(JSON.stringify(policies)).not.toContain(remote);
      await call({ action: "heartbeat", agents: ["codex", "pi"], policies });
    };
    await report();
    expect((await scoped())[0].policy?.codex).toBe("invalid");
    await Bun.write(join(root, "projects.json"), JSON.stringify({ app: { remote, agents: ["codex"], verify: "bun test" } }));
    await report();
    const ready = (await scoped())[0];
    expect(ready.policy).toEqual({ codex: "matched", pi: "mismatch" });
    expect(ready).not.toHaveProperty("digest");
    expect(ready).not.toHaveProperty("policyKeys");
    await api.projects.update({ id: "app", verifyCommand: "other" });
    expect((await scoped())[0].policy?.codex).toBe("mismatch");
    await api.projects.update({ id: "app", verifyCommand: "" });
    const item = await api.work.dispatch({ id, version: (await api.work.get({ id })).decisionVersion });
    expect(item.status).toBe("running");
    const queuedAttempt = async () => (await api.workers.history({ id }))[0];
    const initial = await queuedAttempt();
    expect(initial).toMatchObject({ phase: "queued", queueReason: null, progressStale: false });
    await db.$client.query("update workers set seen=now()-interval '2 minutes' where id=$1", [pair.id]);
    expect((await queuedAttempt()).queueReason).toBe("worker_offline");
    for (const pauseReason of ["worker_recovery_pending", "worker_storage_low", "worker_invalid_limit", "worker_storage_unknown"]) {
      await call({ action: "heartbeat", agents: [], pauseReason });
      expect((await queuedAttempt()).queueReason).toBe(pauseReason);
      expect(await call({ action: "claim" })).toEqual({ job: null });
    }
    await call({ action: "heartbeat", agents: ["pi"] });
    expect((await queuedAttempt()).queueReason).toBe("agent_unavailable");
    await call({ action: "heartbeat", agents: ["codex"] });
    expect(await queuedAttempt()).toEqual(initial);
    expect(await call({ action: "claim", agents: [] })).toEqual({ job: null });
    expect(await call({ action: "claim", agents: ["pi"] })).toEqual({ job: null });
    expect((await api.work.get({ id })).dispatchRunId).toBe(item.dispatchRunId);
    const result = await Promise.all([
      call({ action: "claim", agents: ["codex"] }),
      call({ action: "claim" }),
    ]);
    expect(result.filter((x) => x.job)).toHaveLength(1);
    const { job } = result.find((x) => x.job);
    expect(job.id).toBe(item.dispatchRunId);
    expect(job.repositoryId).toBe("33");
    expect(job.prompt).toContain("Issue: Fix");
    const second = await api.workers.pair({ name: "other" });
    const other = (await (await post(second.code)).json()) as { secret: string };
    expect((await post(other.secret, { action: "failure", id: job.id, reason: "agent" })).status).toBe(409);
    const base = "b".repeat(40);
    expect(await call({ action: "progress", phase: "editing", id: job.id, base })).toEqual({ cancel: false });
    const [editingAttempt] = await api.workers.history({ id });
    const space = await api.namespaces.create({ name: "Private jobs" });
    await api.namespaces.move({ ids: ["app"], from: "default", to: space.id });
    const oldRun = { id: job.id, namespaceId: "default" };
    await expect(api.workers.history({ id, namespaceId: "default" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(api.workers.stop(oldRun)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(api.workers.resume(oldRun)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(api.workers.reconcile({ ...oldRun, confirmed: true })).rejects.toMatchObject({ code: "NOT_FOUND" });
    const movedRun = { id: job.id, namespaceId: space.id };
    expect(await api.workers.stop({ ...movedRun, expectedPhase: "queued" })).toBe(false);
    expect((await api.workers.history({ id, namespaceId: space.id }))[0].log).toEqual(editingAttempt.log);
    expect(await api.workers.stop({ ...movedRun, expectedPhase: "editing" })).toBe(true);
    await api.namespaces.move({ ids: ["app"], from: space.id, to: "default" });
    expect(await api.workers.stop({ id: job.id })).toBe(true);
    const [stopping] = await api.workers.history({ id });
    expect(stopping.updated).toEqual(editingAttempt.updated);
    expect(stopping.log).toEqual([...editingAttempt.log, expect.stringMatching(/Z admin requested stop$/)]);
    expect((await call({ action: "progress", phase: "editing", id: job.id })).cancel).toBe(true);
    await call({ action: "failure", id: job.id, reason: "cancelled" });
    expect((await api.work.get({ id })).status).toBe("failed");
    const firstFailure = await api.work.get({ id });
    await api.work.retry({ id, version: firstFailure.decisionVersion });
    const request = { action: "claim", claimId: crypto.randomUUID() };
    const again = (await call(request)).job;
    const attempt = async () => (await api.workers.history({ id }))[0];
    expect(await attempt()).toMatchObject({
      claimPending: true, queueReason: null, claimBlocker: null, workerOnline: true,
    });
    expect(JSON.stringify(await attempt())).not.toContain(request.claimId);
    await db.$client.query("update workers set seen=now()-interval '2 minutes' where id=$1", [pair.id]);
    expect(await attempt()).toMatchObject({ workerOnline: false, claimBlocker: "worker_offline" });
    await call({ action: "heartbeat", agents: [], pauseReason: "worker_storage_low" });
    expect(await call(request)).toEqual({ job: null });
    expect(await attempt()).toMatchObject({ workerOnline: true, claimBlocker: "worker_storage_low" });
    await call({ action: "heartbeat", agents: ["pi"] });
    expect(await call(request)).toEqual({ job: null });
    expect(await attempt()).toMatchObject({ claimPending: true, claimBlocker: "agent_unavailable" });
    await call({ action: "heartbeat", agents: ["codex"] });
    expect((await call({ ...request, claimId: crypto.randomUUID() })).job).toBeNull();
    expect((await call({ ...request, agents: [] })).job).toBeNull();
    const checking = { action: "progress", phase: "preparing", id: again.id, checkingClaimId: request.claimId };
    expect(await call({ ...checking, checkingClaimId: crypto.randomUUID() })).toHaveProperty("error");
    expect(await call({ ...checking, phase: "editing", base })).toHaveProperty("error");
    expect(await call(checking)).toEqual({ cancel: false });
    expect(await attempt()).toMatchObject({ claimPending: true, claimBlocker: null });
    expect((await call(request)).job).toEqual(again);
    expect(await call({ action: "progress", phase: "preparing", id: again.id })).toEqual({ cancel: false });
    expect(await call(checking)).toEqual({ cancel: false });
    expect(await call(request)).toEqual({ job: null, consumed: true });
    expect(await attempt()).toMatchObject({ claimPending: false, claimBlocker: null });
    await call({ action: "failure", id: again.id, reason: "agent" });
    const latest = await api.work.get({ id });
    expect(latest.status).toBe("failed");
    expect(latest.decisionVersion).not.toBe(firstFailure.decisionVersion);
    await expect(api.work.retry({ id, version: firstFailure.decisionVersion })).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await api.workers.history({ id })).toHaveLength(2);
    expect(await api.work.get({ id })).toEqual(latest);
    await api.work.retry({ id, version: latest.decisionVersion });
    expect(await call(request)).toEqual({ job: null, consumed: true });
    const next = (await call({ action: "claim" })).job;
    expect(next.id).not.toBe(job.id);
    await call({ action: "failure", id: job.id, reason: "agent" });
    expect((await api.work.get({ id })).status).toBe("running");
    const success = {
      action: "success",
      id: next.id,
      prUrl: "https://github.com/test/repo/pull/2",
      commitSha: "a".repeat(40),
    };
    const recovery = { action: "progress", phase: "publishing", id: next.id, recoverySha: success.commitSha };
    expect((await post(secret, recovery)).status).toBe(409);
    const progress = (phase: string, base?: string) => call({ action: "progress", id: next.id, phase, base });
    expect((await post(secret, success)).status).toBe(409);
    expect(await progress("editing")).toHaveProperty("error");
    const updated = "c".repeat(40);
    expect(await progress("preparing", updated)).toEqual({ cancel: false });
    expect(await progress("editing", base)).toHaveProperty("error");
    await progress("waiting");
    await progress("verifying");
    expect(await progress("publishing")).toHaveProperty("error");
    expect((await post(secret, success)).status).toBe(409);
    // A control request is not proof that the Worker has received it.
    await db.$client.query("update worker_runs set updated=now()-interval '2 minutes' where id=$1", [next.id]);
    const latestRun = async () => (await api.workers.history({ id }))[0];
    const offline = await latestRun();
    expect(offline).toMatchObject({ progressStale: true, workerOnline: true });
    await db.$client.query("update workers set seen=now()-interval '2 minutes' where id=$1", [pair.id]);
    expect(await latestRun()).toMatchObject({ progressStale: true, workerOnline: false });
    await call({ action: "heartbeat", agents: ["codex"] });
    expect(await latestRun()).toMatchObject({ progressStale: true, workerOnline: true, updated: offline.updated });
    expect(await api.workers.resume({ id: next.id, namespaceId: "default", expectedPhase: "editing" })).toBe(false);
    expect(await api.workers.resume({ id: next.id, namespaceId: "default", expectedPhase: "waiting" })).toBe(true);
    expect(await api.workers.resume({ id: next.id })).toBe(false);
    expect((await latestRun()).updated).toEqual(offline.updated);
    await progress("preparing");
    expect(await progress("waiting", base)).toHaveProperty("error");
    expect((await latestRun()).updated).toEqual(offline.updated);
    const beforeHeartbeat = Date.now();
    expect(await progress("waiting")).toHaveProperty("resume", true);
    const resumed = await latestRun();
    expect(resumed.phase).toBe("resuming");
    expect(resumed.progressStale).toBe(false);
    expect(resumed.updated.getTime()).toBeGreaterThanOrEqual(beforeHeartbeat);
    expect(await api.workers.reconcile({ id: next.id, confirmed: true })).toBe(false);
    await progress("publishing");
    await progress("editing");
    const [active, , stoppedAttempt] = await api.workers.history({ id });
    expect(active.log.slice(-3).map(line => line.split("Z ")[1])).toEqual([
      "waiting", "admin confirmed publication", "publishing",
    ]);
    expect(stoppedAttempt.log).toEqual(stopping.log);
    expect((await api.workers.history({ id })).map((run) => [run.base, run.phase])).toEqual([
      [updated, "publishing"], [null, "failed"], [base, "failed"],
    ]);
    expect((await post(secret, { ...success, prUrl: "https://github.com/evil/repo/pull/2" })).status).toBe(
      409,
    );
    for (const suffix of ["pulls/2", "-/merge_requests/2"]) {
      expect((await post(secret, { ...success, prUrl: "https://github.com/test/repo/" + suffix })).status).toBe(409);
      expect((await api.work.get({ id })).status).toBe("running");
    }
    expect(next.provider).toBe("github");
    // An already authorized push may have succeeded before a project change.
    await api.projects.update({ id: "app", executionMode: "off" });
    expect(await progress("publishing")).toEqual({ cancel: false });
    // A close during publication changes failure handling only. Preserve actual delivery.
    await db.transaction((tx) => applyIssueEvent(tx, {
      projectId: "app", repositoryId: "33", number: 1, action: "closed", title: "Fix",
      url: "https://github.com/test/repo/issues/1", defaultBranch: "main", remote,
    }));
    expect((await call(success)).settled).toBe(true);
    expect((await api.work.get({ id })).status).toBe("pr_open");
    expect(await call(success)).toEqual({ settled: true });
    expect(await call(recovery)).toEqual({ settled: true, commitSha: success.commitSha, prUrl: success.prUrl });
    expect((await post(secret, { ...recovery, recoverySha: "b".repeat(40) })).status).toBe(409);
    expect((await post(secret, { ...recovery, id: again.id })).status).toBe(409);
    expect((await post(secret, { ...success, prUrl: "https://github.com/test/repo/pull/3" })).status).toBe(409);
    expect((await post(secret, { ...success, commitSha: "d".repeat(40) })).status).toBe(409);
    expect((await post(secret, { ...success, id: again.id })).status).toBe(409);
    expect(await api.workers.history({ id })).toMatchObject([
      { id: next.id, base: updated, resultSha: success.commitSha, prUrl: success.prUrl, failureReason: null },
      { id: again.id, failureReason: "agent" },
      { id: job.id, base, resultSha: null, failureReason: "cancelled" },
    ]);
    const restore = () => api.projects.update({
      id: "app", executionMode: "worker", repo: { remote }, verifyCommand: "",
      worker: { id: pair.id, agent: "codex" },
    });
    await restore();
    // The project can be rebound to a replacement without the remote URL changing.
    const teaRemote = "https://tea.example.org/team/demo.git";
    await api.projects.create({
      id: "tea", name: "Tea", repo: { remote: teaRemote, projectPath: "" },
      executionMode: "worker", worker: { id: pair.id, agent: "codex" },
    });
    const selectTea = (repositoryId: string) => updateConfig(root, (config) => {
      config.projects.find((p) => p.id === "tea")!.repo.selectedRepository = { provider: "gitea", repositoryId };
    });
    const teaIssue = async (number: number) => {
      const url = "https://tea.example.org/team/demo/issues/" + number;
      await db.transaction((tx) => applyIssueEvent(tx, {
        projectId: "tea", repositoryId: "gitea|https://tea.example.org|7", number,
        action: "opened", title: "Manual", url, defaultBranch: "main", remote: teaRemote,
      }));
      const item = (await db.select().from(workItems)).find((row) => row.url === url)!;
      return api.work.approve({ id: item.id });
    };
    await selectTea("8");
    const blocked = await teaIssue(1);
    expect(blocked.status).toBe("approved");
    expect(await api.workers.history({ id: blocked.id })).toEqual([]);
    await selectTea("7");
    await api.work.dispatch({ id: blocked.id });
    await selectTea("8");
    expect(await call({ action: "claim" })).toEqual({ job: null });
    expect(await api.workers.history({ id: blocked.id })).toMatchObject([
      { phase: "failed", failureReason: "configuration" },
    ]);
    await expect(api.work.retry({ id: blocked.id })).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await api.workers.history({ id: blocked.id })).toHaveLength(1);
    await selectTea("7");
    const revokedClaim = { action: "claim", claimId: crypto.randomUUID() };
    const rebound = await teaIssue(3);
    expect((await call(revokedClaim)).job.itemId).toBe(rebound.id);
    await selectTea("8");
    expect(await call(revokedClaim)).toEqual({ job: null, consumed: true });
    expect((await api.work.get({ id: rebound.id })).status).toBe("failed");
    await selectTea("7");
    const cancelledClaim = { action: "claim", claimId: crypto.randomUUID() };
    const stopped = await teaIssue(4);
    const lost = (await call(cancelledClaim)).job;
    await api.workers.stop({ id: lost.id });
    expect(await call(cancelledClaim)).toEqual({ job: null, consumed: true });
    expect(await api.work.get({ id: stopped.id })).toMatchObject({ status: "failed", error: "cancelled" });
    const editing = await teaIssue(2);
    const teaJob = (await call({ action: "claim" })).job;
    expect(teaJob).toMatchObject({ itemId: editing.id, repositoryId: "7", provider: "gitea" });
    await call({ action: "progress", id: teaJob.id, phase: "editing", base });
    await selectTea("8");
    expect(await call({ action: "progress", id: teaJob.id, phase: "publishing", base })).toEqual({ cancel: true });
    await call({ action: "failure", id: teaJob.id, reason: "cancelled" });

    for (const [index, change] of ([
      { executionMode: "off" },
      { repo: { remote: "https://github.com/test/other" } },
      { verifyCommand: "make test" },
      { worker: { id: second.id, agent: "codex" } },
      { worker: { id: pair.id, agent: "pi" } },
      { verifyCommand: "make changed" },
      { executionMode: "off" },
    ] as const).entries()) {
      const number = index + 10;
      const url = "https://github.com/test/repo/issues/" + number;
      await db.transaction((tx) => applyIssueEvent(tx, {
        projectId: "app", repositoryId: "33", number, action: "opened", title: "Manual", url,
        defaultBranch: "main", remote,
      }));
      const item = (await db.select().from(workItems)).find((row) => row.url === url)!;
      await api.work.approve({ id: item.id });
      const claimed = (await call({ action: "claim" })).job;
      const tick = (phase: string) => call({ action: "progress", phase, id: claimed.id, base });
      if (index === 2) {
        expect(await tick("waiting")).toEqual({ cancel: false });
        expect(await api.workers.resume({ id: claimed.id })).toBe(true);
      }
      const phase = ["editing", "publishing", "waiting", "publishing", "publishing", "verifying", "preparing"][index];
      if (phase === "verifying") expect(await tick("editing")).toEqual({ cancel: false });
      await api.projects.update({ id: "app", ...change });
      expect(await tick(phase)).toEqual({ cancel: true });
      await restore();
      expect(await tick("publishing")).toEqual({ cancel: true });
      expect((await post(secret, { ...success, id: claimed.id })).status).toBe(409);
      await call({ action: "failure", id: claimed.id, reason: "cancelled" });
      expect((await api.work.get({ id: item.id })).status).toBe("failed");
    }
    await db.transaction((tx) =>
      applyIssueEvent(tx, {
        projectId: "app",
        repositoryId: "33",
        number: 2,
        action: "opened",
        title: "Inspect stale run",
        url: "https://github.com/test/repo/issues/2",
        defaultBranch: "main",
        remote,
      }),
    );
    const otherItem = (await db.select().from(workItems)).find((w) => w.status === "received")!;
    await api.work.approve({ id: otherItem.id });
    const edit = (body: string, action = "edited") => db.transaction((tx) => applyIssueEvent(tx, {
      projectId: "app", repositoryId: "33", number: 2, action, title: "Inspect stale run",
      url: "https://github.com/test/repo/issues/2", body, defaultBranch: "main", remote,
    }));
    await edit("Check the updated scope");
    expect(await call({ action: "claim" })).toEqual({ job: null });
    const revised = await api.work.get({ id: otherItem.id });
    expect(revised).toMatchObject({ status: "received", dispatchRunId: null, approvalRule: null, error: null });
    expect(await api.workers.history({ id: otherItem.id })).toMatchObject([
      { phase: "failed", failureReason: "cancelled" },
    ]);
    await api.work.approve({ id: otherItem.id, version: revised.decisionVersion });
    await edit("Check the updated scope");
    const get = () => api.work.get({ id: otherItem.id });
    const approve = async () => {
      const current = await get();
      await api.work.approve({ id: otherItem.id, version: current.decisionVersion });
      return (await call({ action: "claim" })).job;
    };
    const first = (await call({ action: "claim" })).job;
    expect(first.prompt).toContain("Check the updated scope");
    await call({ action: "failure", id: first.id, reason: "verify" });
    await edit("Different scope");
    expect(await get()).toMatchObject({ status: "received", dispatchRunId: null, error: null });
    await expect(api.work.retry({ id: otherItem.id })).rejects.toMatchObject({ code: "CONFLICT" });
    const secondAttempt = await approve();
    await edit("Revised during execution");
    expect((await get()).status).toBe("running");
    await call({ action: "failure", id: secondAttempt.id, reason: "agent" });
    expect((await get()).status).toBe("received");
    const third = await approve();
    await edit("Revised during execution", "closed");
    await edit("Edited while closed");
    await call({ action: "failure", id: third.id, reason: "cancelled" });
    expect((await get()).status).toBe("rejected");
    await edit("Open again", "reopened");
    const fourth = await approve();
    await call({ action: "failure", id: fourth.id, reason: "verify" });
    await edit("Open again", "closed");
    expect((await get()).status).toBe("rejected");
    await expect(api.work.retry({ id: otherItem.id })).rejects.toMatchObject({ code: "CONFLICT" });
    await edit("Latest", "reopened");
    const stale = await approve();
    expect(await call({ action: "progress", id: stale.id, phase: "waiting", base })).toEqual({ cancel: false });
    await edit("Latest", "closed");
    await edit("Reopened before reconciliation", "reopened");
    expect((await get()).status).toBe("running");
    expect(await api.workers.reconcile({ id: stale.id, confirmed: true })).toBe(false);
    await selectTea("7");
    const queued = await teaIssue(5);
    expect((await api.workers.history({ id: queued.id }))[0].queueReason).toBe("worker_busy");
    expect((await api.workers.history({ id: otherItem.id }))[0].queueReason).toBeNull();
    const beforeStop = Date.now();
    expect(await api.workers.stop({ id: queued.dispatchRunId! })).toBe(true);
    await api.work.retry({ id: queued.id });
    const beforeRevoke = Date.now();
    await api.workers.revoke({ id: pair.id });
    const afterRevoke = await api.workers.history({ id: otherItem.id });
    expect(await api.workers.resume({ id: stale.id })).toBe(false);
    expect(await api.workers.stop({ id: stale.id })).toBe(false);
    expect(await api.workers.history({ id: otherItem.id })).toEqual(afterRevoke);
    expect((await api.workers.history({ id: otherItem.id }))[0]).toMatchObject({
      phase: "waiting", revoked: true, cancel: false,
    });
    const attempts = await api.workers.history({ id: queued.id });
    expect(attempts).toMatchObject([
      { phase: "failed", cancel: true, failureReason: "worker_revoked" },
      { id: queued.dispatchRunId, phase: "failed", cancel: true, failureReason: "cancelled" },
    ]);
    expect(attempts.map(run => run.queueReason)).toEqual([null, null]);
    expect(attempts[1].log).toEqual([expect.stringMatching(/Z admin requested stop$/)]);
    expect(attempts[0].log).toEqual([]);
    expect(attempts[0].updated.getTime()).toBeGreaterThanOrEqual(beforeRevoke);
    expect(attempts[1].updated.getTime()).toBeGreaterThanOrEqual(beforeStop);
    expect((await api.work.get({ id: otherItem.id })).status).toBe("running");
    expect(await api.workers.reconcile({ id: stale.id, confirmed: true })).toBe(true);
    expect(await api.workers.reconcile({ id: stale.id, confirmed: true })).toBe(false);
    expect(await get()).toMatchObject({ status: "received", body: "Reopened before reconciliation" });
    expect((await api.workers.history({ id: otherItem.id }))[0]).toMatchObject({
      id: stale.id, phase: "failed", failureReason: "admin_stopped",
    });
    expect((await get()).previousRuns.map((run) => run.runId)).toEqual([
      first.id, secondAttempt.id, third.id, fourth.id, stale.id,
    ]);
    expect((await post(secret, { action: "claim" })).status).toBe(401);
  } finally {
    await db.$client.close();
    if (saved === undefined) delete process.env.CONFIG_ROOT;
    else process.env.CONFIG_ROOT = saved;
    await rm(root, { recursive: true, force: true });
  }
}, 20000);

test("native Worker preflight checks the clone URL before dispatch", () => {
  const blocker = (remote: string) => dispatchBlocker({
    id: "demo", name: "Demo", repo: { remote, projectPath: "" },
    executionMode: "worker", worker: { id: "node", agent: "codex" },
  }, {});
  for (const url of ["https://git.example.org/a/b.git/", "ssh://git@git.example.org/a/b/", "git@git.example.org:a/b.git"])
    expect(blocker(url)).toBeNull();
  for (const url of ["", "http://git.example.org/a/b", "https://git.example.org/a", "https://git.example.org/a/b?ref=test"])
    expect(blocker(url)).toContain("HTTPS or SSH");
});

test("picker identity includes the host and platform and cannot be inferred from an old URL alone", () => {
  const repo = { projectPath: "", remote: "git@tea.example.org:team/demo.git" };
  const picked = { ...repo, selectedRepository: { provider: "gitea" as const, repositoryId: "7" } };
  expect(matchesSelection(repo, null)).toBe(true);
  expect(matchesSelection(picked, null)).toBe(false);
  expect(matchesSelection(picked, "gitlab|https://tea.example.org|7")).toBe(false);
  expect(matchesSelection(picked, "gitea|https://other.example.org|7")).toBe(false);
  expect(matchesSelection(picked, "gitea|https://tea.example.org|7")).toBe(true);
});

test.skipIf(!Bun.which("flock"))("a restarted CLI recovers a lost claim over HTTP before checking local policy", async () => {
  const saved = process.env.CONFIG_ROOT;
  const root = await mkdtemp(join(tmpdir(), "worker-claim-"));
  process.env.CONFIG_ROOT = root;
  const db = await createDb();
  const router = nativeRouter();
  const deliveries: string[] = [];
  let patch: Record<string, unknown> | undefined;
  let reports = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const body = await request.clone().json() as { action: string; claimId: string };
      const response = await router.request("/poll", { method: "POST", headers: request.headers, body: await request.text() });
      if (body.action === "failure") {
        reports++;
        if (reports === 1) return Response.json({});
        if (reports === 2) return Response.json({ settled: "false" });
      }
      if (body.action === "claim") {
        deliveries.push(body.claimId);
        if (deliveries.length === 1) return new Response(null, { status: 502 });
        if (patch) {
          const { job } = await response.json() as { job: object };
          return Response.json({ job: { ...job, ...patch } });
        }
      }
      return response;
    },
  });
  try {
    const api = appRouter.createCaller({});
    const pair = await api.workers.pair({ name: "recovery" });
    const auth = await router.request("/pair", { method: "POST", headers: { authorization: "Bearer " + pair.code } });
    const { secret } = await auth.json() as { secret: string };
    const { writeFile } = await import("node:fs/promises");
    await writeFile(join(root, "identity.json"), JSON.stringify({ server: server.url.origin, id: pair.id, secret }));
    await writeFile(join(root, "codex"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    await writeFile(join(root, "bwrap"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    await writeFile(join(root, "auth.json"), "{}");
    const cli = async (interrupt = false) => {
      const proc = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "../../../packages/cli/src/index.ts"), "worker", "start", "--once"], {
        env: { HOME: root, PATH: root + ":" + process.env.PATH, X_TINKER_CODEX_AUTH: join(root, "auth.json"), X_TINKER_WORKER_DIR: root },
        stdout: "pipe", stderr: "pipe",
      });
      if (interrupt) {
        const marker = Bun.file(join(root, "checking"));
        try {
          for (let i = 0; i < 200 && !(await marker.exists()); i++) await Bun.sleep(20);
          expect(await marker.exists()).toBe(true);
        } finally {
          proc.kill("SIGKILL");
          await proc.exited;
          await writeFile(join(root, "release"), "");
        }
      }
      return { code: await proc.exited, out: await new Response(proc.stdout).text(), err: await new Response(proc.stderr).text() };
    };
    await router.request("/poll", { method: "POST", headers: { authorization: "Bearer " + secret },
      body: JSON.stringify({ action: "heartbeat", agents: ["codex"] }) });
    const remote = "https://github.com/test/repo.git";
    await api.projects.create({ id: "recovery", name: "Recovery", repo: { remote, projectPath: "" },
      executionMode: "worker", worker: { id: pair.id, agent: "codex" } });
    await db.transaction(tx => applyIssueEvent(tx, { projectId: "recovery", repositoryId: "33", number: 1,
      action: "opened", title: "Fix", url: "https://github.com/test/repo/issues/1", defaultBranch: "main", remote }));
    const [{ id }] = await api.work.list({ projectId: "recovery" });
    await writeFile(join(root, "projects.json"), JSON.stringify({ recovery: { remote, agents: ["codex"], verify: "true" } }));
    const item = await api.work.approve({ id });
    expect((await cli()).err).toContain("502");
    expect((await api.workers.history({ id }))[0]).toMatchObject({ phase: "preparing", claimPending: true });
    const journal = Bun.file(join(root, "claim.json"));
    expect(await journal.json()).toEqual({ workerId: pair.id, claimId: deliveries[0] });
    await writeFile(join(root, "gh"), `#!/bin/sh
touch "$HOME/checking"
for i in $(seq 1 120); do
  test -f "$HOME/release" && exit 1
  sleep 0.05
done
`, { mode: 0o700 });
    const damaged = [
      { commitSha: undefined }, { repositoryId: undefined }, { issue: null }, { agent: "pi" }, { prompt: "" },
      { rule: { authorId: "123", label: "fix" } }, { issueDigest: "a".repeat(64) },
      { commitSha: "a".repeat(40), reviewUrl: remote }, { verify: false }, { provider: ["github"] },
    ];
    for (patch of damaged) {
      const result = await cli();
      expect(result.code).toBe(1);
      expect(result.err).toContain("Invalid Worker claim response");
      expect(await journal.json()).toEqual({ workerId: pair.id, claimId: deliveries[0] });
      expect(await Bun.file(join(root, "checking")).exists()).toBe(false);
      expect(reports).toBe(0);
    }
    patch = undefined;
    await cli(true);
    expect(await journal.json()).toEqual({ workerId: pair.id, claimId: deliveries[0] });
    expect(await Bun.file(join(root, "repos")).exists()).toBe(false);
    await rm(join(root, "projects.json"));
    // No local projects.json: recovery must still fail closed before any checkout.
    const pending = Bun.file(join(root, "result.json"));
    for (let attempt = 1; attempt <= 2; attempt++) {
      const unconfirmed = await cli();
      expect(unconfirmed.code).not.toBe(0);
      expect(unconfirmed.err).toContain("Worker result not acknowledged");
      expect(await pending.json()).toMatchObject({ action: "failure", id: item.dispatchRunId });
      expect(reports).toBe(attempt);
    }
    const retry = await cli();
    expect(reports).toBe(3);
    expect(await pending.exists()).toBe(false);
    expect(retry.code).toBe(0);
    expect(JSON.parse(retry.out)).toMatchObject({ action: "failure", id: item.dispatchRunId, reason: "configuration" });
    expect(deliveries).toEqual(Array(damaged.length + 3).fill(deliveries[0]));
    expect(await journal.exists()).toBe(false);
    expect(await api.workers.history({ id })).toMatchObject([{ phase: "failed", id: item.dispatchRunId,
      workerOnline: null, claimPending: false, claimBlocker: null }]);
  } finally {
    server.stop(true);
    await db.$client.close();
    if (saved === undefined) delete process.env.CONFIG_ROOT;
    else process.env.CONFIG_ROOT = saved;
    await rm(root, { recursive: true, force: true });
  }
}, 20000);

test.skipIf(!Bun.which("flock"))("CLI registration protects previous Worker journals and serializes pairing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "worker-register-"));
  let pairs = 0;
  const id = crypto.randomUUID();
  let identity = { id, secret: "temporary" };
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      if (!req.url.endsWith("/pair")) return Response.json({ ok: true });
      pairs++;
      await Bun.sleep(150);
      return Response.json(identity);
    },
  });
  const register = async () => {
    const proc = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "../../../packages/cli/src/index.ts"),
      "worker", "register", server.url.origin], {
      env: { HOME: dir, PATH: process.env.PATH, X_TINKER_PAIR_CODE: "test", X_TINKER_WORKER_DIR: dir },
      stdout: "pipe", stderr: "pipe",
    });
    return { code: await proc.exited, err: await new Response(proc.stderr).text() };
  };
  try {
    for (const name of ["claim.json", "publication.json", "result.json"]) {
      const path = join(dir, name);
      await Bun.write(path, "previous");
      expect((await register()).err).toContain("new Worker directory");
      expect(await Bun.file(path).text()).toBe("previous");
      await rm(path);
    }
    expect(pairs).toBe(0);
    expect((await register()).err).toContain("Invalid Worker pairing response");
    expect(await Bun.file(join(dir, "identity.json")).exists()).toBe(false);
    identity = { id, secret: "a".repeat(64) };
    const results = await Promise.all([register(), register()]);
    expect(results.filter((result) => result.code === 0)).toHaveLength(1);
    expect(pairs).toBe(2);
    expect(await Bun.file(join(dir, "identity.json")).json()).toMatchObject({ id });
  } finally {
    server.stop(true);
    await rm(dir, { recursive: true, force: true });
  }
}, 15000);

test("legacy Worker receipts require the same dispatch and commit", async () => {
  const dir = await mkdtemp(join(tmpdir(), "worker-receipts-"));
  let db = await createDb(dir);
  try {
    await db.$client.exec(`
      ALTER TABLE worker_runs DROP COLUMN result_pr_url;
      INSERT INTO workers (name, digest) VALUES ('old', 'fixture');
      INSERT INTO work_items (project_id, source, idempotency_key, status, title, url, policy,
                              dispatch_run_id, pr_url, result_sha)
        VALUES ('demo', 'issue', 'fixture', 'pr_open', 'old', '', 'manual',
                'current', 'https://github.com/demo/app/pull/1', repeat('a',40));
      INSERT INTO worker_runs (id, worker_id, item_id, agent, task, phase, result_sha)
        SELECT r.id, n.id, w.id, 'codex', '{}', 'pr_open', w.result_sha
        FROM workers n CROSS JOIN work_items w CROSS JOIN (VALUES ('current'), ('prior')) AS r(id);
    `);
    await db.$client.close();
    db = await createDb(dir);
    const receipts = async () => (await db.$client.query(
      "SELECT id, result_pr_url FROM worker_runs ORDER BY id"
    )).rows;
    expect(await receipts()).toEqual([
      { id: "current", result_pr_url: "https://github.com/demo/app/pull/1" },
      { id: "prior", result_pr_url: null },
    ]);
    await db.$client.exec(`
      UPDATE work_items SET dispatch_run_id='prior', result_sha=repeat('b',40),
        pr_url='https://github.com/demo/app/pull/2';
    `);
    await db.$client.close();
    db = await createDb(dir);
    expect(await receipts()).toEqual([
      { id: "current", result_pr_url: "https://github.com/demo/app/pull/1" },
      { id: "prior", result_pr_url: null },
    ]);
  } finally {
    if (!db.$client.closed) await db.$client.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 30000);

test("CLI manages Worker selection without local node credentials and rejects unavailable agents", async () => {
  const id = crypto.randomUUID();
  const calls: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      if (req.headers.get("Authorization") !== "Bearer admin") return new Response(null, { status: 401 });
      const route = new URL(req.url).pathname;
      calls.push(route);
      if (["resume", "reconcile", "stop"].some((op) => route === "/trpc/workers." + op)) {
        const body = await req.json() as { id: string; confirmed?: boolean };
        const data = req.method === "POST" && body.id === "worker-" + id &&
          (route.endsWith(".reconcile") ? body.confirmed === true : body.confirmed === undefined);
        return Response.json({ result: { data } });
      }
      const scope = JSON.parse(new URL(req.url).searchParams.get("input") ?? "{}");
      const data = route === "/trpc/workers.list" ? [{ id, agents: ["pi"],
        policy: scope.id === "demo" && scope.namespaceId === "default" ? { pi: "mismatch" } : undefined }] : await req.json();
      return Response.json({ result: { data } });
    },
  });
  const cli = async (...args: string[]) => {
    const proc = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "../../../packages/cli/src/index.ts"), ...args],
      { env: { X_TINKER_ADMIN_TOKEN: "admin", X_TINKER_URL: server.url.origin }, stdout: "pipe", stderr: "pipe" });
    return { code: await proc.exited, out: await new Response(proc.stdout).text(), err: await new Response(proc.stderr).text() };
  };
  try {
    const project = ["project", "update", "demo"];
    const select = [...project, "--execution", "worker", "--worker-id", id];
    expect((await cli(...select)).err).toContain("USAGE");
    expect((await cli(...project, "--execution", "off", "--agent", "pi")).err).toContain("USAGE");
    expect((await cli(...select, "--agent", "pi", "--harness", "omp")).err).toContain("USAGE");
    expect((await cli("project", "create", "demo", "--execution", "worker")).err).toContain("USAGE");
    expect(calls).toEqual([]);
    const run = "worker-" + id;
    for (const op of ["resume", "reconcile"]) {
      expect((await cli("work", op, run)).err).toContain("USAGE");
    }
    expect((await cli("work", "stop", id)).err).toContain("USAGE");
    expect(calls).toEqual([]);
    for (const operation of ["resume", "reconcile", "stop"]) {
      const flags = operation === "stop" ? [] : ["--confirm"];
      expect(JSON.parse((await cli("work", operation, run, ...flags)).out)).toEqual({ id: run, operation, accepted: true });
      expect((await cli("work", operation, "worker-missing", ...flags)).err).toContain("CONFLICT");
      expect(calls.splice(0)).toEqual(Array(2).fill("/trpc/workers." + operation));
    }
    expect((await cli(...select, "--agent", "codex")).err).toContain("CONFLICT");
    expect(calls.splice(0)).toEqual(["/trpc/workers.list"]);
    expect((await cli("worker", "list", "--namespace", "default")).err).toContain("USAGE");
    expect(JSON.parse((await cli("worker", "list", "--project", "demo", "--namespace", "default")).out)[0].policy.pi).toBe("mismatch");
    expect((await cli(...select, "--agent", "pi", "--namespace", "default")).err).toContain("check-policy");
    expect(calls.splice(0)).toEqual(["/trpc/workers.list", "/trpc/workers.list"]);
    expect(JSON.parse((await cli("worker", "list")).out)).toEqual([{ id, agents: ["pi"] }]);
    expect(JSON.parse((await cli(...select, "--agent", "pi")).out)).toMatchObject({
      id: "demo", executionMode: "worker", worker: { id, agent: "pi" },
    });
    for (const mode of ["off", "shared", "custom"]) {
      const update = JSON.parse((await cli(...project, "--execution", mode)).out);
      expect(update.executionMode).toBe(mode);
      expect(update.worker).toBeUndefined();
    }
  } finally {
    server.stop(true);
  }
});

test("policy reports fit legacy heartbeat limits and omit oversized snapshots without partial denials", async () => {
  const root = await mkdtemp(join(tmpdir(), "policy-report-"));
  try {
    const rows = Array.from({ length: 81 }, (_, index) => [
      "p" + index, { remote: "https://github.com/example/p" + index, verify: "true", agents: ["codex"] },
    ]);
    const save = () => Bun.write(join(root, "projects.json"), JSON.stringify(Object.fromEntries(rows)));
    await save();
    expect(await policyReport(root, "first", ["codex"])).toBeUndefined();
    rows.pop();
    await save();
    const policies = await policyReport(root, "first", ["codex"]);
    expect(policies).toHaveLength(160);
    expect(Buffer.byteLength(JSON.stringify({ action: "heartbeat", agents: ["codex"], policies }))).toBeLessThan(8192);
    const other = await policyReport(root, "second", ["codex"]);
    expect(other?.some(key => policies?.includes(key))).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
