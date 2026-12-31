import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { githubWebhook } from "./github.js";
import type { RepositoryEventDetails, RepositoryEventKind } from "@xartifact/x-tinker-shared";

const id = z.number().int().positive().safe();
const text = z.string().min(1).max(1000);
const sha = z.string().regex(/^[0-9a-f]{40}$/i).toLowerCase();
const url = z.string().url();
const envelope = z.object({
  id,
  name: z.string().optional(),
  web_url: url,
  path_with_namespace: text,
  default_branch: text.optional(),
});
function delivery(eventName: string | null, deliveryId: string | null) {
  if (eventName && deliveryId && /^[\w-]{1,128}$/.test(deliveryId)) return { eventName, deliveryId };
}
function eventTime(value: unknown) {
  if (typeof value !== "string") return undefined;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined;
}

function parseGitlab(event: string, input: unknown) {
  const payload = z
    .object({ project: envelope, object_attributes: z.record(z.unknown()).optional() })
    .passthrough()
    .parse(input);
  const p = payload.project;
  const a = payload.object_attributes ?? {};
  function result(
    kind: RepositoryEventKind,
    details: Omit<RepositoryEventDetails, "repositoryId" | "repositoryName">,
    needsAttention = false,
  ) {
    return {
      kind,
      needsAttention,
      details: { repositoryId: String(p.id), repositoryName: p.path_with_namespace, ...details },
    };
  }
  if (event === "Issue Hook" || event === "Merge Request Hook") {
    const issue = event === "Issue Hook";
    const number = id.parse(a.iid);
    const action = text.parse(a.action);
    const normalized =
      (
        { open: "opened", close: "closed", reopen: "reopened", update: "edited", merge: "merged" } as Record<
          string,
          string
        >
      )[action] ?? action;
    const last = z.object({ id: sha }).nullish().parse(a.last_commit);
    return result(issue ? "issue" : "change_request", {
      nativeId: String(id.parse(a.id)),
      number,
      title: text.parse(a.title),
      url: url.parse(a.url),
      action: normalized,
      occurredAt: eventTime(a.updated_at),
      defaultBranch: p.default_branch,
      body: z.string().max(65536).nullish().parse(a.description) ?? undefined,
      branch: z.string().optional().parse(a.source_branch),
      commitSha: last?.id,
    });
  }
  if (event === "Push Hook" || event === "Tag Push Hook") {
    const ref = text.parse(payload.ref);
    const isTag = event === "Tag Push Hook" || ref.startsWith("refs/tags/");
    const branch = text.parse(ref.replace(/^refs\/(heads|tags)\//, ""));
    const after = sha.parse(payload.after);
    const deleted = /^0+$/.test(after);
    const nativeId = deleted ? sha.parse(payload.before) : after;
    return result("push", {
      nativeId,
      branch,
      tag: isTag ? branch : undefined,
      commitSha: deleted ? undefined : after,
      action: deleted ? "deleted" : isTag ? "tagged" : "pushed",
      title: branch,
      url: deleted ? p.web_url : p.web_url + "/-/commit/" + after,
    });
  }
  if (event === "Pipeline Hook" || event === "Job Hook") {
    const job = event === "Job Hook";
    const state = text.parse(job ? payload.build_status : a.status);
    if (!["success", "failed", "canceled", "skipped"].includes(state)) return;
    const nativeId = String(id.parse(job ? payload.build_id : a.id));
    const ref = text.parse(job ? payload.ref : a.ref);
    const tag = z.boolean().nullish().parse(job ? payload.tag : a.tag);
    const isTag = tag === true || ref.startsWith("refs/tags/");
    // A merge request pipeline can run in the target project on a synthetic ref.
    const mr = !job && !isTag
      ? z.object({ source_project_id: id.nullish(), source_branch: text.nullish() }).nullish().parse(payload.merge_request)
      : undefined;
    const isMergeRequest = !job && !isTag &&
      (mr != null || a.source === "merge_request_event" || ref.startsWith("refs/merge-requests/"));
    const headRepositoryId = mr?.source_project_id ? String(mr.source_project_id) : null;
    const recordOnly = job || (isMergeRequest && (mr?.source_project_id !== p.id || !mr.source_branch));
    return result(
      "ci_run",
      {
        nativeId,
        action: "completed",
        ciDetail: recordOnly || undefined,
        ...(isMergeRequest && { headRepositoryId }),
        ciSource: job ? "job" : "pipeline",
        occurredAt: job ? undefined : eventTime(a.finished_at),
        title: job ? text.parse(payload.build_name) : text.parse(a.name || "Pipeline"),
        url: p.web_url + (job ? "/-/jobs/" : "/-/pipelines/") + nativeId,
        branch: isTag ? undefined : mr?.source_branch ?? text.parse(ref.replace(/^refs\/heads\//, "")),
        tag: isTag ? text.parse(ref.replace(/^refs\/tags\//, "")) : undefined,
        commitSha: sha.parse(job ? payload.sha : a.sha),
        conclusion: state === "failed" ? "failure" : state,
      },
      state === "failed",
    );
  }
}
export const gitlabWebhook = {
  verifySignature(h: Headers, _b: Uint8Array, secret: string) {
    const token = Buffer.from(h.get("X-Gitlab-Token") ?? "");
    return token.length === Buffer.byteLength(secret) && timingSafeEqual(token, Buffer.from(secret));
  },
  readDelivery: (h: Headers) =>
    delivery(
      h.get("X-Gitlab-Event"),
      h.get("Idempotency-Key") || h.get("X-Gitlab-Event-UUID") || h.get("X-Gitlab-Webhook-UUID"),
    ),
  parseEvent: parseGitlab,
  readPingRepositoryId: () => undefined,
};
export const giteaWebhook = {
  verifySignature(h: Headers, b: Uint8Array, secret: string) {
    const sig = h.get("X-Gitea-Signature") ?? "";
    return (
      /^[a-f0-9]{64}$/i.test(sig) &&
      timingSafeEqual(Buffer.from(sig, "hex"), createHmac("sha256", secret).update(b).digest())
    );
  },
  readDelivery: (h: Headers) => delivery(h.get("X-Gitea-Event"), h.get("X-Gitea-Delivery")),
  readPingRepositoryId: githubWebhook.readPingRepositoryId,
  parseEvent(name: string, input: unknown) {
    const value = z.record(z.unknown()).parse(input);
    const obj = (key: string) => z.record(z.unknown()).parse(value[key]);
    if (name === "push") {
      const p = obj("repository");
      const head = z
        .array(z.record(z.unknown()))
        .parse(value.commits ?? [])
        .find((x) => x.id === value.after);
      return githubWebhook.parseEvent("push", {
        ...value,
        created: value.before === "0".repeat(40),
        deleted: value.after === "0".repeat(40),
        forced: value.forced ?? false,
        compare: value.compare_url || p.html_url,
        head_commit: head ?? null,
      });
    }
    if (name === "pull_request" || name === "issues") {
      const field = name === "issues" ? "issue" : "pull_request";
      const item = obj(field);
      return githubWebhook.parseEvent(name, {
        ...value,
        action: value.action,
        [field]: { ...item, number: item.number ?? item.index ?? value.number },
      });
    }
    if (name === "workflow_job" || name === "workflow_run") {
      const run = obj(name);
      if (!run.conclusion) return;
      const workflow = z
        .object({ id: z.unknown(), name: text.nullish(), path: text.nullish() })
        .nullish()
        .parse(value.workflow);
      const parsed = githubWebhook.parseEvent("workflow_run", {
        ...value,
        action: "completed",
        workflow_run: {
          ...run,
          workflow_id: undefined,
          name: run.name || workflow?.name || workflow?.path || run.path,
          html_url: run.html_url || run.url,
          head_sha: run.head_sha || run.sha,
        },
      });
      if (parsed && name === "workflow_run") {
        const native = run.workflow_id ?? workflow?.id;
        const identity = z.union([id, text]).safeParse(native);
        if (identity.success) parsed.details.workflowId = String(identity.data);
      }
      if (parsed && name === "workflow_job") {
        parsed.details.ciDetail = true;
        parsed.details.ciSource = "job";
      }
      return parsed;
    }
    if (name === "status") {
      const p = obj("repository");
      if (!["success", "failure", "error"].includes(String(value.state))) return;
      const parsed = githubWebhook.parseEvent("workflow_run", {
        repository: p,
        action: "completed",
        workflow_run: {
          id: value.id,
          name: value.context,
          html_url: p.html_url + "/commit/" + sha.parse(value.sha),
          head_branch: p.default_branch,
          head_sha: value.sha,
          conclusion: value.state === "success" ? "success" : "failure",
        },
      });
      if (parsed) parsed.details.ciSource = "status";
      // Actions also emits a commit status pointing back to each native job.
      const prefix = p.html_url + "/actions/runs/";
      if (
        parsed &&
        typeof value.target_url === "string" &&
        value.target_url.startsWith(prefix) &&
        /^\d+(?:\/jobs\/\d+)?(?:[?#].*)?$/.test(value.target_url.slice(prefix.length))
      ) {
        parsed.details.ciDetail = true;
        parsed.details.branch = undefined;
      }
      return parsed;
    }
  },
};
