import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { RepositoryEventDetails, RepositoryEventKind } from "@xartifact/x-tinker-shared";

const positiveId = z.number().int().positive().safe();
const eventBase = z.object({
  action: z.string().min(1).max(80),
  repository: z.object({
    id: positiveId,
    full_name: z.string().min(1).max(300),
    default_branch: z.string().min(1).max(300).optional(),
  }),
});
const issueFields = z.object({
  id: positiveId,
  number: positiveId,
  title: z.string().min(1).max(1000),
  /** Present on every real payload; `null` is a valid "no description". */
  body: z.string().max(65536).nullish(),
  html_url: z.string().url(),
  updated_at: z.string().datetime({ offset: true }).optional(),
});
const commitSha = z.string().regex(/^[0-9a-f]{40}$/i).toLowerCase();
const pullRequestEvent = eventBase.extend({
  pull_request: issueFields.extend({
    merged: z.boolean().optional(),
    head: z.object({ ref: z.string(), sha: commitSha }),
  }),
});
const issueEvent = eventBase.extend({ issue: issueFields });
const zeroSha = "0".repeat(40);
const pushEvent = z.object({
  ref: z.string().min(1).max(300),
  before: commitSha,
  after: commitSha,
  created: z.boolean(),
  deleted: z.boolean(),
  forced: z.boolean(),
  compare: z.string().url(),
  head_commit: z
    .object({
      id: commitSha,
      message: z.string().max(20000),
      timestamp: z.string().datetime({ offset: true }),
      url: z.string().url(),
    })
    .nullable(),
  repository: eventBase.shape.repository,
});
const workflowEvent = eventBase.extend({
  workflow_run: z.object({
    id: positiveId,
    name: z.string().min(1).max(1000).nullish(),
    html_url: z.string().url(),
    head_branch: z.string().nullish(),
    head_repository: z.object({ id: positiveId }).nullish(),
    event: z.string().optional(),
    head_sha: commitSha,
    conclusion: z.string().min(1).max(80),
    workflow_id: positiveId.optional(),
    run_attempt: z.number().int().positive().optional(),
    updated_at: z.string().datetime({ offset: true }).optional(),
  }),
});
const attentionConclusions = new Set(["failure", "timed_out", "startup_failure"]);
const pingPayload = z.object({ repository: z.object({ id: positiveId }).optional() });

export interface ParsedEvent {
  kind: RepositoryEventKind;
  needsAttention: boolean;
  details: RepositoryEventDetails;
}

function verifySignature(headers: Headers, body: Uint8Array, secret: string): boolean {
  const header = headers.get("X-Hub-Signature-256");
  if (!header || !/^sha256=[0-9a-f]{64}$/i.test(header)) return false;

  const supplied = Buffer.from(header.slice(7), "hex");
  const expected = createHmac("sha256", secret).update(body).digest();
  return timingSafeEqual(expected, supplied);
}

function readDelivery(headers: Headers) {
  const eventName = headers.get("X-GitHub-Event");
  const deliveryId = headers.get("X-GitHub-Delivery");
  if (!eventName || !deliveryId || !/^[a-zA-Z0-9_-]{1,128}$/.test(deliveryId)) return undefined;
  return { eventName, deliveryId };
}

function repositoryDetails(
  envelope: z.infer<typeof eventBase>,
  object: { id: number; html_url: string; updated_at?: string },
) {
  return {
    repositoryId: String(envelope.repository.id),
    repositoryName: envelope.repository.full_name,
    nativeId: String(object.id),
    action: envelope.action,
    url: object.html_url,
    occurredAt: object.updated_at,
  };
}

function refName(ref: string) {
  if (ref.startsWith("refs/heads/")) return { kind: "branch" as const, name: ref.slice("refs/heads/".length) };
  if (ref.startsWith("refs/tags/")) return { kind: "tag" as const, name: ref.slice("refs/tags/".length) };
  return { kind: "other" as const, name: ref };
}

