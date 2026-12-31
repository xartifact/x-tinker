import { isDeepStrictEqual } from "node:util";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { getDb, workItems } from "@xartifact/x-tinker-db";
import { dispatchProject, loadConfig, type ProjectConfig } from "@xartifact/x-tinker-shared";
import { claimDispatch, noteUnconfirmed, recordDispatchBlocker, settleDispatch, type WorkItemRecord } from "../work-items/store.js";
import { issueRevision, ordinaryIssue } from "./issue-revision.js";
import { repairConnection } from "./connect.js";

type Journal = NonNullable<WorkItemRecord["connectRun"]>;
const sha = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
const identity = z.object({
  id: z.string().regex(/^(?!worker-)[\w-]{1,128}$/), provider: z.string(), connection: z.string(),
  capability: z.literal("repository.repair"), version: z.literal("1.0"), revision: z.number().int().positive(),
});
const response = z.union([
  identity.extend({ status: z.enum(["accepted", "running"]) }).strict(),
  identity.extend({ status: z.literal("failed"), error: z.object({ code: z.string().regex(/^[\w.-]{1,128}$/) }).strict() }).strict(),
  identity.extend({ status: z.literal("succeeded"), output: z.object({ commitSha: sha, prUrl: z.string().url() }).strict() }).strict(),
]);

async function apply(id: string, journal: Journal, data: unknown) {
  const snapshot = response.parse(data);
  if (snapshot.provider !== journal.provider || snapshot.connection !== journal.connection)
    throw new Error("Wrong App Connect target");
  const current = await getDb().transaction(async tx => {
    const [item] = await tx.select().from(workItems).where(and(eq(workItems.id, id),
      eq(workItems.dispatchAttemptId, journal.attemptId), eq(workItems.status, "running"))).for("update");
    const saved = item?.connectRun;
    if (!saved) return false;
    if (snapshot.status === "succeeded" &&
        (saved.publication?.stage !== "draft" || saved.publication.commitSha !== snapshot.output.commitSha))
      throw new Error("Unapproved publication");
    if (saved.invocationId && saved.invocationId !== snapshot.id) throw new Error("Invocation changed");
    if (snapshot.revision < saved.revision) return false;
    if ((snapshot.revision === saved.revision && snapshot.status !== saved.phase) ||
        (saved.phase === "running" && snapshot.status === "accepted") ||
        (["failed","succeeded"].includes(saved.phase) && snapshot.status !== saved.phase))
      throw new Error("Invalid status transition");
    // A terminal result may need to be applied again after a restart.
    if (snapshot.revision > saved.revision || item.error) {
      await tx.update(workItems).set({
        dispatchRunId: snapshot.id, error: null, updatedAt: new Date(),
        connectRun: { ...saved, invocationId: snapshot.id, revision: snapshot.revision, phase: snapshot.status },
      }).where(eq(workItems.id, id));
    }
    return true;
  });
  if (current && (snapshot.status === "succeeded" || snapshot.status === "failed")) {
    const result = await settleDispatch({
      workItemId: id, runId: snapshot.id, attemptId: journal.attemptId,
      ...(snapshot.status === "succeeded" ? snapshot.output : { error: "App Connect: " + snapshot.error.code }),
    });
    if (result.result === "invalid") throw new Error("Invalid publication");
  }
  return snapshot.id;
}

export async function recoverConnected(project: ProjectConfig | undefined, id: string, journal: Journal, env: NodeJS.ProcessEnv) {
  const b = project?.repairConnection;
  if (!project || !b || !b.publish || b.provider !== journal.provider || b.connection !== journal.connection ||
      b.origin !== journal.origin || b.instance !== journal.instance || b.resource !== journal.resource ||
      b.namespaceId !== journal.namespaceId || b.remote !== journal.remote || b.harness !== journal.harness)
    throw new Error("Restore the original connection");
  const client = await repairConnection(project, env);
  return apply(id, journal, await client.query(journal.attemptId, journal.invocationId));
}

export async function dispatchConnected(project: ProjectConfig, item: WorkItemRecord, retry: boolean,
  env: NodeJS.ProcessEnv, prompt: (item: WorkItemRecord, project: ProjectConfig) => string) {
  async function block(reason: string) {
    await recordDispatchBlocker(item, reason);
    return { dispatched: false, runId: null, reason };
  }
  const binding = project.repairConnection;
  if (!binding?.publish || (item.source === "issue" && !ordinaryIssue(item)))
    return block("App Connect requires publishing permission and a fixed source commit.");
  let client;
  try {
    client = await repairConnection(project, env);
    await client.preflight();
  } catch {
    return block("App Connect preflight failed. Check the connection and publishing permission.");
  }
  let sourceSha = item.commitSha;
  if (ordinaryIssue(item)) {
    try {
      sourceSha = await issueRevision(item);
    } catch {
      return block("Cannot verify the GitHub default branch. Check the repository and its credential grants.");
    }
  }
  if (!sourceSha || !sha.safeParse(sourceSha).success)
    return block("App Connect requires a fixed source commit.");
  const latest = await loadConfig(env.CONFIG_ROOT ?? process.cwd());
  if (!isDeepStrictEqual(project, dispatchProject(latest, item.projectId)))
    return block("Project changed during App Connect preflight.");
  const attemptId = crypto.randomUUID();
  const journal: Journal = {
    ...binding, attemptId, approvalId: item.decisionVersion, sourceSha,
    invocationId: null, revision: 0, phase: "pending",
  };
  const claimed = await claimDispatch(item, retry, {
    attemptId, nodeId: binding.provider, node: binding.origin, connectRun: journal,
    repository: item.remote, selectedRepository: project.repo.selectedRepository,
  });
  if (!claimed) return { dispatched: false, runId: null, reason: "Work item changed" };
  try {
    const reply = await client.submit({
      workItemId: item.id, attemptId, approvalId: journal.approvalId,
      revision: journal.sourceSha, instruction: prompt(claimed, project),
    });
    const runId = await apply(item.id, journal, reply);
    return { dispatched: true, runId };
  } catch {
    // Only read back from the original connection. Never resend the POST.
    try {
      const runId = await recoverConnected(project, item.id, journal, env);
      return { dispatched: true, runId };
    } catch {
      const reason = "App Connect outcome unknown. Check the original attempt. No new run started.";
      await noteUnconfirmed(item.id, reason, attemptId);
      return { dispatched: false, runId: null, reason };
    }
  }
}
