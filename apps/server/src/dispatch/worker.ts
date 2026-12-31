import { reviewState, recoverReviews, retireReviews } from "../repository-events/review-state.js";
import type { EventTransaction } from "../repository-events/store.js";
import { reviewProvider, sourceProvider, itemRepository, matchesSelection, matchesWorkItemRepository, remoteIdentity } from "../repository-events/repository-scope.js";
import { ciFeedback } from "../repository-events/ci-feedback.js";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { getDb, workerRuns as runs, workers, workItems } from "@xartifact/x-tinker-db";
import { dispatchHarnesses, loadConfig, type ProjectConfig } from "@xartifact/x-tinker-shared";
import { and, asc, desc, eq, exists, gt, inArray, notInArray, sql } from "drizzle-orm";
import {
  claimDispatch,
  resetIssueFailure,
  retireFailedCiDispatch,
  recordDispatchBlocker,
  type WorkItemRecord,
} from "../work-items/store.js";
import { verifiedRepositoryIds } from "../repository-events/store.js";

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const token = () => randomBytes(32).toString("hex");
const terminal = ["failed", "pr_open"];
const stages = z.enum(["preparing", "editing", "verifying", "publishing", "waiting"]);
const progressOrder: string[] = ["preparing", "editing", "verifying", "waiting", "resuming", "publishing"];
const sha = z.string().regex(/^[0-9a-f]{40}$/);
const agents = z.array(z.enum(dispatchHarnesses)).max(4);
const message = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("heartbeat"),
    policies: z.array(z.union([z.literal("invalid"), z.string().regex(/^[A-Za-z0-9_-]{43}$/)])).max(161).optional(),
    agents,
    pauseReason: z.enum(["worker_storage_low", "worker_invalid_limit", "worker_storage_unknown", "worker_recovery_pending"]).optional(),
  }),
  z.object({ action: z.literal("claim"), claimId: z.string().uuid().optional(), agents: agents.optional() }),
  z.object({ action: z.literal("progress"), id: z.string(), phase: stages, base: sha.optional(), checkingClaimId: z.string().uuid().optional(), recoverySha: sha.optional() }),
  z.object({
    action: z.literal("success"),
    id: z.string(),
    prUrl: z.string().url().max(1024),
    commitSha: sha,
  }),
  z.object({
    action: z.literal("failure"),
    id: z.string(),
    reason: z.enum([
      "repository_unverified",
      "issue_unverified",
      "review_unverified",
      "verify_changed",
      "checkout",
      "agent",
      "verify",
      "publish",
      "cancelled",
      "configuration",
      "timeout",
      "interrupted",
    ]),
  }),
]);

const pairingLifetime = 10 * 60 * 1000;
function pendingCode() {
  return and(eq(workers.paired, false), eq(workers.revoked, false),
    gt(workers.seen, new Date(Date.now() - pairingLifetime)));
}

export async function pendingPairs() {
  const rows = await getDb().select({ id: workers.id, name: workers.name, seen: workers.seen })
    .from(workers).where(pendingCode()).orderBy(desc(workers.seen));
  return rows.map(({ id, name, seen }) => ({ id, name, expiresAt: new Date(seen.getTime() + pairingLifetime) }));
}

export async function discardPair(id: string) {
  const [row] = await getDb().update(workers).set({ revoked: true })
    .where(and(eq(workers.id, id), pendingCode())).returning({ id: workers.id });
  return !!row;
}

export async function pair(name: string) {
  const code = token();
  const [row] = await getDb()
    .insert(workers)
    .values({ name, digest: digest(code) })
    .returning({ id: workers.id });
  return { ...row, code };
}
// Node contact and progress on an individual run are separate clocks.
// Evaluate both on the server so clients agree with reconciliation.
const heartbeatExpired = (last: Date) => Date.now() - last.getTime() >= 60_000;