function parsePush(input: unknown): ParsedEvent {
  const envelope = pushEvent.parse(input);
  const ref = refName(envelope.ref);
  const deleted = envelope.deleted;
  const headSha = envelope.after === zeroSha ? undefined : envelope.after;
  const subject = envelope.head_commit?.message.split(/\r?\n/, 1)[0]?.trim();
  const action = deleted
    ? "deleted"
    : envelope.forced
      ? "forced"
      : ref.kind === "tag"
        ? "tagged"
        : envelope.created
          ? "created"
          : "pushed";
  return {
    kind: "push",
    needsAttention: false,
    details: {
      repositoryId: String(envelope.repository.id),
      repositoryName: envelope.repository.full_name,
      nativeId: headSha ?? (envelope.before === zeroSha ? envelope.ref : envelope.before),
      action,
      title: (subject || (deleted ? `Deleted ${ref.name}` : ref.name)).slice(0, 1000),
      url: envelope.head_commit?.url ?? envelope.compare,
      occurredAt: envelope.head_commit?.timestamp,
      branch: ref.name,
      tag: ref.kind === "tag" ? ref.name : undefined,
      commitSha: headSha,
    },
  };
}

function parseEvent(eventName: string, input: unknown): ParsedEvent | undefined {
  switch (eventName) {
    case "pull_request_review": {
      const review = z
        .object({
          action: z.string(),
          review: z.object({
            id: positiveId,
            state: z.string(),
            body: z.string().max(65536).nullable(),
            commit_id: commitSha,
            submitted_at: z.string().datetime({ offset: true }).nullish(),
          }),
        })
        .parse(input);
      const dismissed = review.action === "dismissed";
      const edited = review.action === "edited";
      if (!dismissed && ((!edited && review.action !== "submitted") ||
          review.review.state.toLowerCase() !== "changes_requested")) return;
      // Invalidation targets the review ID even when the PR head has since advanced.
      const invalidate = dismissed || edited;
      const event = parseEvent("pull_request", input)!;
      if (!invalidate && event.details.commitSha !== review.review.commit_id) return;
      return {
        ...event,
        needsAttention: !invalidate,
        details: {
          ...event.details,
          action: dismissed ? "review_dismissed" : edited ? "review_edited" : "changes_requested",
          nativeId: String(review.review.id),
          reviewSubmittedAt: review.review.submitted_at ?? undefined,
          body: invalidate ? undefined : review.review.body ?? undefined,
        },
      };
    }
    case "pull_request": {
      const envelope = pullRequestEvent.parse(input);
      const pr = envelope.pull_request;
      return {
        kind: "change_request",
        needsAttention: false,
        details: {
          ...repositoryDetails(envelope, pr),
          action: envelope.action === "closed" && pr.merged ? "merged" : envelope.action,
          title: pr.title,
          number: pr.number,
          branch: pr.head.ref,
          commitSha: pr.head.sha,
        },
      };
    }
    case "issues": {
      const envelope = issueEvent.parse(input);
      return {
        kind: "issue",
        needsAttention: false,
        details: {
          ...repositoryDetails(envelope, envelope.issue),
          title: envelope.issue.title,
          number: envelope.issue.number,
          body: envelope.issue.body ?? undefined,
          defaultBranch: envelope.repository.default_branch,
        },
      };
    }
    case "push":
      return parsePush(input);
    case "workflow_run": {
      if (eventBase.parse(input).action !== "completed") return undefined;
      const envelope = workflowEvent.parse(input);
      const run = envelope.workflow_run;
      // The envelope identifies the workflow owner. A pull request can run
      // against a different repository with an identical branch and SHA.
      const expectsHead = run.event === "pull_request" || run.event === "pull_request_target";
      const headRepositoryId = run.head_repository
        ? String(run.head_repository.id)
        : run.head_repository === null || expectsHead ? null : undefined;
      const external = headRepositoryId !== undefined && headRepositoryId !== String(envelope.repository.id);
      return {
        kind: "ci_run",
        needsAttention: attentionConclusions.has(run.conclusion),
        details: {
          ...repositoryDetails(envelope, run),
          title: run.name ?? `Workflow run ${run.id}`,
          branch: run.head_branch ?? undefined,
          commitSha: run.head_sha,
          conclusion: run.conclusion,
          ciSource: "workflow",
          ...(headRepositoryId !== undefined && { headRepositoryId }),
          ...(external && { ciDetail: true }),
          workflowId: run.workflow_id?.toString(),
          attempt: run.run_attempt,
        },
      };
    }
    default:
      return undefined;
  }
}

function readPingRepositoryId(input: unknown): string | undefined {
  const repository = pingPayload.parse(input).repository;
  return repository ? String(repository.id) : undefined;
}

export const githubWebhook = { verifySignature, readDelivery, parseEvent, readPingRepositoryId };
