import { reviewKey } from "./review-state.js";
import { ciWorkItemKey, issueWorkItemKey, loadConfig, type RepoConfig } from "@xartifact/x-tinker-shared";
import { reviewProvider, scopedRepositoryId, remoteIdentity, selectedRepositoryId } from "./repository-scope.js";
import { forgeReference, matchesSearch, beforeCursor, cursorTime, page } from "../pagination.js";
import {
  getDb,
  workItems,
  removedDeliveries,
  repositoryEvents,
  repositoryWebhookReceipts,
} from "@xartifact/x-tinker-db";
import type { RepositoryEventKind } from "@xartifact/x-tinker-shared";
import { and, desc, eq, inArray, or, sql } from "drizzle-orm";
import { loadWebhookConnections } from "./connections.js";

export function receiptBinding(provider: string, origin: string, projectId: string, remote?: string) {
  return JSON.stringify([provider, origin, projectId, remote ? remoteIdentity(remote) : null]);
}
type Receipt = Omit<typeof repositoryWebhookReceipts.$inferInsert, "verifiedAt">;

export async function recordVerifiedWebhook(
  receipt: Receipt,
  db: Pick<ReturnType<typeof getDb>, "insert"> = getDb(),
): Promise<void> {
  await db
    .insert(repositoryWebhookReceipts)
    .values(receipt)
    .onConflictDoUpdate({
      target: [repositoryWebhookReceipts.connectionId, repositoryWebhookReceipts.repositoryId],
      set: {
        binding: receipt.binding ?? null,
        secretVersion: receipt.secretVersion ?? null,
        eventName: receipt.eventName,
        deliveryId: receipt.deliveryId,
        verifiedAt: sql`now()`,
      },
    });
}

export type EventTransaction = Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0];

export async function recordRepositoryEvent(
  event: typeof repositoryEvents.$inferInsert,
  eventName: string,
  projectWork: (tx: EventTransaction, eventId: string) => Promise<string | null>,
  binding?: string,
  secretVersion?: string | null,
): Promise<{ inserted: boolean; dispatchId: string | null }> {
  return getDb().transaction(async (tx) => {
    const [removed] = await tx
      .select()
      .from(removedDeliveries)
      .where(
        and(
          eq(removedDeliveries.connectionId, event.connectionId),
          eq(removedDeliveries.deliveryId, event.deliveryId),
        ),
      );
    if (removed) return { inserted: false, dispatchId: null };
    const rows = await tx
      .insert(repositoryEvents)
      .values(event)
      .onConflictDoNothing({
        target: [repositoryEvents.connectionId, repositoryEvents.deliveryId],
      })
      .returning({ id: repositoryEvents.id });
    if (!rows.length) return { inserted: false, dispatchId: null };
    await recordVerifiedWebhook(
      {
        binding,
        secretVersion,
        connectionId: event.connectionId,
        repositoryId: event.details.repositoryId,
        deliveryId: event.deliveryId,
        eventName,
      },
      tx,
    );
    return { inserted: true, dispatchId: await projectWork(tx, rows[0].id) };
  });
}

// A verified picker selection or signed receipt establishes repository identity.
// A configured webhook ID alone does not establish the checkout.
export async function verifiedRepositoryIds(
  db: Pick<EventTransaction, "select">,
  projectId: string,
  remote: string,
  selected?: RepoConfig["selectedRepository"],
) {
  const ids = new Set<string>();
  const identity = remoteIdentity(remote);
  if (!identity) return ids;
  // Receipts for the previous occupant of this path may still exist.
  if (selected) return ids.add(selectedRepositoryId(identity, selected));
  const connections = loadWebhookConnections(process.env);
  if (!connections.size) return ids;
  const receipts = await db.select().from(repositoryWebhookReceipts);
  for (const receipt of receipts) {
    const connection = connections.get(receipt.connectionId);
    if (!connection || connection.projectsByRepository.get(receipt.repositoryId) !== projectId) continue;
    const { provider, origin } = connection;
    if (!identity.startsWith(new URL(origin).host + "/")) continue;
    if (receipt.binding !== receiptBinding(provider, origin, projectId, remote)) continue;
    ids.add(provider === "github" && origin === "https://github.com"
      ? receipt.repositoryId : [provider, origin, receipt.repositoryId].join("|"));
  }
  return ids;
}

