import { ciFeedback } from "../repository-events/ci-feedback.js";
import { recoverReviews, reviewState } from "../repository-events/review-state.js";
import { remoteIdentity, reviewProvider, sourceProvider } from "../repository-events/repository-scope.js";
import { createHash } from "node:crypto";
import { forgeReference, matchesSearch, beforeCursor, cursorTime, page } from "../pagination.js";
import { verifiedRepositoryIds, type EventTransaction } from "../repository-events/store.js";
import { getDb, workItems, workHistory,workerRuns, repositoryEvents } from "@xartifact/x-tinker-db";
import type { RepoConfig, RepositoryEventDetails, CiFixPolicy, WorkItemSource, WorkItemStatus } from "@xartifact/x-tinker-shared";
import { ciWorkItemKey, issueWorkItemKey, legacyCiWorkItemKey, xcartWorkItemKey } from "@xartifact/x-tinker-shared";
import { and, or, lt, sql, getTableColumns, desc, eq, inArray, isNotNull, isNull } from "drizzle-orm";

export interface CiOutcome {
  projectId: string;
  repositoryId: string;
  ciSource?: RepositoryEventDetails["ciSource"];
  attempt?: number;
  priorFailure?: RepositoryEventDetails;
  occurredAt?: string;
  workflowName: string;
  workflowId?: string;
  runId: string;
  conclusion: string;
  needsAttention: boolean;
  title: string;
  url: string;
  branch?: string;
  commitSha?: string;
  remote: string;
  policy: CiFixPolicy;
  /**
   * Why this project cannot dispatch, or null when it can. Decided by the
   * caller, because only it can read the project config and the process env.
   */
  dispatchBlocker: string | null;
}