type PolicyNode = Pick<typeof workers.$inferSelect, "digest" | "policyKeys">;
function policyState(node: PolicyNode, projectId: string, remote: string, agent: string, verify?: string | null) {
  if (!node.policyKeys) return "unknown";
  const key = createHash("sha256").update(JSON.stringify([node.digest, projectId, remote, agent, verify || null])).digest("base64url");
  if (node.policyKeys.includes(key)) return "matched";
  return node.policyKeys.includes("invalid") ? "invalid" : "mismatch";
}

export async function nodes(project?: ProjectConfig) {
  const rows = await getDb()
    .select({ digest: workers.digest, policyKeys: workers.policyKeys, id: workers.id, name: workers.name, agents: workers.agents, pauseReason: workers.pauseReason, seen: workers.seen })
    .from(workers)
    .where(and(eq(workers.paired, true), eq(workers.revoked, false)))
    .orderBy(asc(workers.name));
  return rows.map(({ digest, policyKeys, ...node }) => ({
    ...node, online: !heartbeatExpired(node.seen),
    policy: project ? Object.fromEntries(node.agents.map(agent => [agent,
      policyState({ digest, policyKeys }, project.id, project.repo.remote, agent, project.verifyCommand)] as const)) : undefined,
  }));
}
export async function history(itemId: string) {
  const db = getDb();
  const rows = await db
    .select({
      id: runs.id,
      workerId: runs.workerId,
      name: workers.name,
      revoked: workers.revoked,
      seen: workers.seen,
      unconfirmed: sql<boolean>`${runs.claimId} is not null and not ${runs.claimConfirmed}`,
      pauseReason: workers.pauseReason,
      agents: workers.agents,
      busy: exists(db.select({ id: runs.id }).from(runs).where(and(
        eq(runs.workerId, workers.id), notInArray(runs.phase, [...terminal, "queued"]),
      ))),
      phase: runs.phase,
      agent: runs.agent,
      base: runs.base,
      resultSha: runs.resultSha,
      prUrl: runs.resultPrUrl,
      failureReason: runs.failureReason,
      created: runs.created,
      cancel: runs.cancel,
      log: runs.log,
      updated: runs.updated,
    })
    .from(runs)
    .innerJoin(workers, eq(workers.id, runs.workerId))
    .where(eq(runs.itemId, itemId))
    .orderBy(desc(runs.created));
  return rows.map(({ seen, pauseReason, agents, busy, unconfirmed, ...run }) => {
    const queued = run.phase === "queued";
    const finished = terminal.includes(run.phase);
    const workerOnline = finished ? null : !run.revoked && !heartbeatExpired(seen);
    const claimPending = run.phase === "preparing" && unconfirmed;
    let blocker: string | null = null;
    if (queued || (claimPending && !run.cancel && !run.revoked)) {
      if (!workerOnline) blocker = "worker_offline";
      else if (pauseReason) blocker = pauseReason;
      else if (!agents.includes(run.agent)) blocker = "agent_unavailable";
      // A pending claim can recover its own run even though that run occupies the node.
      else if (queued && busy) blocker = "worker_busy";
    }
    return {
      ...run, workerOnline, claimPending,
      queueReason: queued ? blocker : null,
      claimBlocker: claimPending ? blocker : null,
      progressStale: !queued && !finished && heartbeatExpired(run.updated),
    };
  });
}
export async function reconcile(id: string, expectedPhase?: string) {
  return getDb().transaction(async (tx) => {
    const [run] = await tx
      .select({
        phase: runs.phase,
        itemId: runs.itemId,
        updated: runs.updated,
        revoked: workers.revoked,
        log: runs.log,
        issueFailureStatus: runs.issueFailureStatus,
      })
      .from(runs)
      .innerJoin(workers, eq(workers.id, runs.workerId))
      .where(eq(runs.id, id))
      .for("update", { of: runs });
    if (
      !run ||
      (expectedPhase !== undefined && expectedPhase !== run.phase) ||
      run.phase === "queued" ||
      terminal.includes(run.phase) ||
      (!run.revoked && !heartbeatExpired(run.updated))
    )
      return false;
    const now = new Date();
    await tx
      .update(runs)
      .set({
        phase: "failed",
        cancel: true,
        failureReason: "admin_stopped",
        updated: now,
        log: [...run.log, now.toISOString() + " admin confirmed stopped"],
      })
      .where(eq(runs.id, id));
    await tx
      .update(workItems)
      .set({ status: "failed", error: "Worker stopped (admin confirmed)", updatedAt: now })
      .where(and(eq(workItems.status, "running"), eq(workItems.dispatchRunId, id)));
    if (run.phase === "publishing") await retireFailedCiDispatch(tx, id, run.itemId);
    if (run.issueFailureStatus) await resetIssueFailure(tx, id, run.issueFailureStatus);
    return true;
  });
}
// Record control decisions atomically without advancing the active Worker's
// progress timestamp used for offline reconciliation.
function controlLog(now: Date, event: "admin confirmed publication" | "admin requested stop") {
  return sql`${runs.log} || jsonb_build_array(${now.toISOString() + " " + event}::text)`;
}

