import { TRPCError } from "@trpc/server";
import { cursorTime } from "../pagination.js";
import { eq } from "drizzle-orm";
import { events, getDb, workItems } from "@xartifact/x-tinker-db";
import { findProject, loadConfig, type ProjectConfig } from "@xartifact/x-tinker-shared";
import { rowOf, type WorkItemRecord } from "../work-items/store.js";
import { verifiedRepositoryIds } from "../repository-events/store.js";
import { remoteIdentity } from "../repository-events/repository-scope.js";
import { getEvent } from "./store.js";

type Receipt = { projectId: string; receipt: string };

function checkReceipt(current: Receipt | undefined, expected: Receipt) {
  if (!current) throw new TRPCError({ code: "NOT_FOUND", message: "Event no longer available." });
  if (current.projectId !== expected.projectId || current.receipt !== expected.receipt)
    throw new TRPCError({ code: "CONFLICT", message: "Event receipt changed. Refresh the event list." });
}

export async function findRepair(eventId: string, expected?: Receipt) {
  if (expected) {
    const [source] = await getDb()
      .select({ projectId: events.projectId, receipt: cursorTime(events.createdAt), item: workItems })
      .from(events)
      .leftJoin(workItems, eq(workItems.sourceEventId, events.id))
      .where(eq(events.id, eventId));
    checkReceipt(source, expected);
    return source?.item ? rowOf(source.item) : null;
  }
  const [row] = await getDb().select().from(workItems).where(eq(workItems.sourceEventId, eventId));
  return row ? rowOf(row) : null;
}

export async function createRepair(eventId: string, root: string, expected?: Receipt, namespaceId?: string) {
  const config = await loadConfig(root);
  return getDb().transaction(async (tx) => {
    const [row] = await tx.select({
      id: events.id, projectId: events.projectId, rawEvent: events.rawEvent,
      errorType: events.errorType, message: events.message, sourceFile: events.sourceFile,
      sourceLine: events.sourceLine, receipt: cursorTime(events.createdAt),
    }).from(events).where(eq(events.id, eventId)).for("share");
    if (expected) checkReceipt(row, expected);
    if (!row) throw new TRPCError({ code: "NOT_FOUND" });
    const project = findProject(config, row.projectId);
    if (namespaceId && (!project || (project.namespaceId ?? "default") !== namespaceId))
      throw new TRPCError({ code: "NOT_FOUND" });
    const [previous] = await tx.select().from(workItems).where(eq(workItems.sourceEventId, row.id));
    if (previous) return rowOf(previous);
    if (!project) throw new TRPCError({ code: "BAD_REQUEST", message: "Register this project first." });
    const repo = row.rawEvent.repository;
    const ids = await verifiedRepositoryIds(tx, project.id, project.repo.remote, project.repo.selectedRepository);
    const [item] = await tx
      .insert(workItems)
      .values({
        projectId: project.id,
        source: "runtime",
        repositoryId: ids.size === 1 ? [...ids][0] : null,
        sourceEventId: row.id,
        idempotencyKey: "runtime:" + row.id,
        status: "received",
        policy: "approve",
        title: (row.errorType + ": " + row.message).slice(0, 500),
        body: row.sourceFile + ":" + row.sourceLine,
        url: "",
        remote: project.repo.remote,
        branch: typeof repo?.branch === "string" ? repo.branch : null,
        commitSha: typeof repo?.commitSha === "string" ? repo.commitSha : null,
      })
      .onConflictDoNothing()
      .returning();
    if (item) return rowOf(item);
    const [existing] = await tx.select().from(workItems).where(eq(workItems.sourceEventId, row.id));
    return rowOf(existing);
  });
}

// SDK data cannot choose a checkout. Validate again on every dispatch, including retries.
export async function runtimeBlocker(item: WorkItemRecord, project?: ProjectConfig) {
  if (!project || !item.sourceEventId || !item.remote || item.remote !== project.repo.remote) {
    return "The source project or its registered repository has changed.";
  }
  const event = await getEvent(item.sourceEventId);
  const repo = event?.repository;
  const identity = remoteIdentity(item.remote);
  const path = identity?.slice(identity.indexOf("/") + 1);
  if (
    event?.projectId !== project.id ||
    !repo ||
    !path ||
    typeof repo.owner !== "string" ||
    typeof repo.name !== "string" || repo.name.includes("/") ||
    path.toLowerCase() !== (repo.owner + "/" + repo.name).toLowerCase()
  ) {
    return "The event repository does not match the registered project.";
  }
  if (
    !item.commitSha ||
    typeof repo.commitSha !== "string" ||
    !/^[0-9a-f]{40}$/i.test(repo.commitSha) ||
    item.commitSha !== repo.commitSha.toLowerCase() ||
    !item.branch ||
    item.branch !== repo.branch ||
    !/^[a-zA-Z0-9_][a-zA-Z0-9_./-]*$/.test(item.branch) ||
    item.branch.includes("..") ||
    item.branch === "HEAD" ||
    item.branch.split("/").some(part => !part || part.startsWith(".") || part.endsWith(".lock")) ||
    item.branch.endsWith(".")
  ) {
    return "The runtime event needs a full commit SHA and a valid branch.";
  }
  const ids = await verifiedRepositoryIds(getDb(), project.id, item.remote, project.repo.selectedRepository);
  if (ids.size > 1) return "The project has multiple verified repository IDs.";
  if (item.repositoryId && !ids.has(item.repositoryId)) return "The verified repository binding has changed.";
  return null;
}
