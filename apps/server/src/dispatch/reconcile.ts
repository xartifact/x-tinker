import { recoverConnected } from "./connected-run.js";
import { dispatchDiagnostic } from "./diagnostic.js";
import { integrationSecret } from "../secret-source.js";
import { getDb, workItems } from "@xartifact/x-tinker-db";
import { dispatchProject, loadConfig } from "@xartifact/x-tinker-shared";
import { and, eq, isNotNull, isNull, notLike, or, sql } from "drizzle-orm";
import { attachDispatchRun, settleDispatch } from "../work-items/store.js";
import { nodeHeaders, findAcceptedRun, validRemoteRun, validArbiterOrigin, invalidArbiterOrigin } from "./index.js";

const unavailable = "Cannot confirm remote execution. Check x-arbiter connectivity, token and version. No new run started.";

// The callback and the poller can race. Only change a warning on the exact
// attempt observed at the start of this read, while it is still running.
export async function reconcileDispatches(env: NodeJS.ProcessEnv = process.env) {
  const db = getDb();
  const items = await db.select({
    id: workItems.id, projectId: workItems.projectId, node: workItems.dispatchNode, nodeId: workItems.dispatchNodeId,
    connectRun: workItems.connectRun, attemptId: workItems.dispatchAttemptId, runId: workItems.dispatchRunId,
  }).from(workItems).where(and(eq(workItems.status, "running"), or(
    isNotNull(workItems.dispatchAttemptId), notLike(workItems.dispatchRunId, "worker-%"),
  )));
  if (!items.length) return;
  const config = await loadConfig(env.CONFIG_ROOT ?? process.cwd());
  const token = await integrationSecret(env, "X_TINKER_ARBITER_TOKEN");

  async function check(item: typeof items[number]) {
    const { id, attemptId } = item;
    let { runId } = item;
    if (runId && !validRemoteRun(runId)) return;
    async function warn(error: string | null) {
      await db.update(workItems).set({ error, updatedAt: new Date() }).where(and(
        eq(workItems.id, id), eq(workItems.status, "running"),
        attemptId ? eq(workItems.dispatchAttemptId, attemptId) : isNull(workItems.dispatchAttemptId),
        runId ? eq(workItems.dispatchRunId, runId) : isNull(workItems.dispatchRunId),
        sql`${workItems.error} IS DISTINCT FROM ${error}::text`,
      ));
    }
    if (item.connectRun) {
      try {
        await recoverConnected(dispatchProject(config, item.projectId), id, item.connectRun, env);
      } catch {
        await warn("Cannot confirm App Connect execution. Check the original connection. No new run started.");
      }
      return;
    }
    const url = dispatchProject(config, item.projectId)?.arbiterUrl;
    if (!url || !token) return warn(unavailable);
    if (!validArbiterOrigin(url.trim())) return warn(invalidArbiterOrigin);
    const node = new URL("/v1/dispatch", url.trim()).href;
    if (item.node && item.node !== node) return warn("Restore the original x-arbiter URL to check this run.");
    if (!runId && attemptId) {
      runId = await findAcceptedRun(node, token, attemptId, id, item.nodeId);
      if (!runId) return warn(unavailable);
      if (!await attachDispatchRun(id, runId, attemptId)) return;
    }
    if (!runId) return;
    const response = await fetch(node + "/runs/" + runId, {
      headers: nodeHeaders(token, item.nodeId), signal: AbortSignal.timeout(8000), redirect: "error",
    }).catch(() => null);
    if (!response?.ok) return warn(unavailable);
    const data = await response.json().catch(() => null) as Record<string, unknown> | null;
    if (!data || (item.nodeId && data.nodeId !== item.nodeId) || data.runId !== runId || data.workItemId !== id || (attemptId && data.attemptId !== attemptId))
      return warn(unavailable);
    if (data.status === "running") return warn(null);
    if (data.status === "failed" && data.prUrl == null && data.commitSha == null && typeof data.error === "string" && data.error.trim()) {
      const secret = await integrationSecret(env, "X_TINKER_DISPATCH_SECRET");
      await settleDispatch({ workItemId: id, attemptId, runId, error: dispatchDiagnostic(data.error, token, secret) });
      return;
    }
    if (data.status === "succeeded" && data.error == null && typeof data.prUrl === "string" && typeof data.commitSha === "string") {
      const result = await settleDispatch({ workItemId: id, attemptId, runId, prUrl: data.prUrl, commitSha: data.commitSha });
      if (result.result === "invalid") return warn("Invalid remote result. Check the repository, PR URL and commit SHA.");
      return;
    }
    await warn(unavailable);
  }

  let next = 0;
  await Promise.all(Array.from({ length: Math.min(4, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++];
      await check(item).catch(() => console.error("[dispatch] reconciliation failed", item.id));
    }
  }));
}

export function startReconciliation() {
  async function poll() {
    try { await reconcileDispatches(); }
    catch { console.error("[dispatch] unable to load pending remote runs"); }
    setTimeout(poll, 30_000).unref();
  }
  void poll();
}