export async function listWebhookConnections(env: NodeJS.ProcessEnv) {
  const connections = loadWebhookConnections(env);
  if (connections.size === 0) return [];
  const receipts = await getDb().select().from(repositoryWebhookReceipts);
  const byRepository = new Map(
    receipts.map((entry) => [`${entry.connectionId}/${entry.repositoryId}`, entry]),
  );
  const { projects } = await loadConfig(env.CONFIG_ROOT ?? process.cwd());
  const publicUrl = env.X_TINKER_WEBHOOK_PUBLIC_URL;

  // Check once per connection, independently of the last successful delivery.
  const versions = new Map<string, string | null>();
  await Promise.all(Array.from(connections.values(), async (connection) => {
    const secret = await connection.readSecret().catch(() => null);
    if (secret) versions.set(connection.id, secret.version);
  }));
  return Array.from(connections.values()).flatMap((connection) =>
    Array.from(connection.projectsByRepository, ([repositoryId, projectId]) => {
      const prior = byRepository.get(`${connection.id}/${repositoryId}`);
      const repo = projects.find((p) => p.id === projectId)?.repo;
      const selected = repo?.selectedRepository;
      const receipt =
        (!selected || (selected.provider === connection.provider && selected.repositoryId === repositoryId)) &&
        prior?.binding === receiptBinding(connection.provider, connection.origin, projectId, repo?.remote)
          ? prior
          : null;
      return {
        origin: connection.origin,
        secretAvailable: versions.has(connection.id),
        secretChanged: !!receipt && versions.has(connection.id) && receipt.secretVersion !== versions.get(connection.id),
        lastDeliveryId: receipt?.deliveryId ?? null,
        connectionId: connection.id,
        repositoryId,
        projectId,
        provider: connection.provider,
        endpoint: publicUrl ? new URL(`/api/webhooks/${connection.id}`, publicUrl).href : null,
        verifiedAt: receipt?.verifiedAt.toISOString() ?? null,
        lastEvent: receipt?.eventName ?? null,
      };
    }),
  );
}

interface EventFilters {
  projectIds?: string[];
  search?: string;
  cursor?: string;
  limit: number;
  projectId?: string;
  kind?: RepositoryEventKind;
  needsAttention?: boolean;
}

const repositoryColumns = {
  id: repositoryEvents.id,
  provider: repositoryEvents.provider,
  projectId: repositoryEvents.projectId,
  kind: repositoryEvents.kind,
  needsAttention: repositoryEvents.needsAttention,
  details: repositoryEvents.details,
  receivedAt: repositoryEvents.receivedAt,
};

type Delivery = Pick<typeof repositoryEvents.$inferSelect, "provider" | "kind" | "projectId" | "details">;

function workIdentity({ provider, kind, details: d }: Delivery) {
  const url = URL.parse(d.url);
  if (!url || url.protocol !== "https:") return;
  const repositoryId = scopedRepositoryId(provider, url.origin, d.repositoryId);
  if (kind === "issue" && d.number) {
    return { repositoryId, key: issueWorkItemKey(repositoryId, d.number), source: "issue" };
  }
  if (kind === "change_request" && ["changes_requested", "review_edited", "review_dismissed"].includes(d.action)) {
    return { repositoryId, key: reviewKey(repositoryId, d.nativeId), source: "issue" };
  }
  if (kind === "change_request") {
    const repo = url.host + "/" + d.repositoryName;
    if (reviewProvider(repo, d.url) === provider) return { repositoryId, prUrl: d.url, repo };
  }
  if (kind === "ci_run" && d.commitSha && !d.tag && !d.ciDetail &&
      (d.headRepositoryId === undefined || d.headRepositoryId === d.repositoryId)) {
    const key = ciWorkItemKey(repositoryId, d.title, d.commitSha.toLowerCase(), d.workflowId, d.branch);
    return { repositoryId, key: d.ciSource === "status" ? "status:" + key : key, source: "ci_run" };
  }
}

