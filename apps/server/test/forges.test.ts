import { test, expect } from "bun:test";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { createDb, repositoryEvents, workerRuns, workItems } from "@xartifact/x-tinker-db";
import { ciWorkItemKey, legacyCiWorkItemKey } from "@xartifact/x-tinker-shared";
import { createWebhookRouter } from "../src/routes/webhooks";
import { loadWebhookConnections } from "../src/repository-events/connections";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appRouter } from "../src/trpc/router";
import { validClaim } from "../../../packages/cli/src/native-worker";
import { nativeRouter } from "../src/dispatch/worker";
import { eq } from "drizzle-orm";
const sha = "a".repeat(40);
test("cross-host events, duplicate deliveries, trusted Issues and PR feedback", async () => {
  const old = process.env.CONFIG_ROOT;
  const dir = await mkdtemp(join(tmpdir(), "forges-"));
  process.env.CONFIG_ROOT = dir;
  const db = await createDb();
  try {
    const hosts = {
      gitlab: "https://gitlab.example.org",
      gitea: "https://gitea.example.org",
      github: "https://github.com",
    };
    const api = appRouter.createCaller({});
    const router = createWebhookRouter(
      loadWebhookConnections({
        SECRET: "test",
        X_TINKER_WEBHOOK_CONNECTIONS: JSON.stringify(
          Object.entries(hosts).map(([id, instanceUrl]) => ({
            id,
            provider: id,
            instanceUrl,
            secretEnv: "SECRET",
            repositories: ["17", "18"].map((repositoryId) => ({ repositoryId, projectId: id })),
          })),
        ),
      }),
    );
    async function post(
      platform: keyof typeof hosts,
      event: string,
      data: unknown,
      delivery: string = randomUUID(),
      secret = "test",
    ) {
      const body = JSON.stringify(data);
      const sig = createHmac("sha256", secret).update(body).digest("hex");
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (platform === "gitlab")
        Object.assign(headers, {
          "X-Gitlab-Token": secret,
          "X-Gitlab-Event": event,
          "Idempotency-Key": delivery,
        });
      else if (platform === "gitea")
        Object.assign(headers, {
          "X-Gitea-Signature": sig,
          "X-Gitea-Event": event,
          "X-Gitea-Delivery": delivery,
        });
      else
        Object.assign(headers, {
          "X-Hub-Signature-256": "sha256=" + sig,
          "X-GitHub-Event": event,
          "X-GitHub-Delivery": delivery,
        });
      return (await router.request("/" + platform, { method: "POST", headers, body })).status;
    }
    const repository = { id: 17, full_name: "a/b", default_branch: "main", html_url: hosts.gitea + "/a/b" };
    const project = {
      id: 17,
      path_with_namespace: "a/b",
      web_url: hosts.gitlab + "/a/b",
      default_branch: "main",
    };
    const issue = { id: 4, number: 1, title: "Feature", html_url: hosts.gitea + "/a/b/issues/1" };
    const attributes = {
      action: "open",
      id: 4,
      iid: 1,
      title: "Feature",
      url: project.web_url + "/-/issues/1",
    };
    for (const [provider, event, data] of [
      ["gitlab", "Issue Hook", { project, object_attributes: attributes }],
      ["gitea", "issues", { action: "opened", repository, issue }],
    ] as const) {
      expect(await post(provider, event, data, "id", "bad")).toBe(401);
      expect(await post(provider, event, data, "id")).toBe(202);
      expect(await post(provider, event, data, "id")).toBe(200);
    }
    expect(await db.select().from(workItems)).toHaveLength(2);
    expect(await post("gitlab", "Push Hook", { project, ref: "refs/heads/main", after: sha })).toBe(202);
    expect(
      await post("gitlab", "Pipeline Hook", {
        project,
        object_attributes: { id: 1, status: "failed", sha, ref: "main" },
      }),
    ).toBe(202);
    expect(
      await post("gitlab", "Merge Request Hook", {
        project,
        object_attributes: {
          ...attributes,
          source_branch: "dev",
          last_commit: { id: sha },
          url: project.web_url + "/-/merge_requests/1",
        },
      }),
    ).toBe(202);
    expect(
      await post("gitea", "push", {
        repository,
        ref: "refs/heads/main",
        before: "0".repeat(40),
        after: sha,
        commits: [],
      }),
    ).toBe(202);
    expect(
      await post("gitea", "pull_request", {
        repository,
        action: "opened",
        pull_request: { ...issue, head: { ref: "dev", sha } },
      }),
    ).toBe(202);
    expect(
      await post("gitea", "workflow_run", {
        repository,
        workflow_run: {
          id: 3,
          head_sha: sha,
          conclusion: "failure",
          html_url: repository.html_url + "/actions/runs/3",
        },
      }),
    ).toBe(202);
    expect(await db.select().from(repositoryEvents)).toHaveLength(8);
    for (const provider of ["gitlab", "gitea"] as const) {
      for (const deleted of [false, true]) {
        const ref = { ref: "refs/tags/main", before: deleted ? sha : "0".repeat(40), after: deleted ? "0".repeat(40) : sha };
        const code = provider === "gitlab"
          ? await post(provider, "Tag Push Hook", { project, ...ref })
          : await post(provider, "push", { repository, commits: [], ...ref });
        expect(code).toBe(202);
      }
      const pushes = (await db.select().from(repositoryEvents))
        .filter((e) => e.provider === provider && e.kind === "push");
      expect(pushes.filter((e) => e.details.tag === "main").map((e) => e.details.action).sort())
        .toEqual(["deleted", "tagged"]);
      expect(pushes.filter((e) => e.details.branch === "main" && !e.details.tag)).toHaveLength(1);
    }
    const node = await api.workers.pair({ name: "test" });
    const worker = nativeRouter();
    const { secret } = (await (
      await worker.request("/pair", { method: "POST", headers: { Authorization: "Bearer " + node.code } })
    ).json()) as { secret: string };
    const poll = async (data: object) =>
      (await (
        await worker.request("/poll", {
          method: "POST",
          headers: { Authorization: "Bearer " + secret },
          body: JSON.stringify(data),
        })
      ).json()) as any;
    await poll({ action: "heartbeat", agents: ["codex"] });
    const remote = hosts.github + "/a/b";
    await api.projects.create({
      id: "github",
      name: "GH",
      repo: { remote, projectPath: "" },
      ciFix: "draft_pr",
      executionMode: "worker",
      worker: { id: node.id, agent: "codex" },
      issueRule: { authorId: "42", label: "auto-dev" },
    });
    const ticket = {
      ...issue,
      html_url: remote + "/issues/1",
      user: { id: 42 },
      labels: [{ name: "auto-dev" }],
    };
    // All three connections reuse both repository 17 and delivery "id".
    // A rejected request cannot reserve the ID, and a retry cannot enqueue twice.
    const opened = { repository, action: "opened", sender: { id: 42 }, issue: ticket };
    expect(await post("github", "issues", opened, "id", "bad")).toBe(401);
    expect(await post("github", "issues", { ...opened, repository: { ...repository, id: 99 } }, "id")).toBe(403);
    expect(await post("github", "issues", opened, "id")).toBe(202);
    expect(await post("github", "issues", opened, "id")).toBe(200);
    expect(
      await post("github", "issues", {
        repository,
        action: "opened",
        sender: { id: 7 },
        issue: { ...ticket, number: 2 },
      }),
    ).toBe(202);
    await Bun.sleep(100);
    const { job: automatic } = await poll({ action: "claim" });
    expect(validClaim(automatic, ["codex"])).toBe(true);
    expect(validClaim({ ...automatic, rule: null }, ["codex"])).toBe(false);
    expect(automatic.rule).toMatchObject({ label: "auto-dev", authorId: "42" });
    expect(automatic.issueDigest).toBe(createHash("sha256").update(JSON.stringify([ticket.title, ""])).digest("hex"));
    expect(await poll({ action: "failure", id: automatic.id, reason: "issue_unverified" })).toEqual({ settled: true });
    const manual = await api.work.get({ id: automatic.itemId });
    expect(manual).toMatchObject({ status: "received", dispatchRunId: null, approvalRule: null });
    expect(manual.previousRuns[0].error).toBe("issue_unverified");
    await expect(api.work.retry({ id: manual.id })).rejects.toMatchObject({ code: "CONFLICT" });
    expect((await poll({ action: "claim" })).job).toBeNull();
    await api.work.approve({ id: manual.id, version: manual.decisionVersion });
    const { job } = await poll({ action: "claim" });
    expect(job.rule).toBeNull();
    expect(job.agent).toBe("codex");
    expect((await db.select().from(workItems).where(eq(workItems.status, "received"))).length).toBe(3);
    const prUrl = remote + "/pull/5";
    await poll({ action: "progress", id: job.id, phase: "waiting", base: "c".repeat(40) });
    expect(await api.workers.resume({ id: job.id })).toBe(true);
    expect((await poll({ action: "progress", id: job.id, phase: "waiting", base: "c".repeat(40) })).resume).toBe(true);
    const ci = async (workflow_id: number, run_attempt: number, conclusion: string, commit = sha, branch = "x-tinker/fix/" + job.itemId, head: number | null | "missing" = repository.id) => {
      expect(
        await post("github", "workflow_run", {
          action: "completed",
          repository,
          workflow_run: {
            id: 500 + workflow_id,
            event: "pull_request",
            head_repository: head === "missing" ? undefined : head === null ? null : { id: head },
            workflow_id,
            run_attempt,
            name: "Checks",
            head_sha: commit,
            head_branch: branch,
            conclusion,
            html_url: remote + "/actions/runs/" + (500 + workflow_id),
          },
        }),
      ).toBe(202);
    };
    const transition = (action: string, updated_at: string) =>
      post("github", "pull_request", {
        repository,
        action,
        pull_request: {
          ...issue,
          html_url: prUrl,
          updated_at,
          head: { ref: "x-tinker/fix/" + job.itemId, sha },
        },
      });
    // A fork may use the same branch name and commit as the base repository.
    const beforeFork = await db.select().from(workItems);
    await ci(51, 1, "failure", sha, "main", 99);
    await ci(52, 1, "failure", sha, "main", null);
    await ci(53, 1, "failure", sha, "main", "missing");
    expect(await db.select().from(workItems)).toHaveLength(beforeFork.length);
    const externalRuns = (await db.select().from(repositoryEvents))
      .filter((row) => row.provider === "github" && ["551", "552"].includes(row.details.nativeId));
    expect(externalRuns.map((row) => row.details.headRepositoryId)).toContain("99");
    expect(externalRuns.every((row) => row.details.ciDetail === true)).toBe(true);
    await ci(1, 1, "failure");
    await ci(1, 9, "success", sha, "x-tinker/fix/another");
    await ci(1, 30, "success", sha, undefined, 99);
    expect(await transition("closed", "2026-01-01T00:00:01Z")).toBe(202);
    // Same path, PR number, branch and SHA after a repository replacement.
    repository.id = 18;
    await ci(1, 20, "success");
    expect(await transition("reopened", "2026-01-02T00:00:01Z")).toBe(202);
    repository.id = 17;
    await poll({ action: "progress", id: job.id, phase: "publishing" });
    await poll({ action: "success", id: job.id, commitSha: sha, prUrl });
    expect((await api.work.get({ id: job.itemId })).error).toBe("CI: failure");
    expect((await api.work.get({ id: job.itemId })).status).toBe("pr_closed");
    await ci(1, 10, "success", sha, "x-tinker/fix/another");
    await ci(1, 31, "success", sha, undefined, 99);
    expect((await api.work.get({ id: job.itemId })).error).toBe("CI: failure");
    await ci(1, 2, "success");
    await ci(1, 1, "failure");
    expect(await api.work.get({ id: job.itemId })).toMatchObject({ status: "pr_closed", error: null });
    await ci(1, 3, "failure");
    expect(await api.work.get({ id: job.itemId })).toMatchObject({ status: "pr_closed", error: "CI: failure" });
    // A closed PR can still receive callbacks after the retention window.
    await api.appConfig.updateSettings({ server: { retentionDays: 30 } });
    const expired = new Date(Date.now() - 40 * 86400000);
    await db.update(repositoryEvents).set({ receivedAt: expired }).where(eq(repositoryEvents.projectId, "github"));
    const { cutoff } = await api.retention.preview();
    await api.retention.purge({ cutoff: cutoff!, confirm: true });
    expect(await transition("reopened", "2026-01-01T00:00:00Z")).toBe(202);
    await ci(1, 2, "success");
    expect(await api.work.get({ id: job.itemId })).toMatchObject({ status: "pr_closed", error: "CI: failure" });
    const review = {
      repository,
      action: "submitted",
      pull_request: { ...issue, html_url: prUrl, head: { ref: "x-tinker/fix/" + job.itemId, sha } },
      review: { id: 144, submitted_at: "2026-01-01T00:00:04Z", state: "changes_requested", body: "Improve coverage", commit_id: sha },
    };
    repository.id = 18;
    expect(await post("github", "pull_request_review", review)).toBe(202);
    repository.id = 17;
    // GitHub may deliver a new review before the reopen event.
    expect(await post("github", "pull_request_review", review)).toBe(202);
    expect(await db.select().from(workItems).where(eq(workItems.url, prUrl))).toHaveLength(0);
    expect(await transition("reopened", "2026-01-01T00:00:02Z")).toBe(202);
    expect(await transition("closed", "2026-01-01T00:00:01Z")).toBe(202);
    expect((await api.work.get({ id: job.itemId })).status).toBe("pr_open");
    repository.id = 18;
    expect(await post("github", "pull_request_review", review)).toBe(202);
    expect(await transition("closed", "2026-01-03T00:00:01Z")).toBe(202);
    await ci(1, 21, "success");
    expect(await api.work.get({ id: job.itemId })).toMatchObject({ status: "pr_open", error: "CI: failure" });
    expect((await db.select().from(workItems).where(eq(workItems.url, prUrl))).map((r) => [r.repositoryId, r.status]))
      .toEqual([["17", "received"]]);
    repository.id = 17;
    await ci(2, 1, "success");
    expect((await api.work.get({ id: job.itemId })).error).toBe("CI: failure");
    await ci(1, 4, "success");
    await ci(1, 1, "failure");
    expect((await api.work.get({ id: job.itemId })).error).toBeNull();
    expect(
      await post("github", "workflow_run", {
        action: "completed",
        repository,
        workflow_run: {
          id: 5,
          head_sha: sha,
          head_branch: "x-tinker/fix/" + job.itemId,
          conclusion: "failure",
          html_url: remote + "/actions/runs/5",
        },
      }),
    ).toBe(202);
    expect((await api.work.get({ id: job.itemId })).error).toBe("CI: failure");
    const staleReview = (id: number, commit: string) =>
      post("github", "pull_request_review", {
        ...review,
        pull_request: {
          ...review.pull_request, updated_at: "2026-01-01T00:00:05Z",
          head: { ...review.pull_request.head, sha: commit },
        },
        review: { ...review.review, id, commit_id: commit, submitted_at: "2026-01-01T00:00:01Z" },
      });
    expect(await staleReview(155, sha)).toBe(202);
    expect((await db.select().from(workItems).where(eq(workItems.url, prUrl))).map((row) => row.idempotencyKey))
      .toEqual(["review:17:144"]);
    expect(await post("github", "pull_request_review", review)).toBe(202);
    expect(await post("github", "pull_request_review", review)).toBe(202);
    const [pending] = await db.select().from(workItems).where(eq(workItems.url, prUrl));
    expect(pending.status).toBe("received");
    expect(await post("github", "pull_request_review", {
      ...review, review: { ...review.review, id: 154 },
    })).toBe(202);
    const [failed] = await db.select().from(workItems).where(eq(workItems.idempotencyKey, "review:17:154"));
    await api.work.approve({ id: failed.id });
    const failedAttempt = (await poll({ action: "claim" })).job;
    expect(await poll({ action: "failure", id: failedAttempt.id, reason: "review_unverified" })).toEqual({ settled: true });
    expect(await api.work.get({ id: failed.id })).toMatchObject({ status: "failed", error: "review_unverified" });
    await api.work.retry({ id: failed.id });
    const retriedReview = (await poll({ action: "claim" })).job;
    expect(retriedReview.review).toEqual(failedAttempt.review);
    await poll({ action: "failure", id: retriedReview.id, reason: "verify" });
    expect((await api.work.get({ id: failed.id })).status).toBe("failed");
    await api.work.approve({ id: pending.id });
    await Bun.sleep(150);
    const next = (await poll({ action: "claim" })).job;
    expect(validClaim(next, ["codex"])).toBe(true);
    expect(validClaim({ ...next, review: undefined }, ["codex"])).toBe(false);
    expect(validClaim({ ...next, commitSha: null }, ["codex"])).toBe(false);
    expect(next).toMatchObject({
      reviewUrl: prUrl, commitSha: sha, branch: review.pull_request.head.ref,
      review: { id: "144", bodyDigest: createHash("sha256").update(review.review.body).digest("hex") },
    });
    const head = "d".repeat(40);
    expect(await poll({ action: "progress", id: next.id, phase: "editing", base: head })).toHaveProperty("error");
    expect(await poll({ action: "progress", id: next.id, phase: "publishing", base: sha })).toEqual({ cancel: false });
    expect(
      await poll({ action: "success", id: next.id, commitSha: head, prUrl: remote + "/pull/6" }),
    ).toHaveProperty("error");
    await post("github", "pull_request_review", {
      ...review,
      pull_request: { ...review.pull_request, head: { ...review.pull_request.head, sha: head } },
      review: { ...review.review, id: 146, commit_id: head, submitted_at: "2026-01-01T00:00:04Z" },
    });
    const sendReview = (id: number, dismissed = false) =>
      post("github", "pull_request_review", {
        ...review,
        action: dismissed ? "dismissed" : "submitted",
        pull_request: { ...review.pull_request, head: { ...review.pull_request.head, sha: head } },
        review: {
          ...review.review, id, state: dismissed ? "dismissed" : "changes_requested",
          commit_id: dismissed ? sha : head,
        },
      });
    const editReview = (id: number, state = "changes_requested") =>
      post("github", "pull_request_review", {
        ...review,
        action: "edited",
        pull_request: { ...review.pull_request, head: { ...review.pull_request.head, sha: head } },
        review: { ...review.review, id, state, commit_id: head, body: "Revised feedback" },
      });
    expect(await editReview(149, "commented")).toBe(204);
    expect(await editReview(149)).toBe(202);
    expect(await sendReview(149)).toBe(202);
    // An earlier dismissal must also block recovery of a later delivery on Worker acknowledgement.
    expect(await sendReview(147, true)).toBe(202);
    expect(await sendReview(147)).toBe(202);
    // A second approval can queue on the old head while the first push is in flight.
    expect(await post("github", "pull_request_review", {
      ...review, review: { ...review.review, id: 153 },
    })).toBe(202);
    const [sibling] = await db.select().from(workItems).where(eq(workItems.idempotencyKey, "review:17:153"));
    await api.work.approve({ id: sibling.id });
    // This late delivery predates the reopen and cannot hide the review on the new head.
    expect(await transition("closed", "2026-01-01T00:00:01Z")).toBe(202);
    expect(await staleReview(156, head)).toBe(202);
    await poll({ action: "success", id: next.id, commitSha: head, prUrl });
    for (const [id, count] of [[146, 1], [156, 0]]) {
      expect(await db.select().from(workItems).where(eq(workItems.idempotencyKey, "review:17:" + id))).toHaveLength(count);
    }
    await expect(api.work.retry({ id: failed.id })).rejects.toMatchObject({ code: "CONFLICT" });
    expect((await api.workers.history({ id: failed.id }))[0].failureReason).toBe("verify");
    expect((await api.work.get({ id: sibling.id })).status).toBe("superseded");
    expect((await poll({ action: "claim" })).job).toBeNull();
    expect((await api.workers.history({ id: sibling.id }))[0]).toMatchObject({
      phase: "failed", failureReason: "cancelled",
    });
    expect(await sendReview(147)).toBe(202);
    expect(await api.work.get({ id: job.itemId })).toMatchObject({ resultSha: head, error: null });
    expect((await api.workers.history({ id: job.itemId }))[0].resultSha).toBe(sha);
    expect((await api.workers.history({ id: next.itemId }))[0].resultSha).toBe(head);
    await post("github", "pull_request_review", { ...review, review: { ...review.review, id: 145 } });
    expect(
      (await db.select().from(workItems).where(eq(workItems.url, prUrl))).map((r) => r.commitSha).sort(),
    ).toEqual([sha, sha, sha, head].sort());
    const [queued] = (await db.select().from(workItems).where(eq(workItems.url, prUrl))).filter(
      (row) => row.status === "received",
    );
    expect(await sendReview(148)).toBe(202);
    const [other] = (await db.select().from(workItems).where(eq(workItems.url, prUrl))).filter(
      (r) => r.idempotencyKey.endsWith(":148"),
    );
    await api.work.approve({ id: other.id });
    const running = (await poll({ action: "claim" })).job;
    expect(running.itemId).toBe(other.id);
    expect(await sendReview(148, true)).toBe(202);
    expect(await sendReview(148, true)).toBe(202);
    expect(await poll({ action: "progress", id: running.id, phase: "waiting" })).toMatchObject({ cancel: true });
    await poll({ action: "failure", id: running.id, reason: "cancelled" });
    expect((await api.work.get({ id: other.id })).status).toBe("superseded");
    expect((await api.work.get({ id: queued.id })).status).toBe("received");
    for (const [offset, phase] of ["pending", "queued", "active"].entries()) {
      const reviewId = 150 + offset;
      expect(await sendReview(reviewId)).toBe(202);
      const [target] = await db.select().from(workItems)
        .where(eq(workItems.idempotencyKey, "review:17:" + reviewId));
      expect(target.status).toBe("received");
      const run = phase === "pending" ? null : await api.work.approve({ id: target.id });
      if (phase === "active") expect((await poll({ action: "claim" })).job.itemId).toBe(target.id);
      expect(await editReview(reviewId)).toBe(202);
      expect(await editReview(reviewId)).toBe(202);
      expect(await sendReview(reviewId)).toBe(202);
      expect((await api.work.get({ id: target.id })).status).toBe("superseded");
      await expect(api.work.approve({ id: target.id })).rejects.toMatchObject({ code: "CONFLICT" });
      if (phase === "active") {
        expect(await poll({ action: "progress", id: run!.dispatchRunId, phase: "preparing" })).toEqual({ cancel: true });
        await poll({ action: "failure", id: run!.dispatchRunId, reason: "cancelled" });
      }
      if (phase === "queued") {
        expect((await api.workers.history({ id: target.id }))[0]).toMatchObject({
          phase: "failed", failureReason: "cancelled",
        });
      }
      expect((await poll({ action: "claim" })).job).toBeNull();
      expect((await api.work.get({ id: queued.id })).status).toBe("received");
      expect((await api.work.get({ id: job.itemId })).status).toBe("pr_open");
    }
    const approved = await api.work.approve({ id: queued.id });
    expect(approved.status).toBe("running");
    const finalJob = (await poll({ action: "claim" })).job;
    const finalSha = "f".repeat(40);
    expect(await poll({ action: "progress", phase: "publishing", base: head, id: finalJob.id })).toEqual({ cancel: false });
    await ci(1, 1, "failure", finalSha);
    expect(
      await post("github", "pull_request", {
        repository,
        action: "closed",
        pull_request: { ...issue, html_url: prUrl, merged: true, head: { ref: review.pull_request.head.ref, sha: finalSha } },
      }),
    ).toBe(202);
    await ci(1, 5, "failure", head);
    expect(await api.work.get({ id: job.itemId })).toMatchObject({ status: "merged", error: null });
    expect((await api.work.get({ id: queued.id })).status).toBe("superseded");
    const lateResult = { action: "success", id: finalJob.id, commitSha: finalSha, prUrl };
    expect(await poll(lateResult)).toEqual({ settled: true });
    expect(await poll(lateResult)).toEqual({ settled: true });
    for (const id of [job.itemId, queued.id]) {
      expect(await api.work.get({ id })).toMatchObject({
        status: "merged", resultSha: finalSha, error: "CI: failure", prUrl,
      });
    }
    expect((await api.workers.history({ id: job.itemId }))[0].resultSha).toBe(sha);
    expect((await poll({ action: "claim" })).job).toBeNull();
    expect(await transition("reopened", "2026-01-01T00:00:03Z")).toBe(202);
    expect((await api.work.get({ id: job.itemId })).status).toBe("merged");
    expect(await db.select().from(workItems)).toHaveLength(12);
    for (const id of ["gitlab", "gitea"] as const)
      await api.projects.create({
        id,
        name: id,
        repo: { remote: hosts[id] + "/a/b", projectPath: "" },
        ciFix: "approve",
        executionMode: "worker",
        worker: { id: node.id, agent: "codex" },
      });
    expect(await post("gitlab", "Issue Hook", {
      project: { ...project, path_with_namespace: "other/repo" }, object_attributes: attributes,
    })).toBe(403);
    expect(await post("gitea", "issues", {
      repository: { ...repository, full_name: "other/repo" }, action: "opened", issue,
    })).toBe(403);
    expect(await post("github", "issues", {
      repository: { ...repository, full_name: "other/repo" }, action: "opened", issue: ticket,
    })).toBe(403);
    expect(await db.select().from(workItems)).toHaveLength(12);
    const mrPipeline = (id: number, merge_request?: object) => post("gitlab", "Pipeline Hook", {
      project, merge_request,
      object_attributes: {
        id, source: "merge_request_event", ref: "refs/merge-requests/5/head", sha, status: "failed",
      },
    });
    expect(await mrPipeline(821, { source_project_id: 99, source_branch: "main" })).toBe(202);
    expect(await mrPipeline(822)).toBe(202);
    expect(await mrPipeline(823, { source_project_id: project.id, source_branch: "x-tinker/fix/demo" })).toBe(202);
    expect(await db.select().from(workItems)).toHaveLength(12);
    expect(await mrPipeline(824, { source_project_id: project.id })).toBe(202);
    expect(await db.select().from(workItems)).toHaveLength(12);
    const pipelines = await db.select().from(repositoryEvents);
    const detailsFor = (id: string) => pipelines.find(e => e.details.nativeId === id)?.details;
    expect(detailsFor("821")).toMatchObject({ ciDetail: true, headRepositoryId: "99", branch: "main" });
    expect(detailsFor("822")).toMatchObject({ ciDetail: true, headRepositoryId: null });
    expect(detailsFor("823")).toMatchObject({ headRepositoryId: String(project.id), branch: "x-tinker/fix/demo" });
    expect(detailsFor("823")?.ciDetail).toBeUndefined();
    expect(detailsFor("824")?.ciDetail).toBe(true);
    const tagPipeline = (id: number, ref: string, status: string) => post("gitlab", "Pipeline Hook", {
      project, object_attributes: { id, ref, tag: true, sha, status },
    });
    expect(await tagPipeline(801, "main", "failed")).toBe(202);
    expect(await db.select().from(workItems)).toHaveLength(12);
    const tagged = (await db.select().from(repositoryEvents)).find((e) => e.details.nativeId === "801");
    expect(tagged?.details).toMatchObject({ tag: "main", conclusion: "failure" });
    expect(tagged?.details.branch).toBeUndefined();
    expect(tagged?.needsAttention).toBe(true);
    expect(await post("gitlab", "Job Hook", {
      project, build_id: 804, build_status: "failed", build_name: "test", tag: true, ref: "v2", sha,
    })).toBe(202);
    expect(await post("gitlab", "Pipeline Hook", {
      project, object_attributes: { id: 805, ref: "refs/tags/main", sha, status: "failed" },
    })).toBe(202);
    expect(await post("gitlab", "Pipeline Hook", {
      project, object_attributes: { id: 806, ref: "main", tag: "true", sha, status: "failed" },
    })).toBe(400);
    const events = await db.select().from(repositoryEvents);
    expect(events.find((e) => e.details.nativeId === "804")?.details).toMatchObject({ tag: "v2", ciDetail: true });
    expect(events.find((e) => e.details.nativeId === "805")?.details.tag).toBe("main");
    // A delayed failure for a recovered GitLab pipeline must not queue a repair on main.
    for (const [status, finished_at] of [
      ["success", "2026-01-01T00:01:00Z"],
      ["failed", "2026-01-01T00:00:59Z"],
    ]) {
      expect(await post("gitlab", "Pipeline Hook", {
        project,
        object_attributes: { id: 86, ref: "main", sha: (status === "success" ? "E" : "e").repeat(40), status, finished_at },
      })).toBe(202);
    }
    expect(await db.select().from(workItems)).toHaveLength(12);
    const jobUrl = repository.html_url + "/actions/runs/8/jobs/12";
    const status = { id: 30, state: "failure", sha, context: "Probe / unit (push)", repository };
    expect(await post("gitea", "status", { ...status, target_url: jobUrl })).toBe(202);
    expect(
      await post("gitea", "workflow_job", {
        repository,
        workflow_job: {
          id: 12,
          run_id: 8,
          name: "unit",
          head_sha: sha,
          head_branch: "main",
          conclusion: "failure",
          html_url: jobUrl,
        },
      }),
    ).toBe(202);
    expect(
      await post("gitlab", "Job Hook", {
        project,
        build_id: 7,
        build_name: "unit",
        ref: "main",
        sha,
        build_status: "failed",
        pipeline_id: 2,
      }),
    ).toBe(202);
    expect(await db.select().from(workItems)).toHaveLength(12);
    const pipeline = (finished_at: string) => post("gitlab", "Pipeline Hook", {
      project, object_attributes: { id: 807, name: "Replayed", ref: "main",
        sha: "d1".repeat(20), status: "failed", finished_at },
    });
    expect(await pipeline("2026-01-01T00:01:00Z")).toBe(202);
    const [pipelineRow] = await db.select().from(workItems).where(eq(workItems.runId, "807"));
    const rejectedPipeline = await api.work.reject({ id: pipelineRow.id });
    expect(await pipeline("2026-01-01T01:01:00+01:00")).toBe(202);
    expect(await api.work.get({ id: pipelineRow.id })).toEqual(rejectedPipeline);
    expect(await pipeline("2026-01-01T00:02:00Z")).toBe(202);
    expect((await api.work.get({ id: pipelineRow.id })).status).toBe("received");
    const run = {
      id: 8,
      head_sha: sha,
      head_branch: "main",
      html_url: repository.html_url + "/actions/runs/8",
    };
    const sendRun = (conclusion: string, run_attempt: number) =>
      post("gitea", "workflow_run", {
        repository,
        workflow: { name: "Probe", id: "probe.yml" },
        workflow_run: { ...run, conclusion, run_attempt },
      });
    expect(await sendRun("failure", 1)).toBe(202);
    const byTea = () => db.select().from(workItems).where(eq(workItems.projectId, "gitea"));
    expect(await byTea()).toHaveLength(2);
    const original = (await byTea()).find(row => row.source === "ci_run")!;
    expect(await sendRun("failure", 1)).toBe(202);
    expect((await byTea()).find(row => row.id === original.id)).toEqual(original);
    expect((await byTea()).find((row) => row.source === "ci_run")).toMatchObject({
      workflowName: "Probe",
      branch: "main",
      status: "received",
    });
    expect(await post("gitea", "workflow_run", {
      repository,
      workflow: { name: "Probe", id: "other.yml" },
      workflow_run: { ...run, id: 20, conclusion: "success", run_attempt: 1 },
    })).toBe(202);
    expect((await byTea()).find((row) => row.source === "ci_run")?.status).toBe("received");
    expect(await post("gitea", "workflow_run", {
      repository,
      workflow: { name: "Probe", id: "probe.yml" },
      workflow_run: { ...run, head_branch: "release", id: 21, conclusion: "success", run_attempt: 1 },
    })).toBe(202);
    expect((await byTea()).find((row) => row.source === "ci_run")?.status).toBe("received");
    expect(await sendRun("success", 2)).toBe(202);
    expect(await sendRun("failure", 1)).toBe(202);
    expect((await byTea()).find((row) => row.source === "ci_run")?.status).toBe("superseded");
    expect(
      await post("gitea", "status", { ...status, sha: sha.toUpperCase(), id: 31, target_url: "https://external.example.org/check" }),
    ).toBe(202);
    expect((await byTea()).find((row) => row.workflowName === status.context)).toMatchObject({
      branch: "main",
      status: "received",
    });
    // A commit status can have the same context as a workflow without an ID.
    const sameName = (id: number, conclusion: string) => post("gitea", "workflow_run", {
      repository, workflow_run: { ...run, id, name: status.context, conclusion },
    });
    const matching = async () => (await byTea()).filter((row) => row.workflowName === status.context);
    const [check] = await matching();
    const repoId = check!.repositoryId!;
    const originalKey = check!.idempotencyKey;
    for (const key of [
      originalKey,
      ciWorkItemKey(repoId, status.context, sha, undefined, "main"),
      legacyCiWorkItemKey(repoId, status.context, sha),
      legacyCiWorkItemKey(repoId, status.context, sha.toUpperCase()),
    ]) {
      await db.update(workItems).set({ idempotencyKey: key, commitSha: key.endsWith(sha.toUpperCase()) ? sha.toUpperCase() : sha }).where(eq(workItems.id, check!.id));
      expect(await sameName(32, "success")).toBe(202);
      expect(await matching()).toMatchObject([{ id: check!.id, status: "received", idempotencyKey: originalKey }]);
    }
    expect(await sameName(33, "failure")).toBe(202);
    expect(await matching()).toHaveLength(2);
    expect(await post("gitea", "status", { ...status, id: 34, state: "success" })).toBe(202);
    expect((await matching()).find((row) => row.id === check!.id)?.status).toBe("superseded");
    expect((await matching()).find((row) => row.id !== check!.id)?.status).toBe("received");
    expect(await sameName(35, "success")).toBe(202);
    expect((await matching()).map((row) => row.status)).toEqual(["superseded", "superseded"]);
    // A successful rerun can arrive at any point between approval and publication.
    for (const [index, phase] of ["queued", "editing", "waiting", "resuming", "failed", "publishing",
      "publish-failed", "publish-stopped", "publish-regressed", "claim-lost"].entries()) {
      const id = 100 + index;
      const sendCi = (conclusion: string, run_attempt: number) =>
        post("gitea", "workflow_run", {
          repository,
          workflow: { name: "Gate", id: "gate-" + id },
          workflow_run: {
            ...run, id, conclusion, run_attempt,
            html_url: repository.html_url + "/actions/runs/" + id,
          },
        });
      expect(await sendCi("failure", 1)).toBe(202);
      const item = (await byTea()).find((row) => row.runId === String(id))!;
      const approved = await api.work.approve({ id: item.id });
      expect(approved.status).toBe("running");
      const runId = approved.dispatchRunId!;
      const progress = (phase: string) => poll({ action: "progress", phase, id: runId, base: sha });
      if (phase === "claim-lost") {
        const claim = { action: "claim", claimId: randomUUID() };
        expect((await poll(claim)).job.id).toBe(runId);
        expect(await sendCi("success", 2)).toBe(202);
        const retired = await api.work.get({ id: item.id });
        expect(retired.status).toBe("superseded");
        expect(await poll(claim)).toEqual({ job: null, consumed: true });
        expect(await api.work.get({ id: item.id })).toEqual(retired);
        expect((await api.workers.history({ id: item.id }))[0]).toMatchObject({
          phase: "failed", cancel: true, failureReason: "cancelled",
        });
        await expect(api.work.retry({ id: item.id })).rejects.toMatchObject({ code: "CONFLICT" });
        expect(await api.workers.reconcile({ id: runId, confirmed: true })).toBe(false);
        expect(await sendCi("failure", 3)).toBe(202);
        const fresh = await api.work.approve({ id: item.id });
        expect(fresh.dispatchRunId).not.toBe(runId);
        expect(await poll(claim)).toEqual({ job: null, consumed: true });
        expect(await poll({ action: "failure", id: runId, reason: "cancelled" })).toEqual({ settled: true });
        expect(await api.work.get({ id: item.id })).toEqual(fresh);
        expect((await poll({ action: "claim" })).job.id).toBe(fresh.dispatchRunId);
        await poll({ action: "failure", id: fresh.dispatchRunId, reason: "verify" });
        continue;
      }
      if (phase !== "queued") {
        expect((await poll({ action: "claim" })).job.id).toBe(runId);
        expect(await poll({ action: "progress", phase: "preparing", id: runId, base: "b".repeat(40) })).toHaveProperty("error");
        if (phase === "failed") await poll({ action: "failure", id: runId, reason: "verify" });
        else await progress(phase.startsWith("publish") ? "publishing" : phase === "resuming" ? "waiting" : phase);
        if (phase === "resuming") expect(await api.workers.resume({ id: runId })).toBe(true);
        if (phase === "publishing") await progress("verifying");
      }
      expect(await sendCi("success", 2)).toBe(202);
      expect(await sendCi("failure", 1)).toBe(202);
      if (phase.startsWith("publish-")) {
        expect((await progress("publishing")).cancel).toBe(false);
        expect((await api.work.get({ id: item.id })).status).toBe("running");
        if (phase === "publish-regressed") expect(await sendCi("failure", 3)).toBe(202);
        if (phase === "publish-stopped") {
          await db.update(workerRuns).set({ updated: new Date(0) }).where(eq(workerRuns.id, runId));
          expect(await api.workers.reconcile({ id: runId, confirmed: true })).toBe(true);
        } else {
          expect(await poll({ action: "failure", id: runId, reason: "publish" })).toEqual({ settled: true });
        }
        const expected = phase === "publish-regressed" ? "failed" : "superseded";
        expect((await api.work.get({ id: item.id })).status).toBe(expected);
        if (expected === "superseded") {
          await expect(api.work.retry({ id: item.id })).rejects.toMatchObject({ code: "CONFLICT" });
          expect(await sendCi("failure", 3)).toBe(202);
          await poll({ action: "failure", id: runId, reason: "publish" });
          expect(await api.work.get({ id: item.id })).toMatchObject({ status: "received", dispatchRunId: null });
        }
        expect((await api.workers.history({ id: item.id }))[0].failureReason)
          .toBe(phase === "publish-stopped" ? "admin_stopped" : "publish");
      } else if (phase === "publishing") {
        expect((await progress("publishing")).cancel).toBe(false);
        const prUrl = repository.html_url + "/pulls/101";
        await poll({ action: "success", id: runId, commitSha: "b".repeat(40), prUrl });
        expect(await api.work.get({ id: item.id })).toMatchObject({ status: "pr_open", prUrl });
      } else {
        if (phase !== "queued" && phase !== "failed") {
          expect((await progress("publishing")).cancel).toBe(true);
          await poll({ action: "failure", id: runId, reason: "cancelled" });
        }
        expect((await api.work.get({ id: item.id })).status).toBe("superseded");
        expect((await poll({ action: "claim" })).job).toBeNull();
        await expect(api.work.retry({ id: item.id })).rejects.toMatchObject({ code: "CONFLICT" });
      }
    }
    for (const provider of ["gitlab", "gitea"] as const) {
      const lab = provider === "gitlab";
      const base = hosts[provider] + "/a/b";
      const issueUrl = base + (lab ? "/-/issues/" : "/issues/") + "77";
      const url = base + (lab ? "/-/merge_requests/" : "/pulls/") + "88";
      const event = lab
        ? await post("gitlab", "Issue Hook", {
            project,
            object_attributes: { ...attributes, id: 77, iid: 77, url: issueUrl },
          })
        : await post("gitea", "issues", {
            repository,
            action: "opened",
            issue: { ...issue, id: 77, number: 77, html_url: issueUrl },
          });
      expect(event).toBe(202);
      const [item] = await db.select().from(workItems).where(eq(workItems.url, issueUrl));
      await api.work.approve({ id: item.id });
      const task = (await poll({ action: "claim" })).job;
      expect(task.itemId).toBe(item.id);
      if (lab) {
        const mr = (action: string, updated_at: string) =>
          post("gitlab", "Merge Request Hook", {
            project,
            object_attributes: { ...attributes, id: 88, iid: 88, url, action, updated_at },
          });
        expect(await mr("close", "2026-01-01 00:00:05 UTC")).toBe(202);
        expect(await mr("reopen", "2026-01-01 00:00:04 UTC")).toBe(202);
      } else {
        expect(
          await post("gitea", "pull_request", {
            repository,
            action: "closed",
            pull_request: {
              ...issue,
              number: 88,
              html_url: url,
              merged: true,
              head: { ref: "x-tinker/fix/" + item.id, sha },
            },
          }),
        ).toBe(202);
      }
      if (lab) expect(await tagPipeline(802, "x-tinker/fix/" + item.id, "failed")).toBe(202);
      await poll({ action: "progress", id: task.id, phase: "publishing", base: "c".repeat(40) });
      expect(task.provider).toBe(provider);
      const wrong = hosts[provider] + "/a/b/pull/88";
      expect(await poll({ action: "success", id: task.id, commitSha: sha, prUrl: wrong })).toHaveProperty("error");
      expect((await api.work.get({ id: item.id })).status).toBe("running");
      expect((await poll({ action: "success", id: task.id, commitSha: sha, prUrl: url })).settled).toBe(true);
      expect(await api.work.get({ id: item.id })).toMatchObject({
        status: lab ? "pr_closed" : "merged",
        prUrl: url,
        resultSha: sha,
      });
      if (lab) {
        expect((await api.work.get({ id: item.id })).error).toBeNull();
        const pipeline = (status: string, finished_at: string) =>
          post("gitlab", "Pipeline Hook", {
            project,
            object_attributes: { id: 87, ref: "x-tinker/fix/" + item.id, sha, status, finished_at },
          });
        expect(await pipeline("failed", "2026-01-01 00:00:06 UTC")).toBe(202);
        expect(await api.work.get({ id: item.id })).toMatchObject({ status: "pr_closed", error: "CI: failure" });
        expect(await post("gitlab", "Pipeline Hook", {
          project,
          object_attributes: { id: 88, ref: "release", sha, status: "success", finished_at: "2026-01-01 00:00:08 UTC" },
        })).toBe(202);
        expect(await api.work.get({ id: item.id })).toMatchObject({ status: "pr_closed", error: "CI: failure" });
        expect(await tagPipeline(803, "x-tinker/fix/" + item.id, "success")).toBe(202);
        expect((await api.work.get({ id: item.id })).error).toBe("CI: failure");
        expect(await pipeline("success", "2026-01-01 00:00:09 UTC")).toBe(202);
        expect(await pipeline("failed", "2026-01-01 00:00:06 UTC")).toBe(202);
        expect(await api.work.get({ id: item.id })).toMatchObject({ status: "pr_closed", error: null });
        expect(await post("gitlab", "Merge Request Hook", {
          project,
          object_attributes: { ...attributes, id: 88, iid: 88, url, action: "reopen", updated_at: "2026-01-01 00:00:10 UTC" },
        })).toBe(202);
        expect(await api.work.get({ id: item.id })).toMatchObject({ status: "pr_open", error: null });
      }
    }
    // Same repository ID and Issue number across hosts must have independent timelines.
    const late = { ...ticket, id: 902, number: 902, html_url: remote + "/issues/902" };
    for (const [action, updated_at] of [["closed", "2026-05-05T10:00:04Z"], ["opened", "2026-05-05T10:00:01Z"]]) {
      expect(await post("github", "issues", {
        repository, action, sender: { id: 42 }, issue: { ...late, updated_at },
      })).toBe(202);
    }
    expect(await db.select().from(workItems).where(eq(workItems.url, late.html_url))).toHaveLength(0);
    expect((await poll({action: "claim"})).job).toBeNull();
    const labIssue = project.web_url + "/-/issues/902";
    for (const [action, updated_at] of [["open", "2026-05-05 10:00:02 UTC"], ["close", "2026-05-05 10:00:01 UTC"]]) {
      expect(await post("gitlab", "Issue Hook", { project, object_attributes: {
        ...attributes, action, updated_at, id: 902, iid: 902, url: labIssue,
      }})).toBe(202);
    }
    expect(await db.select().from(workItems).where(eq(workItems.url, labIssue))).toMatchObject([{ status: "received" }]);
    const reopen = () => post("gitlab", "Issue Hook", { project, object_attributes: {
      ...attributes, action: "reopen", updated_at: "2026-05-05 10:00:03 UTC", id: 902, iid: 902, url: labIssue,
    }});
    expect(await reopen()).toBe(202);
    const [reopened] = await db.select().from(workItems).where(eq(workItems.url, labIssue));
    await api.work.approve({ id: reopened.id });
    expect(await reopen()).toBe(202);
    const claimed = (await poll({ action: "claim" })).job;
    expect(claimed?.itemId).toBe(reopened.id);
    await poll({ action: "failure", id: claimed.id, reason: "verify" });
    expect(await reopen()).toBe(202);
    expect(await api.work.get({ id: reopened.id })).toMatchObject({ status: "failed", error: "verify" });
    for (const [index, change] of ["retry", "unlabeled", "missing-label", "missing-rule", "policy"].entries()) {
      const number = 930 + index;
      const current = { ...ticket, id: number, number, html_url: remote + "/issues/" + number };
      const labels = [...ticket.labels, { name: "triage" }, { name: "docs" }, { name: "low" }];
      expect(await post("github", "issues", {
        repository, action: "opened", sender: { id: 42 },
        issue: change === "retry" ? { ...current, labels } : current,
      })).toBe(202);
      await Bun.sleep(100);
      const removeOtherLabel = () => post("github", "issues", {
        repository, action: "unlabeled", label: labels.pop(), issue: { ...current, labels },
      });
      if (change === "retry") expect(await removeOtherLabel()).toBe(202);
      const first = (await poll({ action: "claim" })).job;
      expect(first).toBeTruthy();
      expect(first.rule.label).toBe("auto-dev");
      const input = { id: first.itemId };
      if (change === "retry") {
        expect(await removeOtherLabel()).toBe(202);
        expect(await poll({ action: "progress", id: first.id, phase: "editing", base: sha })).toEqual({ cancel: false });
      }
      await poll({ action: "failure", id: first.id, reason: "verify" });
      if (change === "retry") {
        expect(await removeOtherLabel()).toBe(202);
        expect(await api.work.get(input)).toMatchObject({ status: "failed", approvalRule: first.rule });
        await api.work.retry(input);
        const second = (await poll({ action: "claim" })).job;
        expect(second.id).not.toBe(first.id);
        expect(second.rule).toEqual(first.rule);
        expect(second.issueDigest).toBe(first.issueDigest);
        await poll({ action: "failure", id: second.id, reason: "issue_unverified" });
      } else if (change !== "policy") {
        expect(await post("github", "issues", {
          repository, action: "unlabeled",
          label: change === "missing-label" ? undefined : { name: change === "unlabeled" ? "auto-dev" : "low" },
          issue: change === "missing-label" ? current : { ...current, labels: [] },
        })).toBe(202);
      } else {
        await api.projects.update({ id: "github", issueRule: null });
        await expect(api.work.retry(input)).rejects.toMatchObject({ code: "CONFLICT" });
        await api.projects.update({ id: "github", issueRule: { authorId: "42", label: "auto-dev" } });
      }
      const row = await api.work.get(input);
      expect(row).toMatchObject({ status: "received", dispatchRunId: null, approvalRule: null });
      expect(row.previousRuns[0].error).toBe("verify");
      await expect(api.work.retry(input)).rejects.toMatchObject({ code: "CONFLICT" });
      expect((await poll({ action: "claim" })).job).toBeNull();
    }
    for (const [index, change] of ["edited", "closed", "policy", "queued-policy"].entries()) {
      const number = 920 + index;
      if (change === "queued-policy") {
        await api.projects.update({ id: "github", issueRule: { authorId: "42", label: "auto-dev" } });
      }
      const current = { ...ticket, id: number, number, html_url: remote + "/issues/" + number };
      expect(await post("github", "issues", {
        repository, action: "opened", sender: { id: 42 }, issue: current,
      })).toBe(202);
      await Bun.sleep(100);
      if (change === "queued-policy") {
        const [queuedAuto] = await db.select().from(workItems).where(eq(workItems.url, current.html_url));
        expect(queuedAuto.status).toBe("running");
        await api.projects.update({ id: "github", issueRule: null });
        expect((await poll({ action: "claim" })).job).toBeNull();
        expect(await api.work.get({ id: queuedAuto.id })).toMatchObject({
          status: "received", dispatchRunId: null, approvalRule: null,
        });
        await expect(api.work.retry({ id: queuedAuto.id })).rejects.toMatchObject({ code: "CONFLICT" });
        continue;
      }
      const active = (await poll({ action: "claim" })).job;
      expect(active.rule.label).toBe("auto-dev");
      const progress = (phase: string) => poll({ action: "progress", phase, id: active.id, base: sha });
      expect(await progress("editing")).toEqual({ cancel: false });
      if (change === "policy") {
        await api.projects.update({ id: "github", issueRule: null });
      } else {
        expect(await post("github", "issues", {
          repository, action: change, issue: { ...current, body: "Revised" },
        })).toBe(202);
      }
      expect(await progress("publishing")).toEqual({ cancel: true });
      expect(await poll({ action: "failure", id: active.id, reason: "cancelled" })).toEqual({ settled: true });
      expect(await api.work.get({ id: active.itemId })).toMatchObject({
        status: change === "closed" ? "rejected" : "received", dispatchRunId: null, approvalRule: null,
      });
      await expect(api.work.retry({ id: active.itemId })).rejects.toMatchObject({ code: "CONFLICT" });
    }
  } finally {
    await db.$client.close();
    if (old === undefined) delete process.env.CONFIG_ROOT;
    else process.env.CONFIG_ROOT = old;
    await rm(dir, { recursive: true, force: true });
  }
}, 30000);
