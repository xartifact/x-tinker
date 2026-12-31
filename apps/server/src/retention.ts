import { TRPCError } from "@trpc/server";
import { and, eq, lt, notExists, sql } from "drizzle-orm";
import { events, fixes, getDb, removedDeliveries, repositoryEvents, workItems } from "@xartifact/x-tinker-db";
import { loadConfig } from "@xartifact/x-tinker-shared";

// Retention uses receipt time, never a timestamp supplied by an SDK or webhook.
// No scheduled deletion. Execution must use a cutoff no newer than the policy.
export async function retention(root: string, confirmedCutoff?: string,
  expected?: { days: number; runtime: number; repository: number }) {
  const { server } = await loadConfig(root);
  const days = server.retentionDays ?? 0;
  if (expected && days !== expected.days)
    throw new TRPCError({ code: "CONFLICT", message: "Retention period changed. Preview again." });
  if (!Number.isSafeInteger(days) || days < 1 || days > 36500) {
    if (confirmedCutoff) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Retention disabled" });
    return { days: 0, cutoff: null, runtime: 0, repository: 0 };
  }
  const maximum = new Date(Date.now() - days * 86_400_000);
  const cutoff = confirmedCutoff ? new Date(confirmedCutoff) : maximum;
  if (!Number.isFinite(cutoff.getTime()) || cutoff > maximum) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "Refresh the retention preview" });
  }

  return getDb().transaction(async (tx) => {
    const runtimeFilter = and(
      lt(events.createdAt, cutoff),
      notExists(tx.select({ id: fixes.id }).from(fixes).where(eq(fixes.eventId, events.id))),
      notExists(tx.select({ id: workItems.id }).from(workItems).where(eq(workItems.sourceEventId, events.id))),
    );
    const details = repositoryEvents.details;
    // Reconstruct the same key as ingestion using the verified event URL, even
    // if the connection has since been removed or reassigned to another host.
    const origin = sql`lower(substring(${details}->>'url' from '^https://[^/]+'))`;
    const repositoryKey = sql`CASE
      WHEN ${repositoryEvents.provider} = 'github'
        AND (${origin} IS NULL OR ${origin} = 'https://github.com')
      THEN ${details}->>'repositoryId'
      ELSE concat(${repositoryEvents.provider}, '|', ${origin}, '|', ${details}->>'repositoryId')
    END`;
    const activeLinks = sql`
      ${workItems.status} IN ('received', 'approved', 'running', 'pr_open', 'failed')
      AND (
        (${workItems.source} = 'issue' AND ${repositoryEvents.kind} = 'issue'
         AND ${workItems.idempotencyKey} = concat('issue:', ${repositoryKey}, ':', ${details}->>'number'))
        OR (${repositoryEvents.kind} = 'change_request'
            AND ${details}->>'url' IN (${workItems.prUrl}, ${workItems.url}))
        OR (lower(${details}->>'commitSha') IN (lower(${workItems.commitSha}), lower(${workItems.resultSha}))
            AND (${workItems.repositoryId} IS NULL OR ${workItems.repositoryId} = ${repositoryKey}))
      )`;
    // A closed PR can reopen. Keep the transitions and CI summaries used by
    // reviewState and ciFeedback, without pinning the source Issue or individual jobs.
    const closedLinks = sql`
      ${workItems.status} = 'pr_closed' AND (
        (${repositoryEvents.kind} = 'change_request'
         AND ${details}->>'url' = ${workItems.prUrl}
         AND ${details}->>'action' IN ('closed', 'merged', 'reopened'))
        OR (${repositoryEvents.kind} = 'ci_run'
            AND (${workItems.repositoryId} IS NULL OR ${workItems.repositoryId} = ${repositoryKey})
            AND lower(${details}->>'commitSha') = lower(${workItems.resultSha})
            AND ${details}->>'ciDetail' IS DISTINCT FROM 'true')
      )`;
    const repositoryFilter = and(
      lt(repositoryEvents.receivedAt, cutoff),
      notExists(
        tx.select({ id: workItems.id }).from(workItems).where(sql`
        ${workItems.projectId} = ${repositoryEvents.projectId}
        AND (${repositoryEvents.kind} <> 'ci_run' OR ${details}->>'tag' IS NULL)
        AND ((${activeLinks}) OR (${closedLinks}))`),
      ),
    );
    const runtime = await tx.$count(events, runtimeFilter);
    const repository = await tx.$count(repositoryEvents, repositoryFilter);
    if (expected && (runtime !== expected.runtime || repository !== expected.repository))
      throw new TRPCError({ code: "CONFLICT", message: "Eligible event counts changed. Preview again." });
    if (confirmedCutoff) {
      // Keep deduplication keys so a replay cannot resurrect rejected work.
      await tx
        .insert(removedDeliveries)
        .select(
          tx
            .select({
              connectionId: repositoryEvents.connectionId,
              deliveryId: repositoryEvents.deliveryId,
            })
            .from(repositoryEvents)
            .where(repositoryFilter),
        )
        .onConflictDoNothing();
      await tx.delete(repositoryEvents).where(repositoryFilter);
      await tx.delete(events).where(runtimeFilter);
    }
    return { days, cutoff: cutoff.toISOString(), runtime, repository };
  });
}