// Resolve only this page's keys. A match describes the current work item for
// the same issue, review or workflow, not its state at the time of delivery.
async function withWork<T extends Delivery>(items: T[]) {
  const identities = items.map(workIdentity);
  const keys = [...new Set(identities.flatMap(identity => identity?.key ? [identity.key] : []))];
  const urls = [...new Set(identities.flatMap(identity => identity?.prUrl ? [identity.prUrl] : []))];
  const matches = keys.length || urls.length ? await getDb().select({
    prUrl: workItems.prUrl, remote: workItems.remote,
    key: workItems.idempotencyKey, id: workItems.id, status: workItems.status,
    projectId: workItems.projectId, repositoryId: workItems.repositoryId, source: workItems.source,
  }).from(workItems).where(or(
    keys.length ? inArray(workItems.idempotencyKey, keys) : undefined,
    urls.length ? inArray(workItems.prUrl, urls) : undefined,
  )) : [];
  const byKey = new Map(matches.map(item => [item.key, item]));
  return items.map((event, index) => {
    const identity = identities[index];
    let item: typeof matches[number] | undefined;
    if (identity?.prUrl) {
      // Review follow-ups can publish to the same PR. Only link its original publisher.
      const publishers = matches.filter(candidate =>
        candidate.projectId === event.projectId && candidate.prUrl === identity.prUrl &&
        !candidate.key.startsWith("review:") &&
        (candidate.repositoryId === identity.repositoryId ||
          (candidate.repositoryId === null && remoteIdentity(candidate.remote) === identity.repo)));
      if (publishers.length === 1) item = publishers[0];
    } else if (identity?.key) {
      const candidate = byKey.get(identity.key);
      if (candidate && candidate.projectId === event.projectId &&
          candidate.repositoryId === identity.repositoryId && candidate.source === identity.source) item = candidate;
    }
    return { ...event, workItem: item ? { id: item.id, status: item.status } : null };
  });
}

export async function getRepositoryEvent(id: string, projectIds?: string[]) {
  const [event] = await getDb()
    .select(repositoryColumns)
    .from(repositoryEvents)
    .where(and(eq(repositoryEvents.id, id),
      projectIds ? inArray(repositoryEvents.projectId, projectIds) : undefined))
    .limit(1);
  return event ? (await withWork([event]))[0]! : null;
}

export async function listRepositoryEvents(filters: EventFilters) {
  const d = repositoryEvents.details;
  const ref = forgeReference(filters.search);
  const rows = await getDb()
    .select({ ...repositoryColumns, stamp: cursorTime(repositoryEvents.receivedAt) })
    .from(repositoryEvents)
    .where(
      and(
        filters.projectIds ? inArray(repositoryEvents.projectId, filters.projectIds) : undefined,
        beforeCursor(filters.cursor, repositoryEvents.receivedAt, repositoryEvents.id),
        ref ? and(
          sql`${d}->>'number' = ${ref.number}`,
          sql`(${repositoryEvents.provider} = 'gitlab' AND ${repositoryEvents.kind} = 'change_request') = ${ref.mergeRequest}`,
        ) : matchesSearch(filters.search, repositoryEvents.id, repositoryEvents.projectId,
          sql`${d}->>'title'`, sql`${d}->>'repositoryName'`, sql`${d}->>'nativeId'`,
          sql`'#' || (${d}->>'number')`, sql`${d}->>'branch'`, sql`${d}->>'tag'`,
          sql`${d}->>'commitSha'`, sql`${d}->>'url'`),
        filters.projectId === undefined ? undefined : eq(repositoryEvents.projectId, filters.projectId),
        filters.kind === undefined ? undefined : eq(repositoryEvents.kind, filters.kind),
        filters.needsAttention === undefined
          ? undefined
          : eq(repositoryEvents.needsAttention, filters.needsAttention),
      ),
    )
    .orderBy(desc(repositoryEvents.receivedAt), desc(repositoryEvents.id))
    .limit(filters.limit + 1);
  const { items, nextCursor } = page(rows, filters.limit);
  return { items: await withWork(items.map(({ stamp, ...event }) => event)), nextCursor };
}
