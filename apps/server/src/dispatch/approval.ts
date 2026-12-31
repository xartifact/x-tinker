import { timingSafeEqual } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { getDb, workItems } from "@xartifact/x-tinker-db";
import { dispatchProject, loadConfig } from "@xartifact/x-tinker-shared";
import { integrationSecret } from "../secret-source.js";
import { matchesWorkItemRepository } from "../repository-events/repository-scope.js";
import { issueRevision, ordinaryIssue } from "./issue-revision.js";
import { repairConnection } from "./connect.js";

const key = z.string().min(1).max(128);
const schema = z.object({
  provider: key, connection: key, resource: key, harness: key,
  workItemId: z.string().uuid(), invocationId: key, attemptId: key, approvalId: key,
  branch: key.optional(), commitSha: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/).optional(),
  revision: key, publish: z.boolean(), stage: z.enum(["prepare", "execute", "push", "draft"]),
}).strict();

export async function authorizedReviewer(env: NodeJS.ProcessEnv, header?: string) {
  const secret = await integrationSecret(env, "X_TINKER_CONNECT_APPROVAL_TOKEN");
  if (!secret || !header) return false;
  const expected = Buffer.from("Bearer " + secret);
  const supplied = Buffer.from(header);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

export async function reviewRepair(env: NodeJS.ProcessEnv, input: unknown) {
  const request = schema.parse(input);
  async function inspect() {
    const [row] = await getDb().select().from(workItems).where(eq(workItems.id, request.workItemId));
    const run = row?.connectRun;
    if (!run || run.revoked || row.status !== "running" || row.ciPassedDuringDispatch ||
        row.remoteIssueFailureStatus || !["accepted", "running"].includes(run.phase) ||
        run.sourceSha !== request.revision || (!ordinaryIssue(row) && row.commitSha?.toLowerCase() !== run.sourceSha) ||
        row.dispatchAttemptId !== request.attemptId || row.dispatchRunId !== request.invocationId ||
        !request.publish || run.provider !== request.provider || run.connection !== request.connection ||
        run.resource !== request.resource || run.harness !== request.harness ||
        run.approvalId !== request.approvalId || run.invocationId !== request.invocationId ||
        run.attemptId !== request.attemptId) throw new Error("Stale approval");
    const config = await loadConfig(env.CONFIG_ROOT ?? process.cwd());
    const project = dispatchProject(config, row.projectId);
    const binding = project?.repairConnection;
    if (!project || project.executionMode !== "connect" || !binding?.publish ||
        !matchesWorkItemRepository(project.repo, row) || project.repo.remote !== run.remote ||
        (project.namespaceId ?? "default") !== run.namespaceId || binding.origin !== run.origin ||
        binding.provider !== run.provider || binding.connection !== run.connection ||
        binding.instance !== run.instance || binding.resource !== run.resource || binding.harness !== run.harness)
      throw new Error("Stale connection");
    return { project, row };
  }
  const { project, row } = await inspect();
  // Check current permissions at the pinned provider, then re-read local state
  // so an edit or revocation during the network round trip wins.
  await (await repairConnection(project, env)).preflight();
  if (ordinaryIssue(row) && await issueRevision(row) !== request.revision) throw new Error("Stale GitHub default branch");
  const { row: latest } = await inspect();
  const { approvalId, attemptId, invocationId, stage, branch, commitSha } = request;
  const answer = { allowed: true, approvalId, attemptId, invocationId, stage };
  const run = latest.connectRun!;
  if (stage === "prepare" || stage === "execute") {
    if (branch || commitSha || run.publication) throw new Error("Invalid execution phase");
    return answer;
  }
  const fixed = run.publication;
  if (branch !== "x-tinker/fix/" + latest.id || !commitSha || commitSha === run.sourceSha ||
      (stage === "draft" && !fixed) || (stage === "push" && fixed?.stage === "draft") ||
      (fixed && (fixed.branch !== branch || fixed.commitSha !== commitSha)))
    throw new Error("Publication target changed");
  // The work item revision changes on every write, including edits and
  // concurrent approval checks. Only one candidate can win this transition.
  if (fixed?.stage !== stage) {
    if (!latest.decisionRevision) throw new Error("Missing review revision");
    const [saved] = await getDb().update(workItems).set({
      connectRun: { ...run, publication: { branch, commitSha, stage } },
    }).where(and(eq(workItems.id, latest.id), eq(workItems.decisionRevision, latest.decisionRevision)))
      .returning({ id: workItems.id });
    if (!saved) throw new Error("Review state changed");
  }
  return { ...answer, branch, commitSha };
}
