import type { WorkItemStatus } from "@xartifact/x-tinker-shared";
import type { MessageKey } from "../i18n/messages";

export const statuses: Record<WorkItemStatus, MessageKey> = {
  received: "workReceived",
  approved: "workApproved",
  running: "workRunning",
  merged:"workMerged",pr_closed:"workClosed",
  pr_open: "workPrOpen",
  failed: "workFailed",
  rejected: "workRejected",
  superseded: "workSuperseded",
};

export type WorkDecision = "approve" | "reject" | "dispatch" | "retry" | "bind";

export function decisionNotice(
  decision: WorkDecision,
  result: { status: WorkItemStatus; dispatchRunId?: string | null; error?: string | null } | null | undefined,
): MessageKey {
  if (!result) return "workUnconfirmed";
  if (decision === "bind") return "workBound";
  if (decision === "reject") return "workDecisionRejected";
  if (result.status === "approved" && decision === "approve")
    return result.error ? "workApprovedBlocked" : "workDecisionApproved";
  if (result.status === "running" && result.dispatchRunId)
    return result.dispatchRunId.startsWith("worker-") ? "workQueued" : "workSent";
  // A fast callback or a superseding event can win the race with the response.
  return "workUpdated";
}
