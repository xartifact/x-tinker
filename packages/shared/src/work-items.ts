export const workItemSources = ["ci_run", "issue", "xcart_task", "runtime"] as const;
export type WorkItemSource = (typeof workItemSources)[number];

export const workItemStatuses = [
  "received",
  "approved",
  "running",
  "pr_open",
  "merged",
  "pr_closed",
  "failed",
  "rejected",
  "superseded",
] as const;
export type WorkItemStatus = (typeof workItemStatuses)[number];

export function ciWorkItemKey(
  repositoryId: string,
  workflowName: string,
  commitSha: string,
  workflowId?: string,
  branch?: string,
) {
  const prefix = workflowId ? "ci-branch-workflow:" : "ci-branch-name:";
  return prefix + JSON.stringify([repositoryId, workflowId ?? workflowName, commitSha, branch ?? null]);
}

/** Only for matching existing rows, with a separate check on their stored branch. */
export function legacyCiWorkItemKey(repositoryId: string, workflowName: string, commitSha: string, workflowId?: string) {
  if (workflowId) return "ci-workflow:" + JSON.stringify([repositoryId, workflowId, commitSha]);
  return `ci:${repositoryId}:${workflowName}:${commitSha}`;
}

export function issueWorkItemKey(repositoryId: string, number: number) {
  return `issue:${repositoryId}:${number}`;
}

export function xcartWorkItemKey(taskId: string) {
  return `xcart:${taskId}`;
}
