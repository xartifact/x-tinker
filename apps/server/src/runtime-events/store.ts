import { beforeCursor, cursorTime, page } from "../pagination.js";
import { getDb, events, fixes } from "@xartifact/x-tinker-db";
import { sql, and, or, eq, desc, inArray } from "drizzle-orm";
import type { ErrorEvent, FixResult } from "@xartifact/x-tinker-shared";

// ─── Event ─────────────────────────────────────────────────────

export async function recordEvent(event: ErrorEvent): Promise<void> {
  const db = getDb();
  const ctx = event.sourceContext ?? { filePath: "unknown", line: 0, before: [], lineContent: "", after: [] };
  await db
    .insert(events)
    .values({
      id: event.id,
      projectId: event.projectId,
      errorType: event.errorType,
      message: event.message,
      stackTrace: event.stackTrace,
      sourceFile: ctx.filePath,
      sourceLine: String(ctx.line ?? 0),
      environment: event.environment ?? null,
      occurredAt: Number.isFinite(Date.parse(event.timestamp)) ? new Date(event.timestamp) : null,
      rawEvent: event,
    })
    .onConflictDoNothing({ target: events.id });
}

export async function getEvent(id: string, projectIds?: string[]): Promise<ErrorEvent | null> {
  const db = getDb();
  const rows = await db.select().from(events).where(and(eq(events.id, id),
    projectIds ? inArray(events.projectId, projectIds) : undefined)).limit(1);
  return rows[0] ? (rows[0].rawEvent as unknown as ErrorEvent) : null;
}

function toFixResult(r: typeof fixes.$inferSelect): FixResult {
  return {
    eventId: r.eventId,
    patch: { diff: r.diff, files: r.files, summary: r.summary },
    status: r.status as FixResult["status"],
    verificationOutput: r.verificationOutput ?? undefined,
    commitSha: r.commitSha ?? undefined,
    error: r.error ?? undefined,
  };
}

// ─── Combined ──────────────────────────────────────────────────

export interface EventWithFix {
  event: ErrorEvent;
  fix: FixResult | null;
}

// A tuple avoids collisions from separators in user-supplied paths. When no
// frame is available, use the message rather than grouping every unknown error.
const location = sql`coalesce(nullif(nullif(${events.sourceFile}, 'unknown'), ''),
  ${events.rawEvent}->'frames'->0->>'file')`;
const fingerprint = sql`jsonb_build_array(${events.projectId}, ${events.errorType},
  ${location}, coalesce(nullif(${events.sourceLine}, '0'), ${events.rawEvent}->'frames'->0->>'line'),
  case when ${location} is null then coalesce(nullif(split_part(${events.stackTrace}, chr(10), 2), ''), ${events.message}) end)`;

export async function listEventsWithFixes(
  limit = 50,
  projectId?: string,
  cursor?: string,
  options: {
    grouped?: boolean;
    projectIds?: string[];
    groupEventId?: string;
    search?: string;
    namedProjects?: string[];
    repairStatus?: FixResult["status"] | "unrecorded";
  } = {},
) {
  const db = getDb();
  const scope = and(
    options.projectIds ? inArray(events.projectId, options.projectIds) : undefined,
    projectId ? eq(events.projectId, projectId) : undefined,
  );
  const anchor = options.groupEventId
    ? db.select({ key: fingerprint }).from(events).where(and(scope, eq(events.id, options.groupEventId)))
    : undefined;
  const term = options.search;
  // Literal substrings keep punctuation in filenames and error messages intact.
  const matches = term ? or(
    sql`strpos(lower(${events.message}), lower(${term})) > 0`,
    sql`strpos(lower(${events.errorType}), lower(${term})) > 0`,
    sql`strpos(lower(${events.projectId}), lower(${term})) > 0`,
    sql`strpos(lower(${events.sourceFile} || ':' || ${events.sourceLine}), lower(${term})) > 0`,
    options.namedProjects?.length ? inArray(events.projectId, options.namedProjects) : undefined,
  ) : undefined;
  const latestStatus = sql`coalesce((select status from fixes where event_id = ${events.id}
    order by created_at desc, id desc limit 1), 'unrecorded')`;
  const filters = and(
    scope,
    anchor ? sql`${fingerprint} = (${anchor})` : undefined,
    matches,
    options.repairStatus ? eq(latestStatus, options.repairStatus) : undefined,
  );
  const partition = fingerprint;
  const occurred = sql`coalesce(${events.occurredAt}, ${events.createdAt} at time zone 'UTC')`;
  // Apply the cursor outside the partition so a group cannot reappear on page two.
  const ranked = db
    .select({
      id: events.id,
      createdAt: events.createdAt,
      rawEvent: events.rawEvent,
      position:
        sql<number>`row_number() over (partition by ${partition} order by ${events.createdAt} desc, ${events.id} desc)`.as(
          "position",
        ),
      count: sql<number>`count(*) over (partition by ${partition})`.mapWith(Number).as("occurrences"),
      first: sql<string>`min(${occurred}) over (partition by ${partition})`.as("first_seen"),
      last: sql<string>`max(${occurred}) over (partition by ${partition})`.as("last_seen"),
    })
    .from(events)
    .where(filters)
    .as("ranked");
  const rows = options.grouped
    ? await db
        .select({
          id: ranked.id,
          rawEvent: ranked.rawEvent,
          stamp: cursorTime(ranked.createdAt),
          group: { count: ranked.count, first: ranked.first, last: ranked.last },
        })
        .from(ranked)
        .where(and(eq(ranked.position, 1), beforeCursor(cursor, ranked.createdAt, ranked.id)))
        .orderBy(desc(ranked.createdAt), desc(ranked.id))
        .limit(limit + 1)
    : await db
        .select({ id: events.id, rawEvent: events.rawEvent, stamp: cursorTime(events.createdAt) })
        .from(events)
        .where(and(filters, beforeCursor(cursor, events.createdAt, events.id)))
        .orderBy(desc(events.createdAt), desc(events.id))
        .limit(limit + 1);

  const { items, nextCursor } = page<{
    id: string;
    stamp: string;
    rawEvent: ErrorEvent;
    group?: { count: number; first: string; last: string };
  }>(rows, limit);
  // Distinguish a missing anchor from an existing group with no matching rows.
  const groupUnavailable = anchor && !cursor && !items.length && !(await anchor.limit(1)).length;
  const eventIds = items.map((r) => r.id);
  const fixRows = await db
    .select()
    .from(fixes)
    .where(inArray(fixes.eventId, eventIds))
    .orderBy(desc(fixes.createdAt), desc(fixes.id));

  const fixByEventId = new Map<string, FixResult>();
  for (const r of fixRows) {
    if (!fixByEventId.has(r.eventId)) {
      fixByEventId.set(r.eventId, toFixResult(r));
    }
  }

  return {
    nextCursor,
    ...(groupUnavailable ? { groupUnavailable: true } : {}),
    items: items.map((r) => ({
      event: r.rawEvent,
      receipt: r.stamp,
      ...(r.group
        ? {
            group: {
              count: r.group.count,
              first: new Date(r.group.first).toISOString(),
              last: new Date(r.group.last).toISOString(),
            },
          }
        : {}),
      fix: fixByEventId.get(r.id) ?? null,
    })),
  };
}
