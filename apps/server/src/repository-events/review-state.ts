import { eventRepository, itemRepository } from "./repository-scope.js";
import { dismissedReviews, repositoryEvents, workerRuns, workItems } from "@xartifact/x-tinker-db";
import type { RepositoryEventDetails, RepositoryProvider } from "@xartifact/x-tinker-shared";
import { and, desc, eq, inArray, ne, notInArray, sql } from "drizzle-orm";
import type { EventTransaction } from "./store.js";

// A webhook can beat the Worker acknowledgement. Use the same ordering on both paths.
async function lastTransition(
  tx: EventTransaction,
  projectId: string,
  provider: RepositoryProvider,
  url: string,
  repositoryId: string | null,
) {
  const rows = await tx
    .select({ details: repositoryEvents.details })
    .from(repositoryEvents)
    .where(
      and(
        eq(repositoryEvents.projectId, projectId),
        eventRepository(repositoryId),
        eq(repositoryEvents.provider, provider),
        eq(repositoryEvents.kind, "change_request"),
        sql`${repositoryEvents.details}->>'url' = ${url}`,
        sql`${repositoryEvents.details}->>'action' in ('closed','merged','reopened')`,
      ),
    )
    .orderBy(desc(repositoryEvents.receivedAt));
  return latestTransition(rows);
}

function latestTransition(rows: { details: RepositoryEventDetails }[]) {
  let latest: RepositoryEventDetails | undefined;
  for (const { details } of rows) {
    if (details.action === "changes_requested") continue;
    if (details.action === "merged") return details;
    latest ??= details;
    // Keep arrival order for equivalent timestamps or providers without transition times.
    if (
      latest?.occurredAt &&
      details.occurredAt &&
      Date.parse(details.occurredAt) > Date.parse(latest.occurredAt)
    )
      latest = details;
  }
  return latest;
}

export async function reviewState(
  tx: EventTransaction,
  projectId: string,
  provider: RepositoryProvider,
  url: string,
  repositoryId: string | null,
) {
  const latest = await lastTransition(tx, projectId, provider, url, repositoryId);
  if (latest?.action === "merged") return "merged";
  return latest?.action === "closed" ? "pr_closed" : "pr_open";
}

function currentReview(d: RepositoryEventDetails, transition: RepositoryEventDetails | undefined, arrivedAfter: boolean) {
  if (!transition) return true;
  if (transition.action !== "reopened") return false;
  if (!d.reviewSubmittedAt || !transition.occurredAt) return arrivedAfter;
  const delta = Date.parse(d.reviewSubmittedAt) - Date.parse(transition.occurredAt);
  return delta === 0 ? arrivedAfter : delta > 0;
}

export function reviewKey(repositoryId: string, nativeId: string) {
  return "review:" + repositoryId + ":" + nativeId;
}

export async function retireReviews(
  tx: EventTransaction,
  projectId: string,
  url: string,
  repositoryId: string | null,
  scope?: Pick<RepositoryEventDetails, "nativeId"> | { oldHead: string; publishedItem: string },
) {
  const key = repositoryId && scope && "nativeId" in scope ? reviewKey(repositoryId, scope.nativeId) : undefined;
  const advanced = scope && "oldHead" in scope ? scope : undefined;
  if (key) await tx.insert(dismissedReviews).values({ key }).onConflictDoNothing();
  const now = new Date();
  const items = await tx
    .update(workItems)
    .set({ status: "superseded", dispatchPending: false, updatedAt: now })
    .where(
      and(
        eq(workItems.projectId, projectId),
        itemRepository(repositoryId),
        eq(workItems.url, url),
        eq(workItems.source, "issue"),
        key ? eq(workItems.idempotencyKey, key) : undefined,
        advanced ? sql`lower(${workItems.commitSha}) = ${advanced.oldHead.toLowerCase()}` : undefined,
        advanced ? ne(workItems.id, advanced.publishedItem) : undefined,
        inArray(workItems.status, ["received", "approved", "running", "failed"]),
      ),
    )
    .returning({ runId: workItems.dispatchRunId });
  const ids = items.flatMap((item) => (item.runId ? [item.runId] : []));
  if (!ids.length) return;
  await tx
    .update(workerRuns)
    .set({
      cancel: true,
      updated: now,
      failureReason: sql`case when ${workerRuns.phase}='queued' then 'cancelled' else ${workerRuns.failureReason} end`,
      phase: sql`case when ${workerRuns.phase}='queued' then 'failed' else ${workerRuns.phase} end`,
    })
    .where(and(inArray(workerRuns.id, ids), notInArray(workerRuns.phase, ["failed", "pr_open"])));
}

export async function recordReview(
  tx: EventTransaction,
  projectId: string,
  repositoryId: string,
  remote: string,
  d: RepositoryEventDetails,
) {
  const transition = await lastTransition(tx, projectId, "github", d.url, repositoryId);
  if (currentReview(d, transition, true)) await insertReview(tx, projectId, repositoryId, remote, d);
}

async function insertReview(
  tx: EventTransaction,
  projectId: string,
  repositoryId: string,
  remote: string,
  d: RepositoryEventDetails,
) {
  const idempotencyKey = reviewKey(repositoryId, d.nativeId);
  const [dismissed] = await tx.select().from(dismissedReviews).where(eq(dismissedReviews.key, idempotencyKey));
  if (dismissed) return;
  await tx
    .insert(workItems)
    .values({
      projectId,
      source: "issue",
      repositoryId,
      idempotencyKey,
      status: "received",
      policy: "approve",
      title: "PR #" + d.number + " · " + d.title,
      body: d.body,
      url: d.url,
      branch: d.branch,
      commitSha: d.commitSha?.toLowerCase(),
      remote,
    })
    .onConflictDoNothing();
}

// Only reviews on the just-published head and its dedicated branch can be recovered.
export async function recoverReviews(
  tx: EventTransaction,
  projectId: string,
  remote: string,
  repo: string,
  url: string,
  branch: string,
  sha: string,
  sourceRepositoryId: string | null,
) {
  const rows = await tx
    .select({ details: repositoryEvents.details })
    .from(repositoryEvents)
    .where(
      and(
        eq(repositoryEvents.projectId, projectId),
        eventRepository(sourceRepositoryId),
        eq(repositoryEvents.provider, "github"),
        eq(repositoryEvents.kind, "change_request"),
        sql`${repositoryEvents.details}->>'url' = ${url}`,
        sql`${repositoryEvents.details}->>'action' in ('closed','merged','reopened','changes_requested')`,
      ),
    )
    .orderBy(desc(repositoryEvents.receivedAt));
  const origin = new URL(url);
  const transition = latestTransition(rows);
  let arrivedAfter = true;
  for (const { details: d } of rows) {
    if (d === transition) arrivedAfter = false;
    if (d.action !== "changes_requested" || !currentReview(d, transition, arrivedAfter)) continue;
    if (d.branch !== branch || d.commitSha?.toLowerCase() !== sha.toLowerCase() || origin.host + "/" + d.repositoryName !== repo) continue;
    const repositoryId =
      origin.origin === "https://github.com"
        ? d.repositoryId
        : ["github", origin.origin, d.repositoryId].join("|");
    await insertReview(tx, projectId, repositoryId, remote, d);
  }
}