export interface WorkItemRecord {
  connectRun?: NonNullable<typeof workItems.$inferSelect.connectRun>;
  decisionVersion: string;
  reviewId?: string;
  id: string;
  projectId: string;
  source: WorkItemSource;
  sourceEventId: string | null;
  status: WorkItemStatus;
  title: string;
  url: string;
  /** The Issue body a dispatched Issue run is started from. */
  body: string | null;
  branch: string | null;
  commitSha: string | null;
  remote: string;
  policy: CiFixPolicy;
  repositoryId: string | null;
  workflowName: string | null;
  runId: string | null;
  /** x-arbiter run id for the dispatched fix, once the node accepted it. */
  dispatchRunId: string | null;
  dispatchPending:boolean;
  approvalRule:(typeof workItems.$inferSelect)["approvalRule"];
  previousRuns: (typeof workItems.$inferSelect)["previousRuns"];
  xcartProductId: string | null;
  prUrl: string | null;
  resultSha: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

const openForRetry: WorkItemStatus[] = ["received", "approved", "rejected", "superseded"];
const waiting: WorkItemStatus[] = ["received", "approved"];

// Include content as well as time: multiple edits may share a millisecond.
function decisionVersion(row: typeof workItems.$inferSelect) {
  return createHash("sha256").update(JSON.stringify([
    row.id, row.projectId, row.status, row.updatedAt, row.title, row.body, row.url,
    row.branch, row.commitSha, row.remote, row.runId, row.dispatchRunId,
    ...(row.source === "xcart_task" ? [row.xcartProductId] : []),
    // The database supplies a revision on the first change to any work item.
    ...(row.decisionRevision ? [row.decisionRevision] : []),
  ])).digest("hex");
}

export function rowOf(row: typeof workItems.$inferSelect): WorkItemRecord {
  return {
    ...(row.connectRun ? { connectRun: row.connectRun } : {}),
    decisionVersion: decisionVersion(row),
    reviewId: row.idempotencyKey.match(/^review:.+:([1-9][0-9]*)$/)?.[1],
    id: row.id,
    projectId: row.projectId,
    source: row.source,
    sourceEventId: row.sourceEventId,
    status: row.status,
    title: row.title,
    url: row.url,
    body: row.body,
    branch: row.branch,
    // SDK events and existing rows retain the supplied spelling. Both executors
    // receive the canonical Git object ID without changing the decision token.
    commitSha: row.commitSha?.toLowerCase() ?? null,
    remote: row.remote,
    policy: row.policy,
    repositoryId: row.repositoryId,
    workflowName: row.workflowName,
    runId: row.runId,
    dispatchRunId: row.dispatchRunId,
    dispatchPending:row.dispatchPending,
    approvalRule:row.approvalRule,
    previousRuns: row.previousRuns,
    xcartProductId: row.xcartProductId,
    prUrl: row.prUrl,
    resultSha: row.resultSha?.toLowerCase() ?? null,
    error: row.error,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

// Claim, progress and CI projection share the database transaction boundary.
// Once publishing starts the remote may already have changed. Keep that run
// attached so the Worker can report or recover the actual delivery.
async function retirePassedCi(tx: EventTransaction, item: typeof workItems.$inferSelect) {
  const now = new Date();
  // A remote executor can already be publishing before its POST returns.
  // Keep it attached until refusal or settlement, even across restarts.
  if (!waiting.includes(item.status)) {
    const runId = item.dispatchRunId;
    if (!["running", "failed"].includes(item.status) || !(runId || item.dispatchAttemptId)) return;
    if (runId?.startsWith("worker-")) {
      const target = and(eq(workerRuns.id, runId), eq(workerRuns.itemId, item.id));
      const [cancelled] = await tx.update(workerRuns).set({
        cancel: true,
        updated: now,
        phase: sql`case when ${workerRuns.phase} = 'queued' then 'failed' else ${workerRuns.phase} end`,
      }).where(and(target,
        inArray(workerRuns.phase, ["queued", "preparing", "editing", "verifying", "waiting", "resuming", "failed"]),
      )).returning({ id: workerRuns.id });
      if (!cancelled) {
        // Publication may have started while cancellation was being attempted.
        const [publishing] = await tx.select({ id: workerRuns.id }).from(workerRuns)
          .where(and(target, eq(workerRuns.phase, "publishing")));
        if (publishing && item.status === "running") {
          await tx.update(workItems).set({ ciPassedDuringDispatch: true }).where(eq(workItems.id, item.id));
        }
        return;
      }
    } else if (item.status === "running") {
      await tx.update(workItems).set({ ciPassedDuringDispatch: true }).where(eq(workItems.id, item.id));
      return;
    }
  }
  await tx.update(workItems).set({
    status: "superseded", dispatchPending: false, updatedAt: now,
  }).where(and(eq(workItems.id, item.id), eq(workItems.status, item.status)));
}

// Record failure before superseding so both transitions remain in history.
export async function retireFailedCiDispatch(tx: EventTransaction, runId: string, itemId: string) {
  const [retired] = await tx.update(workItems).set({
    status: "superseded", dispatchPending: false, ciPassedDuringDispatch: false, updatedAt: new Date(),
  }).where(and(
    eq(workItems.id, itemId), eq(workItems.dispatchRunId, runId), eq(workItems.source, "ci_run"),
    eq(workItems.status, "failed"), eq(workItems.ciPassedDuringDispatch, true),
  )).returning();
  return retired;
}

/**
 * Applies one CI run outcome.
 *
 * Returns the id of an item that is now due for dispatch, or null. Dispatch
 * itself is the caller's job: this module owns rows, not network calls, and the
 * caller is the only place that can read the project config and the process
 * environment.
 */
export async function applyCiOutcome(tx: EventTransaction, input: CiOutcome): Promise<{ dispatchId: string | null }> {
  if (!input.commitSha) return { dispatchId: null };
  const success = input.conclusion === "success";
  if (!success && (!input.needsAttention || input.policy === "off")) return { dispatchId: null };
  const nameOrIdKey = ciWorkItemKey(input.repositoryId, input.workflowName, input.commitSha, input.workflowId, input.branch);
  const sameBranch = input.branch !== undefined ? eq(workItems.branch, input.branch) : isNull(workItems.branch);
  const oldKey = legacyCiWorkItemKey(input.repositoryId, input.workflowName, input.commitSha, input.workflowId);
  const isStatus = input.ciSource === "status";
  const key = isStatus ? "status:" + nameOrIdKey : nameOrIdKey;
  // Older deliveries preserved hex casing inside the key. Rebuild exact keys
  // to keep workflow names, repository IDs and branches case-sensitive.
  const variants = await tx.select({
    id: workItems.id, key: workItems.idempotencyKey, sha: workItems.commitSha, url: workItems.url,
  }).from(workItems).where(and(
    eq(workItems.projectId, input.projectId), eq(workItems.repositoryId, input.repositoryId),
    eq(workItems.source, "ci_run"), sameBranch,
    sql`lower(${workItems.commitSha}) = ${input.commitSha} AND ${workItems.commitSha} <> ${input.commitSha}`,
  )).orderBy(desc(workItems.updatedAt));
  for (const prior of variants) {
    const sha = prior.sha!;
    const branchKey = ciWorkItemKey(input.repositoryId, input.workflowName, sha, input.workflowId, input.branch);
    const legacy = legacyCiWorkItemKey(input.repositoryId, input.workflowName, sha, input.workflowId);
    if (![branchKey, legacy, "status:" + branchKey].includes(prior.key)) continue;
    const status = prior.key.startsWith("status:") ||
      (input.repositoryId.startsWith("gitea|") && prior.url.toLowerCase().endsWith("/commit/" + input.commitSha));
    const normalized = status ? "status:" + nameOrIdKey : nameOrIdKey;
    await tx.update(workItems).set({ idempotencyKey: normalized, commitSha: input.commitSha }).where(and(
      eq(workItems.id, prior.id),
      sql`NOT EXISTS (SELECT 1 FROM ${workItems} WHERE ${workItems.idempotencyKey} = ${normalized})`,
    ));
  }
  // Older Gitea statuses shared the name key with Actions. Move a matching
  // status first, even if a workflow is delivered before the next status.
  // The adapter always builds the commit URL itself, ignoring target_url.
  if (!input.workflowId && input.repositoryId.startsWith("gitea|")) {
    const statusKey = "status:" + nameOrIdKey;
    const [prior] = await tx.select({ id: workItems.id, key: workItems.idempotencyKey })
      .from(workItems).where(and(
        eq(workItems.projectId, input.projectId), sameBranch,
        inArray(workItems.idempotencyKey, [statusKey, nameOrIdKey, oldKey]),
        sql`lower(${workItems.url}) LIKE ${"%/commit/" + input.commitSha}`,
      )).orderBy(desc(sql`${workItems.idempotencyKey} = ${statusKey}`), desc(workItems.updatedAt)).limit(1);
    if (prior && prior.key !== statusKey) {
      await tx.update(workItems).set({ idempotencyKey: statusKey }).where(eq(workItems.id, prior.id));
    }
  }
  let [existing] = await tx.select().from(workItems).where(and(eq(workItems.idempotencyKey, key), sameBranch)).limit(1).for("update");
  if (!existing && !isStatus) {
    // Migrate a pre-branch key only when its original target matches this delivery.
    [existing] = await tx.update(workItems).set({ idempotencyKey: key }).where(and(
      eq(workItems.projectId, input.projectId), eq(workItems.idempotencyKey, oldKey), sameBranch,
    )).returning();
  }
  if (!existing && input.workflowId) {
    // Older installations keyed by display name. Adopt only a row whose original
    // signed run identifies this workflow, never another workflow with the same name.
    const d = repositoryEvents.details;
    const [legacy] = await tx.select({ id: workItems.id }).from(workItems)
      .innerJoin(repositoryEvents, and(
        eq(repositoryEvents.projectId, workItems.projectId),
        eq(repositoryEvents.kind, "ci_run"),
        sql`${d}->>'nativeId' = ${workItems.runId}`,
        sql`${d}->>'url' = ${workItems.url}`,
        sql`lower(${d}->>'commitSha') = lower(${workItems.commitSha})`,
        sql`${d}->>'workflowId' = ${input.workflowId}`,
      )).where(and(
        eq(workItems.projectId, input.projectId),
        eq(workItems.source, "ci_run"),
        eq(workItems.repositoryId, input.repositoryId),
        sql`lower(${workItems.commitSha}) = ${input.commitSha}`,
        sameBranch,
        sql`(starts_with(${workItems.idempotencyKey}, 'ci:') OR starts_with(${workItems.idempotencyKey}, 'ci-branch-name:'))`,
      )).orderBy(desc(workItems.updatedAt)).limit(1);
    if (legacy) {
      [existing] = await tx.update(workItems).set({ idempotencyKey: key })
        .where(eq(workItems.id, legacy.id)).returning();
    }
  }
  if (success) {
    if (existing) await retirePassedCi(tx, existing);
    return { dispatchId: null };
  }

  // A provider may assign a fresh delivery ID to the same failure. Keep
  // the consumed decision on the work item even after event retention.
  // GitLab pipelines reuse IDs and identify retries by completion time.
  const attemptKey = (event: Pick<CiOutcome, "attempt" | "occurredAt">) =>
    input.ciSource === "pipeline" && event.occurredAt
      ? "finished:" + Date.parse(event.occurredAt) : String(event.attempt ?? 1);
  const ciAttempt = attemptKey(input);
  if (existing?.runId === input.runId && existing.status !== "superseded") {
    const prior = existing.ciAttempt ?? (input.priorFailure && attemptKey(input.priorFailure));
    // If retention removed the original evidence, require a provably newer
    // attempt before consuming another approval on the same run.
    const ordinal = (key: string) => Number(key.replace(/^finished:/, ""));
    if (!prior || prior.startsWith("finished:") !== ciAttempt.startsWith("finished:") ||
        !(ordinal(ciAttempt) > ordinal(prior))) return { dispatchId: null };
  }

  // `draft_pr` never starts when the project or the service cannot dispatch:
  // the item stays `received` and the error names the missing piece.
  const blocker = input.policy === "draft_pr" ? input.dispatchBlocker : null;
  if (existing?.status === "running" && existing.ciPassedDuringDispatch) {
    // A newer failure supersedes the pass, but must not launch a second run.
    await tx.update(workItems).set({ ciPassedDuringDispatch: false }).where(eq(workItems.id, existing.id));
  }
  if (existing?.status === "running" || existing?.status === "pr_open") return { dispatchId: null };
  if (existing && !openForRetry.includes(existing.status)) return { dispatchId: null };
  // A person who already approved this SHA keeps that decision across retries,
  // including when the project cannot dispatch: the item stays `approved` with
  // the reason, and no run is started from it.
  const approvedByPerson = existing?.status === "approved";
  let automatic = blocker === null && input.policy === "draft_pr";
  if (existing && automatic && !approvedByPerson) {
    // A passing rerun may supersede the row without resolving a restore hold.
    // Only a later manual approval releases it for this workflow, branch and SHA.
    const [decision] = await tx.select({ reason: workHistory.reason }).from(workHistory)
      .where(and(eq(workHistory.workItemId, existing.id),
        inArray(workHistory.reason, ["snapshot_restore", "manual_approval"])))
      .orderBy(desc(workHistory.id)).limit(1);
    automatic = decision?.reason !== "snapshot_restore";
  }
  const status: WorkItemStatus = approvedByPerson || automatic ? "approved" : "received";
  const values = {
    projectId: input.projectId,
    source: "ci_run" as const,
    idempotencyKey: key,
    status,
    title: input.title,
    url: input.url,
    branch: input.branch,
    commitSha: input.commitSha,
    remote: input.remote,
    policy: input.policy,
    repositoryId: input.repositoryId,
    workflowName: input.workflowName,
    ciAttempt,
    runId: input.runId,
    // A run id describes the run that is live. This branch only runs for an
    // item that is not `running` or `pr_open`, so any stored id is stale.
    previousRuns: existing?.dispatchRunId && !existing.dispatchRunId.startsWith("worker-")
      ? [...existing.previousRuns, {
          runId: existing.dispatchRunId, error: existing.error, finishedAt: existing.updatedAt.toISOString(),
        }] : undefined,
    dispatchRunId: null,
    dispatchAttemptId: null,
    dispatchNode: null, dispatchNodeId: null, connectRun: null,
    ciPassedDuringDispatch: false,
    dispatchPending: blocker === null && status === "approved",
    error: blocker,
    updatedAt: new Date(),
  };
  const row = existing
    ? (await tx.update(workItems).set(values).where(eq(workItems.id, existing.id)).returning())[0]
    : (await tx.insert(workItems).values(values).returning())[0];
  return { dispatchId: blocker === null && row?.status === "approved" ? row.id : null };
}

function workSearch(term?: string) {
  // A standalone forge reference is exact. A phrase containing one remains literal text.
  const ref = forgeReference(term);
  if (ref) {
    const { number } = ref;
    const path = sql`split_part(split_part(${workItems.prUrl}, '?', 1), '#', 1)`;
    if (ref.mergeRequest) return sql`${path} ~ ${"/merge_requests/" + number + "/?$"}`;
    return or(
      and(eq(workItems.source, "issue"), sql`${workItems.idempotencyKey} LIKE ${"issue:%:" + number}`),
      sql`${path} ~ ${"/pulls?/" + number + "/?$"}`,
    );
  }
  return matchesSearch(term, workItems.id, workItems.projectId, workItems.title, workItems.branch,
    workItems.commitSha, workItems.resultSha, workItems.workflowName, workItems.runId,
    workItems.url, workItems.prUrl, workItems.dispatchRunId);
}

export async function listWorkItems(filters: {
  projectIds?: string[];
  search?: string;
  cursor?: string;
  limit: number;
  projectId?: string;
  source?: WorkItemSource;
  status?: WorkItemStatus;
}) {
  const rows = await getDb().select({ ...getTableColumns(workItems), stamp: cursorTime(workItems.updatedAt) })
    .from(workItems).where(and(
    filters.projectIds ? inArray(workItems.projectId, filters.projectIds) : undefined,
    beforeCursor(filters.cursor, workItems.updatedAt, workItems.id),
    workSearch(filters.search),
    filters.projectId === undefined ? undefined : eq(workItems.projectId, filters.projectId),
    filters.source === undefined ? undefined : eq(workItems.source, filters.source),
    filters.status === undefined ? undefined : eq(workItems.status, filters.status),
  )).orderBy(desc(workItems.updatedAt), desc(workItems.id)).limit(filters.limit + 1);
  const { items, nextCursor } = page(rows, filters.limit);
  return { items: items.map(rowOf), nextCursor };
}

export async function getWorkItem(id: string) {
  const [row] = await getDb().select().from(workItems).where(eq(workItems.id, id)).limit(1);
  return row ? rowOf(row) : null;
}

export async function decideWorkItem(id: string, decision: "approved" | "rejected", version?: string, projectIds?: string[]) {
  const allowed: WorkItemStatus[] = decision === "approved" ? ["received"] : ["received", "approved"];
  return getDb().transaction(async (tx) => {
    // Serialize the version check and decision with edits that preserve status.
    const [row] = await tx.select().from(workItems).where(eq(workItems.id, id)).for("update");
    if (!row || (projectIds && !projectIds.includes(row.projectId))) return { result: "missing" as const };
    if (!allowed.includes(row.status) || (version && version !== decisionVersion(row))) return { result: "conflict" as const, status: row.status };
    await tx.execute(sql`select set_config('xtinker.decision', ${decision}, true)`);
    const [updated] = await tx.update(workItems).set({
      status: decision,
      approvalRule:null,
      dispatchPending: false,
      updatedAt: new Date(),
    }).where(and(eq(workItems.id, id), eq(workItems.status, row.status))).returning();
    if (!updated) return { result: "conflict" as const, status: row.status };
    return { result: "ok" as const, item: rowOf(updated) };
  });
}

// Preflight may await project and Worker checks. Lock the same snapshot before
// mutating it, even if an edited Issue has already been approved again.
async function stillCurrent(tx: EventTransaction, item: WorkItemRecord) {
  const [row] = await tx.select().from(workItems).where(eq(workItems.id, item.id)).for("update");
  return row && decisionVersion(row) === item.decisionVersion;
}

export async function claimDispatch(
  item: WorkItemRecord,
  retry: boolean,
  target?: ({ tx: EventTransaction; runId: string } | { attemptId: string; node: string; nodeId: string; connectRun?: WorkItemRecord["connectRun"]; repository: string })
    & { selectedRepository?: RepoConfig["selectedRepository"] },
): Promise<WorkItemRecord | null> {
  const native = target && "tx" in target ? target : undefined;
  const remote = target && "attemptId" in target ? target : undefined;
  const claim = async (tx: EventTransaction) => {
    if (!(await stillCurrent(tx, item))) return null;
    // A signed receipt may arrive after event creation or even during preflight.
    // Both executors must pin the same identity before any external work starts.
    let runtimeRepositoryId: string | undefined;
    if (item.source === "runtime") {
      const ids = await verifiedRepositoryIds(tx, item.projectId, item.remote, target?.selectedRepository);
      if (ids.size > 1 || (item.repositoryId && !ids.has(item.repositoryId))) return null;
      if (!item.repositoryId) [runtimeRepositoryId] = ids;
    }
    const [row] = await tx.update(workItems).set({
      status: "running",
      dispatchPending: false,
      dispatchRunId: native?.runId ?? null,
      ...(runtimeRepositoryId ? { repositoryId: runtimeRepositoryId } : {}),
      ...(remote ? { remote: remote.repository } : {}),
      remoteIssueFailureStatus: null,
      dispatchAttemptId: remote?.attemptId ?? null,
      dispatchNode: remote?.node ?? null,
      dispatchNodeId: remote?.nodeId ?? null,
      connectRun: remote?.connectRun ?? null,
      previousRuns: retry && item.dispatchRunId ? [...item.previousRuns, {
        runId: item.dispatchRunId, error: item.error, finishedAt: item.updatedAt,
      }] : undefined,
      error: null,
      updatedAt: new Date(),
    }).where(and(
      eq(workItems.id, item.id),
      inArray(workItems.source, ["ci_run", "issue", "runtime"]),
      eq(workItems.status, retry ? "failed" : "approved"),
      retry ? eq(workItems.dispatchRunId, item.dispatchRunId!) : isNull(workItems.dispatchRunId),
    )).returning();
    return row ? rowOf(row) : null;
  };
  return native ? claim(native.tx) : getDb().transaction(claim);
}

/** Records why an approved item is not being dispatched. Status is unchanged. */
export async function recordDispatchBlocker(item: WorkItemRecord, message: string): Promise<void> {
  await getDb().transaction(async (tx) => {
    if (!(await stillCurrent(tx, item))) return;
    await tx.update(workItems).set({ error: message, dispatchPending: false, updatedAt: new Date() }).where(and(
      eq(workItems.id, item.id),
      eq(workItems.status, "approved"),
    ));
  });
}

/**
 * Returns an item to `approved` after the node refused before naming a run.
 * An item that already holds a run id is left alone: the run exists, so a retry
 * must not start a second one.
 */
export async function releaseDispatch(id: string, reason: string, attemptId: string): Promise<boolean> {
  const rows = await getDb().update(workItems).set({
    status: sql`case when ${workItems.ciPassedDuringDispatch} then 'superseded'
      else coalesce(${workItems.remoteIssueFailureStatus}, 'approved') end`,
    ciPassedDuringDispatch: false,
    remoteIssueFailureStatus: null,
    dispatchAttemptId: null,
    dispatchNode: null, dispatchNodeId: null, connectRun: null,
    error: reason,
    updatedAt: new Date(),
  }).where(and(
    eq(workItems.id, id),
    eq(workItems.dispatchAttemptId, attemptId),
    eq(workItems.status, "running"),
    isNull(workItems.dispatchRunId),
  )).returning({ id: workItems.id });
  return rows.length === 1;
}

/** Stores the run id the node answered with, for the item it was claimed for. */
export async function attachDispatchRun(id: string, runId: string, attemptId: string): Promise<boolean> {
  const rows = await getDb().update(workItems).set({
    dispatchRunId: runId,
    error: null,
    updatedAt: new Date(),
  }).where(and(
    eq(workItems.id, id),
    eq(workItems.dispatchAttemptId, attemptId),
    eq(workItems.status, "running"),
    isNull(workItems.dispatchRunId),
  )).returning({ id: workItems.id });
  return rows.length === 1;
}

export type DispatchSettlement =
  | { result: "pending" }
  | { result: "invalid" }
  | { result: "ignored" }
  | { result: "duplicate"; item: WorkItemRecord }
  | { result: "settled"; item: WorkItemRecord };

/**
 * Settles the run x-tinker dispatched.
 *
 * Only the stored run id can settle an item, so a callback for some other run —
 * including a replayed older one — changes nothing. A repeat of the result that
 * is already stored is a duplicate, not a transition: the node retrying the
 * callback must not turn a settled item into a different state.
 */
export async function settleDispatch(input: {
  callbackIdentity?: { nodeId: unknown; workItemId: unknown; attemptId: unknown };
  workItemId?: string;
  attemptId?: string | null;
  runId: string;
  prUrl?: string;
  commitSha?: string;
  error?: string;
}): Promise<DispatchSettlement> {
  return getDb().transaction(async (tx) => {
    // Callbacks only identify a run. Leave ambiguous IDs to the poller,
    // which also verifies the original work item and attempt on the node.
    const [row, other] = await tx.select().from(workItems).where(and(
      eq(workItems.dispatchRunId, input.runId),
      input.workItemId ? eq(workItems.id, input.workItemId) : undefined,
      input.attemptId === undefined ? undefined : input.attemptId === null
        ? isNull(workItems.dispatchAttemptId) : eq(workItems.dispatchAttemptId, input.attemptId),
    )).limit(2).for("update");
    const identity = input.callbackIdentity;
    // The node may finish before the POST response attaches its run ID.
    // Never bind a run from a callback. Request a retry for this exact claim.
    if (!row && identity && typeof identity.nodeId === "string" &&
        typeof identity.attemptId === "string" && typeof identity.workItemId === "string" &&
        /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(identity.workItemId)) {
      const [pending] = await tx.select({ id: workItems.id }).from(workItems).where(and(
        eq(workItems.id, identity.workItemId), eq(workItems.status, "running"),
        eq(workItems.dispatchAttemptId, identity.attemptId), eq(workItems.dispatchNodeId, identity.nodeId),
        isNull(workItems.dispatchRunId),
      ));
      if (pending) return { result: "pending" as const };
    }
    if (!row || other) return { result: "ignored" as const };
    if (identity && row.connectRun) return { result: "ignored" as const };
    if (identity && row.dispatchNodeId && (
      identity.nodeId !== row.dispatchNodeId || identity.attemptId !== row.dispatchAttemptId ||
      identity.workItemId !== row.id
    )) return { result: "ignored" as const };
    if (!input.workItemId) {
      const [reused] = await tx.select({ id: workItems.id }).from(workItems)
        .where(sql`${workItems.previousRuns} @> ${JSON.stringify([{ runId: input.runId }])}::jsonb`).limit(1);
      if (reused) return { result: "ignored" as const };
    }
    if (["pr_open", "pr_closed", "merged", "failed"].includes(row.status)) {
      return { result: "duplicate" as const, item: rowOf(row) };
    }
    if (row.status !== "running") return { result: "ignored" as const };
    let status: WorkItemStatus = "failed";
    let error: string | null = input.error ?? "the dispatched run failed";
    const commitSha = input.commitSha?.toLowerCase();
    if (input.prUrl !== undefined) {
      const repo = remoteIdentity(row.remote);
      const provider = reviewProvider(repo, input.prUrl);
      const expected = sourceProvider(row.repositoryId, row.remote);
      if (!repo || !provider || (expected && expected !== provider) || input.error !== undefined ||
          !commitSha || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commitSha))
        return { result: "invalid" as const };
      // Forge events may arrive before either the callback or the recovery poll.
      const branch = "x-tinker/fix/" + row.id;
      status = await reviewState(tx, row.projectId, provider, input.prUrl, row.repositoryId);
      error = (await ciFeedback(tx, row.projectId, repo, commitSha, provider, row.repositoryId)).errorFor(branch);
      if (status === "pr_open" && provider === "github") {
        await recoverReviews(tx, row.projectId, row.remote, repo, input.prUrl, branch, commitSha, row.repositoryId);
      }
    }
    const [updated] = await tx.update(workItems).set({
      status,
      ciPassedDuringDispatch: status === "failed" && row.ciPassedDuringDispatch,
      remoteIssueFailureStatus: null,
      prUrl: input.prUrl ?? null,
      resultSha: input.prUrl ? commitSha : null,
      error,
      updatedAt: new Date(),
    }).where(and(
      eq(workItems.id, row.id),
      eq(workItems.status, "running"),
      eq(workItems.dispatchRunId, input.runId),
    )).returning();
    if (!updated) return { result: "ignored" as const };
    if (status === "failed" && row.ciPassedDuringDispatch) {
      // Keep the failed result in operation history before retiring the repair.
      const retired = await retireFailedCiDispatch(tx, input.runId, row.id);
      return { result: "settled" as const, item: rowOf(retired ?? updated) };
    }
    if (status === "failed" && row.remoteIssueFailureStatus) {
      const reset = await resetIssueFailure(tx, input.runId, row.remoteIssueFailureStatus, row.id);
      if (reset) return { result: "settled" as const, item: rowOf(reset) };
    }
    return { result: "settled" as const, item: rowOf(updated) };
  });
}

export interface IssueEventInput {
  projectId: string;
  repositoryId: string;
  number: number;
  auto?: WorkItemRecord["approvalRule"];
  labelRemoval?: { removed: string; remaining: string[] };
  /** `opened`, `reopened`, `edited`, `closed`, or any other GitHub action. */
  action: string;
  title: string;
  url: string;
  body?: string;
  defaultBranch?: string;
  remote: string;
}

export async function withdrawAutomaticApproval(item: WorkItemRecord, failedRunId?: string) {
  await getDb().transaction(async (tx) => {
    if (!(await stillCurrent(tx, item))) return;
    if (failedRunId) {
      await resetIssueFailure(tx, failedRunId, "received");
      return;
    }
    await tx.update(workItems).set({
      status: "received", approvalRule: null, dispatchPending: false, error: null, updatedAt: new Date(),
    }).where(and(
      eq(workItems.id, item.id), eq(workItems.status, "approved"), eq(workItems.source, "issue"),
      isNotNull(workItems.approvalRule), isNull(workItems.dispatchRunId),
    ));
  });
}

// Preserve the failed attempt when an Issue change removes its retry authorization.
export async function resetIssueFailure(
  tx: EventTransaction,
  runId: string,
  status: "received" | "rejected",
  itemId?: string,
) {
  const [failed] = await tx.select().from(workItems).where(and(
    itemId ? eq(workItems.id, itemId) : undefined,
    eq(workItems.dispatchRunId, runId), eq(workItems.status, "failed"), eq(workItems.source, "issue"),
  ));
  if (!failed) return;
  const [reset] = await tx.update(workItems).set({
    dispatchAttemptId: null, dispatchNode: null, dispatchNodeId: null, connectRun: null, remoteIssueFailureStatus: null,
    status, dispatchRunId: null, dispatchPending: false, approvalRule: null, error: null,
    previousRuns: [...failed.previousRuns, { runId, error: failed.error, finishedAt: failed.updatedAt.toISOString() }],
    updatedAt: new Date(),
  }).where(and(
    eq(workItems.id, failed.id), eq(workItems.status, "failed"), eq(workItems.dispatchRunId, runId),
  )).returning();
  return reset;
}

/**
 * Applies one GitHub Issue event to the work item that represents it.
 *
 * A material edit invalidates approval until the Worker claims its immutable task.
 * An identical redelivery must not withdraw a later decision on the same content.
 */
export async function applyIssueEvent(tx: EventTransaction, input: IssueEventInput): Promise<string|undefined> {
  const key = issueWorkItemKey(input.repositoryId, input.number);
  if (["edited", "closed", "unlabeled", "reopened"].includes(input.action)) {
    const [old] = await tx.select().from(workItems).where(eq(workItems.idempotencyKey, key)).for("update");
    if (!old && input.action !== "reopened") return;
    const unchanged = old && old.title === input.title && old.url === input.url && old.body === (input.body ?? null);
    if (input.action === "edited" && unchanged) return;
    if (input.action === "unlabeled") {
      const label = old?.approvalRule?.label;
      if (!label) return;
      // Only a complete snapshot can show that the original approval still applies.
      const removal = input.labelRemoval;
      if (unchanged && removal && removal.removed !== label && removal.remaining.includes(label)) return;
    }
    const afterFailure = input.action === "closed" ? "rejected" : "received";
    if (old?.status === "failed" && old.dispatchRunId) {
      await resetIssueFailure(tx, old.dispatchRunId, afterFailure, old.id);
    }
    if (old?.status === "running" && !old.dispatchRunId?.startsWith("worker-")) {
      // A POST can still be awaiting its run ID. Keep it exclusive until
      // refusal or settlement, including across a server restart.
      await tx.update(workItems).set({
        remoteIssueFailureStatus: input.action === "edited" || input.action === "unlabeled"
          ? old.remoteIssueFailureStatus ?? "received" : afterFailure,
        title: input.title, body: input.body ?? null, url: input.url, updatedAt: new Date(),
      }).where(eq(workItems.id, old.id));
      return;
    }
    let reset = old?.status === "approved";
    if (old?.status === "running" && old.dispatchRunId?.startsWith("worker-")) {
      const [queued] = await tx.update(workerRuns).set({ cancel: true, phase: "failed", failureReason: "cancelled", updated: new Date() })
        .where(and(eq(workerRuns.id, old.dispatchRunId), eq(workerRuns.phase, "queued"))).returning();
      reset = !!queued;
      if (!queued) {
        // Keep the current task immutable and exclusive. Only failure needs a fresh decision.
        await tx.update(workerRuns).set({
          issueFailureStatus: input.action === "edited" || input.action === "unlabeled"
            ? sql`coalesce(${workerRuns.issueFailureStatus}, 'received')` : afterFailure,
        }).where(eq(workerRuns.id, old.dispatchRunId));
        if (input.action === "reopened") {
          await tx.update(workItems).set({
            title: input.title, body: input.body ?? null, url: input.url, updatedAt: new Date(),
          }).where(eq(workItems.id, old.id));
          return;
        }
      }
    }
    if (reset && old) {
      await tx.update(workItems).set({
        status: input.action === "closed" ? "rejected" : "received",
        dispatchPending: false, dispatchRunId: null, approvalRule: null, error: null, updatedAt: new Date(),
      }).where(eq(workItems.id, old.id));
    }
  }
  if (input.action === "edited") {
    await tx.update(workItems).set({
      title: input.title,
      url: input.url,
      body: input.body ?? null,
      updatedAt: new Date(),
    }).where(and(eq(workItems.idempotencyKey, key), eq(workItems.source, "issue")));
    return;
  }
  if (input.action === "closed") {
    await tx.update(workItems).set({ status: "rejected", updatedAt: new Date() }).where(and(
      eq(workItems.idempotencyKey, key),
      eq(workItems.source, "issue"),
      inArray(workItems.status, waiting),
    ));
    return;
  }
  if (input.action !== "opened" && input.action !== "reopened") return;

  const [existing] = await tx.select().from(workItems).where(eq(workItems.idempotencyKey, key)).limit(1);
  if (existing && (existing.status==="merged"||existing.status==="pr_closed"||existing.status === "running" || existing.status === "pr_open" || existing.status === "failed")) return;
  const values = {
    projectId: input.projectId,
    source: "issue" as const,
    idempotencyKey: key,
    status: input.auto&&!existing?"approved" as const:"received" as const,
    dispatchPending:!!input.auto&&!existing,
    approvalRule:existing?null:input.auto??null,
    title: input.title,
    url: input.url,
    body: input.body ?? null,
    branch: input.defaultBranch ?? null,
    commitSha: null,
    remote: input.remote,
    policy: "approve" as const,
    repositoryId: input.repositoryId,
    workflowName: null,
    runId: null,
    dispatchRunId: null,
    prUrl: null,
    resultSha: null,
    error: null,
    updatedAt: new Date(),
  };
  if (existing) {
    await tx.update(workItems).set(values).where(eq(workItems.id, existing.id));
  } else {
    const [inserted]=await tx.insert(workItems).values(values).returning({id:workItems.id});
    if(input.auto)return inserted.id;
  }
}

export interface XCartTaskInput {
  productId?: string | null;
  taskId: string;
  title: string;
  url: string;
  status: string;
  /** The project bound to the task's product, or `""` when zero or many claim it. */
  projectId: string;
}

/**
 * Applies one x-cart status change.
 *
 * Only `todo` creates a row, and it is always `received`: an x-cart task never arrives pre-approved
 * and `ciFix` has no bearing on it. Any other status only moves a row that already exists.
 */
export async function applyXCartStatus(input: XCartTaskInput): Promise<string> {
  const key = xcartWorkItemKey(input.taskId);
  return getDb().transaction(async (tx) => {
    const [existing] = await tx.select().from(workItems).where(eq(workItems.idempotencyKey, key)).limit(1);
    const sameProduct = existing && existing.xcartProductId === (input.productId ?? null);
    const reopened = input.status === "todo" && existing?.status === "superseded";
    let projectId = input.projectId;
    if (sameProduct && !reopened && existing.projectId && existing.projectId !== projectId) {
      // Only an explicit choice survives a changed automatic match. A new
      // cycle or product ends that choice even if the project ID stayed put.
      const [binding] = await tx.select({ actor: workHistory.actor, action: workHistory.action })
        .from(workHistory).where(and(
          eq(workHistory.workItemId, existing.id),
          sql`(${workHistory.action} = 'bound' OR ${workHistory.afterProjectId} IS NOT NULL
            OR ${workHistory.beforeStatus} = 'superseded'
            OR 'product' = ANY(${workHistory.changedFields}))`,
        )).orderBy(desc(workHistory.id)).limit(1);
      if (binding?.actor === "admin" && binding.action === "bound") projectId = existing.projectId;
    }
    if (input.status !== "todo") {
      // A rejection belongs to this todo cycle. Record its end so a later
      // todo is distinguishable from a replay of the rejected task.
      if (existing) await tx.update(workItems).set({ status: "superseded", updatedAt: new Date() }).where(and(
        eq(workItems.id, existing.id), inArray(workItems.status, [...waiting, "rejected"]),
      ));
      return projectId;
    }
    if (existing && (existing.status === "running" || existing.status === "pr_open")) return existing.projectId;

    // Replays preserve both the manual binding and the version shown to a reviewer.
    const unchanged = sameProduct && existing.projectId === projectId &&
      existing.title === input.title && existing.url === input.url;
    if (unchanged && !reopened) return projectId;

    // Keep an explicit rejection for the same product. Never carry approval
    // onto a changed task or a newly selected project.
    const values = {
      projectId,
      source: "xcart_task" as const,
      xcartProductId: input.productId ?? null,
      idempotencyKey: key,
      status: sameProduct && existing.status === "rejected" ? "rejected" as const : "received" as const,
      title: input.title,
      url: input.url,
      remote: "",
      policy: "approve" as const,
      updatedAt: new Date(),
    };
    if (existing) await tx.update(workItems).set(values).where(eq(workItems.id, existing.id));
    else await tx.insert(workItems).values(values);
    return projectId;
  });
}

function awaitingDispatch() {
  return and(
    eq(workItems.dispatchPending, true), eq(workItems.status, "approved"),
    inArray(workItems.source, ["ci_run", "issue"]), isNull(workItems.dispatchRunId),
  );
}

export async function pendingDispatches() {
  return getDb().select({ id: workItems.id }).from(workItems).where(awaitingDispatch());
}

// Only the offline restore helper calls this. A snapshot cannot establish
// whether the original service dispatched this item after backup.
export async function resetPendingAfterRestore() {
  return getDb().transaction(async (tx) => {
    await tx.execute(sql`select set_config('xtinker.decision', 'snapshot_restore', true)`);
    const rows = await tx.update(workItems).set({
      status: "received", dispatchPending: false, approvalRule: null, updatedAt: new Date(),
    }).where(awaitingDispatch()).returning({ id: workItems.id });
    return rows.length;
  });
}

export async function noteUnconfirmed(id: string, message: string, attemptId: string) {
  await getDb().update(workItems).set({ error: message, updatedAt: new Date() }).where(and(
    eq(workItems.id, id), eq(workItems.dispatchAttemptId, attemptId), eq(workItems.status, "running"), isNull(workItems.dispatchRunId),
  ));
}

export async function bindXCartTask(item: WorkItemRecord, projectId: string) {
  return getDb().transaction(async (tx) => {
    // A signed update can land while the router resolves the target project.
    if (!(await stillCurrent(tx, item))) return null;
    await tx.execute(sql`select set_config('xtinker.decision', 'bind', true)`);
    const [row] = await tx.update(workItems).set({ projectId, updatedAt: new Date() }).where(and(
      eq(workItems.id, item.id), eq(workItems.source, "xcart_task"), eq(workItems.projectId, ""),
    )).returning();
    return row && rowOf(row);
  });
}

export async function listHistory(id: string) {
  return getDb().select().from(workHistory).where(eq(workHistory.workItemId, id)).orderBy(workHistory.id);
}

export async function historyPage({ id, cursor, limit }: { id: string; cursor?: number; limit: number }) {
  const rows = await getDb().select().from(workHistory).where(and(
    eq(workHistory.workItemId, id),
    cursor === undefined ? undefined : lt(workHistory.id, cursor),
  )).orderBy(desc(workHistory.id)).limit(limit + 1);
  const items = rows.slice(0, limit);
  return { items, nextCursor: rows.length > limit ? items[limit - 1]!.id : null };
}
