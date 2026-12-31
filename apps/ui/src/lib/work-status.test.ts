import { expect, test } from "bun:test";
import { decisionNotice } from "./work-status";

test("enqueueing is not a Worker acknowledgement", () => {
  for (const decision of ["approve", "retry", "dispatch"] as const) {
    expect(decisionNotice(decision, { status: "running", dispatchRunId: "worker-1" })).toBe("workQueued");
    expect(decisionNotice(decision, { status: "running", dispatchRunId: "remote" })).toBe("workSent");
    expect(decisionNotice(decision, { status: "failed" })).toBe("workUpdated");
    expect(decisionNotice(decision, undefined)).toBe("workUnconfirmed");
  }
});

test("approval and blocked execution have distinct outcomes", () => {
  expect(decisionNotice("approve", { status: "approved" })).toBe("workDecisionApproved");
  expect(decisionNotice("approve", { status: "approved", error: "Dispatch is off." })).toBe("workApprovedBlocked");
  expect(decisionNotice("approve", { status: "superseded" })).toBe("workUpdated");
});
