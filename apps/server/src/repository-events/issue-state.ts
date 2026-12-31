import { createHash } from "node:crypto";
import { issueEventState, repositoryEvents, workItems } from "@xartifact/x-tinker-db";
import { issueWorkItemKey } from "@xartifact/x-tinker-shared";
import { and, asc, eq, ne, sql } from "drizzle-orm";
import { applyIssueEvent, type IssueEventInput } from "../work-items/store.js";
import type { EventTransaction } from "./store.js";

const transitions = new Set(["opened", "reopened", "closed", "edited", "unlabeled"]);
type State = typeof issueEventState.$inferSelect;

type Snapshot = Pick<IssueEventInput, "action" | "title" | "body" | "url" | "defaultBranch">;

function reopenDigest(input: Snapshot, timestamp?: string) {
  return createHash("sha256").update(JSON.stringify([
    timestamp ? Date.parse(timestamp) : null, input.title, input.body ?? null, input.url, input.defaultBranch ?? null,
  ])).digest("hex");
}

function advance(key: string, prior: State | undefined, eventId: string, input: Snapshot, timestamp?: string) {
  const { action } = input;
  const time = timestamp ? new Date(timestamp) : null;
  if (prior && action === "opened") return prior;
  if (prior?.occurredAt && time && time < prior.occurredAt) return prior;
  const closed = action === "closed" || (!!prior?.closed && action !== "reopened");
  // A new delivery ID does not imply a new decision. A close starts a new
  // lifecycle even when both events share the provider's timestamp.
  let digest = closed ? null : prior?.reopenDigest ?? null;
  if (action === "reopened") {
    const incoming = reopenDigest(input, timestamp);
    if (prior && digest === incoming) return prior;
    digest = incoming;
  }
  return { key, eventId, closed, occurredAt: time ?? prior?.occurredAt ?? null, reopenDigest: digest };
}

// Existing installations can have retained notifications but no ordering record.
// Rebuild only this Issue, without replaying any work or retaining another body.
async function priorState(tx: EventTransaction, key: string, input: IssueEventInput, currentId: string) {
  const [saved] = await tx.select().from(issueEventState).where(eq(issueEventState.key, key));
  const e = repositoryEvents;
  if (saved) {
    // The previous schema stored only the event ID. Upgrade lazily while
    // the original receipt is available, without copying its body into state.
    if (input.action === "reopened" && !saved.closed && !saved.reopenDigest) {
      const [last] = await tx.select({ details: e.details }).from(e).where(eq(e.id, saved.eventId));
      if (last?.details.action === "reopened") {
        saved.reopenDigest = reopenDigest(last.details, last.details.occurredAt);
        await tx.update(issueEventState).set({ reopenDigest: saved.reopenDigest }).where(eq(issueEventState.key, key));
      }
    }
    return saved;
  }
  const rows = await tx
    .select({
      id: e.id,
      provider: e.provider,
      details: e.details,
    })
    .from(e)
    .where(
      and(
        eq(e.projectId, input.projectId),
        eq(e.kind, "issue"),
        ne(e.id, currentId),
        sql`${e.details}->>'number' = ${String(input.number)}`,
        sql`${e.details}->>'repositoryId' = ${input.repositoryId.split("|").at(-1)}`,
      ),
    )
    .orderBy(asc(e.receivedAt));
  let prior: State | undefined;
  for (const row of rows) {
    if (!transitions.has(row.details.action)) continue;
    const origin = new URL(row.details.url).origin;
    const prefix =
      row.provider === "github" && origin === "https://github.com" ? "" : row.provider + "|" + origin + "|";
    if (prefix !== input.repositoryId.slice(0, input.repositoryId.lastIndexOf("|") + 1)) continue;
    prior = advance(key, prior, row.id, row.details, row.details.occurredAt);
  }
  if (prior) await tx.insert(issueEventState).values(prior).onConflictDoNothing();
  return prior;
}

// Called in the delivery transaction. Stale notifications stay in the event log.
export async function projectIssue(
  tx: EventTransaction,
  eventId: string,
  occurredAt: string | undefined,
  input: IssueEventInput,
) {
  const { action, repositoryId, number } = input;
  if (!transitions.has(action)) return;
  const key = issueWorkItemKey(repositoryId, number);
  const previous = await priorState(tx, key, input, eventId);
  if (action === "opened") {
    const [existing] = await tx
      .select({ id: workItems.id })
      .from(workItems)
      .where(eq(workItems.idempotencyKey, key));
    if (previous?.closed || existing) return;
    if (previous) {
      // An edit or label removal arrived first. Never auto-approve the old opening payload.
      const [saved] = await tx
        .select({ details: repositoryEvents.details })
        .from(repositoryEvents)
        .where(
          and(eq(repositoryEvents.id, previous.eventId), eq(repositoryEvents.projectId, input.projectId)),
        );
      if (!saved) return;
      const latest = saved.details;
      return applyIssueEvent(tx, {
        ...input,
        auto: null,
        title: latest.title,
        body: latest.body,
        url: latest.url,
        defaultBranch: latest.defaultBranch ?? input.defaultBranch,
      });
    }
  }
  const state = advance(key, previous, eventId, input, occurredAt);
  if (state === previous) return;
  await tx
    .insert(issueEventState)
    .values(state)
    .onConflictDoUpdate({ target: issueEventState.key, set: state });
  return applyIssueEvent(tx, input);
}