// Both controls require a node that can still poll. Keep the check in the
// UPDATE so a stale management page cannot record an undeliverable request.
function canReceiveControl() {
  return inArray(runs.workerId, getDb().select({ id: workers.id }).from(workers)
    .where(and(eq(workers.paired, true), eq(workers.revoked, false))));
}

export async function resume(id: string, expectedPhase?: string) {
  if (expectedPhase !== undefined && expectedPhase !== "waiting") return false;
  const now = new Date();
  const rows = await getDb()
    .update(runs)
    .set({ phase: "resuming", log: controlLog(now, "admin confirmed publication") })
    .where(and(eq(runs.id, id), eq(runs.phase, "waiting"), eq(runs.cancel, false), canReceiveControl()))
    .returning({ id: runs.id });
  return !!rows.length;
}
export async function stop(id: string, expectedPhase?: string) {
  return getDb().transaction(async (tx) => {
    const now = new Date();
    const [r] = await tx
      .update(runs)
      .set({
        cancel: true,
        log: sql`case when ${runs.cancel} then ${runs.log} else ${controlLog(now, "admin requested stop")} end`,
      })
      .where(and(eq(runs.id, id), expectedPhase ? eq(runs.phase, expectedPhase) : undefined,
        notInArray(runs.phase, terminal), canReceiveControl()))
      .returning();
    if (r?.phase === "queued") {
      await tx.update(runs).set({ phase: "failed", failureReason: "cancelled", updated: now }).where(eq(runs.id, id));
      await tx
        .update(workItems)
        .set({ status: "failed", error: "cancelled", updatedAt: now })
        .where(eq(workItems.dispatchRunId, id));
    }
    return !!r;
  });
}
export async function revokeNode(id: string) {
  return getDb().transaction(async (tx) => {
    const [node] = await tx.update(workers).set({ revoked: true })
      .where(and(eq(workers.id, id), eq(workers.paired, true), eq(workers.revoked, false)))
      .returning({ id: workers.id });
    if (!node) return false;
    const now = new Date();
    const rows = await tx
      .update(runs)
      .set({ phase: "failed", cancel: true, failureReason: "worker_revoked", updated: now })
      .where(and(eq(runs.workerId, id), eq(runs.phase, "queued")))
      .returning({ id: runs.id });
    if (rows.length)
      await tx
        .update(workItems)
        .set({ status: "failed", error: "Worker revoked before pickup", updatedAt: now })
        .where(
          inArray(
            workItems.dispatchRunId,
            rows.map((r) => r.id),
          ),
        );
    return true;
  });
}
export { remoteIdentity } from "../repository-events/repository-scope.js";

// Read the source binding on both claim and report, including runs queued
// before provider checks were introduced. Runtime repairs may lack a forge ID.
async function sourceBinding(tx: EventTransaction, itemId: string, remote: string) {
  const [item] = await tx.select({ repositoryId: workItems.repositoryId })
    .from(workItems).where(eq(workItems.id, itemId));
  const id = item?.repositoryId ?? null;
  return { repositoryId: id, provider: sourceProvider(id, remote) };
}

