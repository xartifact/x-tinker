import { eventRepository } from "./repository-scope.js";
import type { RepositoryProvider, RepositoryEventDetails } from "@xartifact/x-tinker-shared";
import { repositoryEvents } from "@xartifact/x-tinker-db";
import { and, desc, eq, sql } from "drizzle-orm";
import type { EventTransaction } from "./store.js";

// GitLab retries share a pipeline ID and have no attempt number. Equal or
// unavailable completion times retain the query's newest-delivery-first order.
function newer(a: RepositoryEventDetails, b: RepositoryEventDetails) {
  if (a.nativeId !== b.nativeId) return Number(a.nativeId) > Number(b.nativeId);
  const attempt = (a.attempt ?? 1) - (b.attempt ?? 1);
  if (attempt) return attempt > 0;
  return !!a.occurredAt && !!b.occurredAt && Date.parse(a.occurredAt) > Date.parse(b.occurredAt);
}

// Reconstruct the current check results from signed deliveries, including those
// received while the Worker was still publishing the branch.
export async function ciFeedback(
  tx: EventTransaction,
  projectId: string,
  repository: string,
  sha: string,
  provider: RepositoryProvider,
  repositoryId: string | null,
  incoming?: RepositoryEventDetails,
  incomingId?: string,
) {
  const rows = await tx
    .select({ id: repositoryEvents.id, details: repositoryEvents.details, failed: repositoryEvents.needsAttention })
    .from(repositoryEvents)
    .where(
      and(
        eq(repositoryEvents.projectId, projectId),
        eventRepository(repositoryId),
        eq(repositoryEvents.provider, provider),
        eq(repositoryEvents.kind, "ci_run"),
        sql`lower(${repositoryEvents.details}->>'commitSha') = ${sha.toLowerCase()}`,
      ),
    )
    .orderBy(desc(repositoryEvents.receivedAt));
  const latest = new Map<string, (typeof rows)[number]>();
  const keyFor = (d: RepositoryEventDetails) =>
    JSON.stringify([
      d.ciSource ?? (provider === "gitlab" ? "pipeline" : "workflow"),
      d.ciSource === "status" ? null : d.branch ?? null,
      d.workflowId ?? null,
      d.workflowId ? null : d.title,
    ]);
  const incomingKey = incoming && keyFor(incoming);
  let priorFailure: RepositoryEventDetails | undefined;
  for (const row of rows) {
    const d = row.details;
    if (d.ciDetail || d.tag || new URL(d.url).host + "/" + d.repositoryName !== repository) continue;
    const key = keyFor(d);
    // Only earlier signed failures can identify an attempt on pre-upgrade rows.
    if (incoming && incomingId && row.id !== incomingId && row.failed &&
        key === incomingKey && d.nativeId === incoming.nativeId &&
        (!priorFailure || newer(d, priorFailure))) priorFailure = d;
    const prev = latest.get(key)?.details;
    if (!prev || newer(d, prev)) latest.set(key, row);
  }
  // Commit statuses have no reliable ref. Aggregate them alongside the
  // matching branch's workflows, including on late Worker acknowledgements.
  function errorFor(branch?: string) {
    for (const { failed, details } of latest.values()) {
      if (!failed) continue;
      if (branch && details.ciSource !== "status" && details.branch && details.branch !== branch) continue;
      return "CI: " + details.conclusion;
    }
    return null;
  }
  const current = incoming && latest.get(keyFor(incoming))?.details;
  const stale = !!(current && incoming && newer(current, incoming));
  return { errorFor, stale, priorFailure };
}