export async function enqueue(
  project: ProjectConfig,
  item: WorkItemRecord,
  retry: boolean,
  prompt: (w: WorkItemRecord, p: ProjectConfig) => string,
) {
  const { id, agent } = project.worker!;
  const result = await getDb().transaction(async (tx) => {
    const [node] = await tx
      .select()
      .from(workers)
      .where(and(eq(workers.id, id), eq(workers.revoked, false), eq(workers.paired, true)));
    if (node?.pauseReason) return node.pauseReason;
    if (!node || !node.agents.includes(agent)) return "Worker or agent unavailable";
    const policy = policyState(node, project.id, project.repo.remote, agent, project.verifyCommand);
    if (policy === "mismatch" || policy === "invalid") return "worker_policy_" + policy;
    if (!item.branch || !matchesWorkItemRepository(project.repo, item))
      return "Missing branch or repository binding changed";
    if (item.source !== "issue" && !sha.safeParse(item.commitSha).success) return "Missing source commit";
    const runId = "worker-" + randomUUID();
    const row = await claimDispatch(item, retry, { tx, runId, selectedRepository: project.repo.selectedRepository });
    if (!row) return "Work item changed";
    await tx.insert(runs).values({
      id: runId,
      itemId: item.id,
      workerId: id,
      agent,
      task: {
        runtimeRepositoryId: row.source === "runtime" ? row.repositoryId : undefined,
        projectId: project.id,
        remote: project.repo.remote,
        branch: row.branch,
        commitSha: row.commitSha,
        reviewUrl: row.source === "issue" && row.commitSha ? row.url : null,
        review: row.reviewId ? { id: row.reviewId, bodyDigest: digest(row.body ?? "") } : undefined,
        prompt: prompt(row, project),
        verify: project.verifyCommand || null,
        issue: row.source === "issue" ? row.url : null,
        rule: row.approvalRule,
        issueDigest:
          row.approvalRule ? digest(JSON.stringify([row.title, row.body ?? ""])) : undefined,
      },
    });
    return { dispatched: true, runId };
  });
  if (typeof result !== "string") return result;
  await recordDispatchBlocker(item, result);
  return { dispatched: false, runId: null, reason: result };
}

type Binding = {
  runtimeRepositoryId?: string | null;
  projectId: string;
  remote: string;
  verify: string | null;
  rule?: ProjectConfig["issueRule"];
};

async function bindingMatches(
  tx: EventTransaction,
  task: Binding,
  run: Pick<typeof runs.$inferSelect, "workerId" | "agent" | "itemId">,
  sourceId?: string | null,
) {
  const { workerId, agent } = run;
  const p = (await loadConfig(process.env.CONFIG_ROOT ?? process.cwd())).projects.find(
    (x) => x.id === task.projectId,
  );
  if (p?.repo.selectedRepository) {
    // Read the original item even for jobs queued before the selection existed.
    const id = sourceId === undefined ? (await sourceBinding(tx, run.itemId, task.remote)).repositoryId : sourceId;
    if (!matchesSelection(p.repo, id)) return false;
  }
  // null is an explicitly unbound runtime attempt. Do not silently change
  // its checkout identity if the first receipt arrives while it is queued.
  if (task.runtimeRepositoryId !== undefined) {
    const ids = await verifiedRepositoryIds(tx, task.projectId, task.remote, p?.repo.selectedRepository);
    if (task.runtimeRepositoryId === null ? ids.size !== 0 :
        ids.size !== 1 || !ids.has(task.runtimeRepositoryId)) return false;
  }
  return (
    p?.executionMode === "worker" &&
    p.worker?.id === workerId &&
    p.worker.agent === agent &&
    (p.verifyCommand || null) === task.verify &&
    p.repo.remote === task.remote &&
    (!task.rule || (p.issueRule?.authorId === task.rule.authorId && p.issueRule.label === task.rule.label))
  );
}

export function nativeRouter() {
  const router = new Hono();
  router.use("*", bodyLimit({ maxSize: 8192 }));
  router.post("/pair", async (c) => {
    const code = c.req.header("Authorization")?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
    if (!code) return c.json({ error: "Unauthorized" }, 401);
    const secret = token();
    const [node] = await getDb()
      .update(workers)
      .set({ paired: true, digest: digest(secret), seen: new Date() })
      .where(and(eq(workers.digest, digest(code)), pendingCode()))
      .returning({ id: workers.id });
    return node
      ? c.json({ ...node, secret }, 200, { "Cache-Control": "no-store" })
      : c.json({ error: "Invalid or expired code" }, 401);
  });
  router.post("/poll", async (c) => {
    const secret = c.req.header("Authorization")?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
    if (!secret) return c.json({ error: "Unauthorized" }, 401);
    const parsed = message.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "Invalid request" }, 400);
    const m = parsed.data;
    if (m.action === "heartbeat" && m.pauseReason && m.agents.length)
      return c.json({ error: "Paused workers cannot advertise agents" }, 400);
    const result = await getDb().transaction(async (tx) => {
      const [node] = await tx
        .update(workers)
        .set({
          seen: new Date(),
          ...(m.action === "heartbeat" ? { agents: m.agents, pauseReason: m.pauseReason ?? null, policyKeys: m.policies ?? null } : {}),
        })
        .where(and(eq(workers.paired, true), eq(workers.revoked, false), eq(workers.digest, digest(secret))))
        .returning();
      if (!node) return null;
      if (m.action === "heartbeat") return { ok: true };
      if (m.action === "claim") {
        const available = node.agents.filter((agent) => !m.agents || m.agents.some((a) => a === agent));
        // Updating the authenticated node above serializes claims. A retry may
        // only recover that node's own unacknowledged delivery, never a new job.
        const [prior] = m.claimId ? await tx.select().from(runs).where(and(
          eq(runs.workerId, node.id), eq(runs.claimId, m.claimId),
        )).limit(1) : [];
        if (prior && (prior.phase !== "preparing" || prior.claimConfirmed))
          return { job: null, consumed: true };
        if (!prior) {
          if (!available.length) return { job: null };
          const [busy] = await tx.select({ id: runs.id }).from(runs)
            .where(and(eq(runs.workerId, node.id), notInArray(runs.phase, [...terminal, "queued"])))
            .limit(1);
          if (busy) return { job: null };
        }
        const r = prior ?? (await tx.select().from(runs)
          .where(and(eq(runs.workerId, node.id), eq(runs.phase, "queued"), inArray(runs.agent, available)))
          .orderBy(asc(runs.created)).limit(1))[0];
        if (!r) return { job: null };
        const task = r.task as Binding;
        const { provider, repositoryId } = await sourceBinding(tx, r.itemId, task.remote);
        const policy = policyState(node, task.projectId, task.remote, r.agent, task.verify);
        // Replay must still settle an existing claim journal. The Worker rechecks
        // the current policy before accessing the repository on every attempt.
        const blocked = !prior && (policy === "mismatch" || policy === "invalid");
        if (r.cancel || blocked || !(await bindingMatches(tx, task, r, repositoryId))) {
          await tx.update(runs).set({ phase: "failed", failureReason: r.cancel ? "cancelled" : "configuration", updated: new Date() }).where(eq(runs.id, r.id));
          await tx
            .update(workItems)
            .set({ status: "failed", error: r.cancel ? "cancelled" : blocked ? "worker_policy_" + policy : "Worker binding changed", updatedAt: new Date() })
            // A passing CI rerun can retire the item while the claim reply
            // is lost. Finish the attempt without reviving its retry action.
            .where(and(
              eq(workItems.id, r.itemId),
              eq(workItems.dispatchRunId, r.id),
              eq(workItems.status, "running"),
            ));
          const reset = r.issueFailureStatus ?? (!r.cancel && task.rule ? "received" : null);
          if (reset) await resetIssueFailure(tx, r.id, reset);
          return prior ? { job: null, consumed: true } : { job: null };
        }
        if (!available.some(agent => agent === r.agent)) return { job: null };
        if (!prior) await tx.update(runs).set({
          phase: "preparing", claimId: m.claimId ?? null, updated: new Date(),
        }).where(eq(runs.id, r.id));
        const { runtimeRepositoryId: _binding, ...payload } = task;
        return { job: { ...payload, provider, repositoryId: repositoryId?.split("|").at(-1), id: r.id, itemId: r.itemId, agent: r.agent } };
      }
      const [r] = await tx
        .select()
        .from(runs)
        .where(and(eq(runs.workerId, node.id), eq(runs.id, m.id)));
      if (!r || r.phase === "queued") return { error: "Not claimed" };
      if (m.action === "progress" && m.recoverySha) {
        // A recovery probe may not advance a run or bypass the approval gate.
        if (m.phase !== "publishing" || m.checkingClaimId || m.base)
          return { error: "Invalid publication recovery" };
        if (terminal.includes(r.phase)) {
          if (r.phase !== "pr_open" || r.resultSha !== m.recoverySha || !r.resultPrUrl)
            return { error: "Publication conflicts with settled run" };
          return { settled: true, commitSha: r.resultSha, prUrl: r.resultPrUrl };
        }
        if (r.phase !== "publishing") return { error: "Publication not started" };
      }
      if (terminal.includes(r.phase)) {
        // Only the original delivery permits cleanup, even after a later dispatch.
        if (m.action === "success" &&
            (r.phase !== "pr_open" || r.resultSha !== m.commitSha || r.resultPrUrl !== m.prUrl))
          return { error: "Publication conflicts with settled run" };
        return { settled: true };
      }
      const now = new Date();
      const expectedBase = (r.task as { commitSha?: string | null }).commitSha;
      if (m.action === "progress") {
        // A read-only check cannot acknowledge delivery or advance the run.
        // Ignore delayed checks once checkout has started.
        if (m.checkingClaimId) {
          if (m.checkingClaimId !== r.claimId || m.phase !== "preparing" || m.base !== undefined)
            return { error: "Invalid claim check" };
          if (r.claimConfirmed || r.phase !== "preparing") return { cancel: r.cancel };
        }
        if (r.cancel) return { cancel: true };
        const task = r.task as Binding;
        // Recheck the server-side binding even for manually approved jobs.
        // Preserve automatic rule checks. A manual publication may already have written remotely.
        const checkBinding = task.rule || r.phase !== "publishing";
        if ((task.rule && r.issueFailureStatus) ||
            (checkBinding && !(await bindingMatches(tx, task, r)))) {
          await tx
            .update(runs)
            .set({
              cancel: true,
              issueFailureStatus: r.issueFailureStatus ?? (task.rule ? "received" : null),
              updated: now,
            })
            .where(eq(runs.id, r.id));
          return { cancel: true };
        }
        if (m.checkingClaimId) {
          await tx.update(runs).set({ updated: now }).where(eq(runs.id, r.id));
          return { cancel: false };
        }
        const base = m.base ?? r.base;
        if (base && ((r.base && base !== r.base) || (expectedBase && base !== expectedBase)))
          return { error: "Base mismatch" };
        if (!base && m.phase !== "preparing") return { error: "Missing checkout base" };
        if (r.phase === "resuming" && m.phase === "waiting") {
          // The CLI keeps reporting waiting until it receives the resume reply
          // and finishes rechecking the verified workspace.
          await tx.update(runs).set({ updated: now }).where(eq(runs.id, r.id));
          return { resume: true, cancel: false };
        }
        // Stale heartbeats must not clear the confirmation gate or regress publication.
        if (progressOrder.indexOf(m.phase) < progressOrder.indexOf(r.phase)) return { cancel: false };
        if (r.phase === "waiting" && m.phase === "publishing") return { error: "Awaiting approval" };
        const log = r.log;
        if (r.phase !== m.phase) log.push(now.toISOString() + " " + m.phase);
        await tx
          .update(runs)
          .set({ phase: m.phase, base, log: log.slice(-80), updated: now, claimConfirmed: true })
          .where(eq(runs.id, r.id));
        return { cancel: r.cancel };
      }
      let published: "pr_open" | "merged" | "pr_closed" = "pr_open";
      let ciError: string | null = null;
      let advancedReview = false;
      if (m.action === "success") {
        if (!r.base || (expectedBase && r.base !== expectedBase))
          return { error: "Unverified checkout base" };
        if (r.phase !== "publishing") return { error: "Publication not started" };
        const task = r.task as {
          remote: string;
          reviewUrl?: string;
          branch: string;
          projectId: string;
          commitSha?: string;
        };
        const repo = remoteIdentity(task.remote);
        const provider = reviewProvider(repo, m.prUrl);
        if (!repo || !provider) return { error: "Invalid PR" };
        const { provider: expectedProvider, repositoryId } = await sourceBinding(tx, r.itemId, task.remote);
        if (expectedProvider && provider !== expectedProvider) return { error: "PR provider mismatch" };
        published = await reviewState(tx, task.projectId, provider, m.prUrl, repositoryId);
        const publishedBranch = task.reviewUrl ? task.branch : "x-tinker/fix/" + r.itemId;
        ciError = (await ciFeedback(tx, task.projectId, repo, m.commitSha, provider, repositoryId)).errorFor(publishedBranch);
        if (task.reviewUrl) {
          if (m.prUrl !== task.reviewUrl || !task.commitSha || !task.branch.startsWith("x-tinker/fix/"))
            return { error: "Review target mismatch" };
          // Keep the originating item on the new head while retaining each review attempt's own SHA.
          const [advanced] = await tx
            .update(workItems)
            .set({ resultSha: m.commitSha, error: ciError, updatedAt: now })
            .where(
              and(
                eq(workItems.id, task.branch.slice("x-tinker/fix/".length)),
                eq(workItems.projectId, task.projectId),
                itemRepository(repositoryId),
                eq(workItems.prUrl, task.reviewUrl),
                sql`lower(${workItems.resultSha}) = ${task.commitSha.toLowerCase()}`,
                inArray(workItems.status, ["pr_open", "pr_closed", "merged"]),
              ),
            )
            .returning({ status: workItems.status });
          if (advanced) {
            // A close or merge can supersede the review between push and acknowledgement.
            // Preserve the parent lifecycle even if its webhook has since expired.
            advancedReview = true;
            if (advanced.status === "pr_closed" || advanced.status === "merged") published = advanced.status;
            await retireReviews(tx, task.projectId, task.reviewUrl, repositoryId, {
              oldHead: task.commitSha,
              publishedItem: r.itemId,
            });
          }
        }
        if (provider === "github" && published === "pr_open" && (!task.reviewUrl || advancedReview)) {
          await recoverReviews(
            tx,
            task.projectId,
            task.remote,
            repo,
            m.prUrl,
            publishedBranch,
            m.commitSha,
            repositoryId,
          );
        }
      }
      const phase = m.action === "success" ? "pr_open" : "failed";
      await tx
        .update(workItems)
        .set({
          status: m.action === "success" ? published : "failed",
          ciPassedDuringDispatch: m.action === "success" ? false : undefined,
          updatedAt: now,
          error: m.action === "failure" ? m.reason : ciError,
          prUrl: m.action === "success" ? m.prUrl : null,
          resultSha: m.action === "success" ? m.commitSha : null,
        })
        .where(
          and(
            eq(workItems.dispatchRunId, r.id),
            advancedReview
              ? inArray(workItems.status, ["running", "superseded"])
              : eq(workItems.status, "running"),
          ),
        );
      if (m.action === "failure") {
        if (r.phase === "publishing") await retireFailedCiDispatch(tx, r.id, r.itemId);
        const unverified = m.reason === "issue_unverified" && (r.task as { rule?: unknown }).rule;
        const decision = r.issueFailureStatus ?? (unverified ? "received" : null);
        if (decision) await resetIssueFailure(tx, r.id, decision);
      }
      await tx
        .update(runs)
        .set({
          phase,
          updated: now,
          resultSha: m.action === "success" ? m.commitSha : null,
          resultPrUrl: m.action === "success" ? m.prUrl : null,
          failureReason: m.action === "failure" ? m.reason : null,
        })
        .where(eq(runs.id, r.id));
      return { settled: true };
    });
    if (result === null) return c.json({ error: "Unauthorized" }, 401);
    return c.json(result, "error" in result ? 409 : 200);
  });
  return router;
}
