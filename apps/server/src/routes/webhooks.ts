import { reviewState, retireReviews, recordReview, recoverReviews } from "../repository-events/review-state.js";
import { itemRepository, scopedRepositoryId } from "../repository-events/repository-scope.js";
import { ciFeedback } from "../repository-events/ci-feedback.js";
import { workItems } from "@xartifact/x-tinker-db";
import { and, eq, inArray, sql } from "drizzle-orm";
import { remoteIdentity } from "../dispatch/worker.js";
import { z } from "zod";
import { gitlabWebhook, giteaWebhook } from "../repository-events/forges.js";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { ZodError } from "zod";
import type { WebhookConnection } from "../repository-events/connections.js";
import { githubWebhook } from "../repository-events/github.js";
import { receiptBinding, recordRepositoryEvent, recordVerifiedWebhook } from "../repository-events/store.js";
import { dispatchProject, loadConfig } from "@xartifact/x-tinker-shared";
import { projectIssue } from "../repository-events/issue-state.js";
import { applyCiOutcome } from "../work-items/store.js";
import { dispatchBlocker, scheduleDispatch } from "../dispatch/index.js";

const githubLabel = z.object({ name: z.string().min(1) });
const githubLabelRemoval = z.object({
  label: githubLabel,
  issue: z.object({ labels: z.array(githubLabel) }),
});

const maxPayloadBytes = 2 * 1024 * 1024;
const adapters = { github: githubWebhook, gitlab: gitlabWebhook, gitea: giteaWebhook };

export function createWebhookRouter(connections: ReadonlyMap<string, WebhookConnection>) {
  const router = new Hono();

  router.post(
    "/:connectionId",
    bodyLimit({ maxSize: maxPayloadBytes, onError: (c) => c.json({ error: "Payload too large" }, 413) }),
    async (c) => {
      const connection = connections.get(c.req.param("connectionId"));
      if (!connection) return c.json({ error: "Unknown webhook connection" }, 404);

      const adapter = adapters[connection.provider];
      const headers = c.req.raw.headers;
      const body = new Uint8Array(await c.req.arrayBuffer());
      const secret = await connection.readSecret().catch(() => null);
      if (!secret) return c.json({ error: "Webhook secret unavailable" }, 503);
      if (!adapter.verifySignature(headers, body, secret.value)) {
        return c.json({ error: "Invalid webhook signature" }, 401);
      }

      const delivery = adapter.readDelivery(headers);
      if (!delivery) {
        return c.json({ error: "Missing or invalid webhook delivery headers" }, 400);
      }

      const contentType = c.req.header("Content-Type")?.split(";")[0]?.trim().toLowerCase();
      if (contentType !== "application/json") return c.json({ error: "Expected application/json" }, 415);

      let event;
      let payload: unknown;
      let pingRepositoryId: string | undefined;
      try {
        payload = JSON.parse(new TextDecoder().decode(body));
        if (delivery.eventName === "ping") pingRepositoryId = adapter.readPingRepositoryId(payload);
        else event = adapter.parseEvent(delivery.eventName, payload);
      } catch (error) {
        if (error instanceof SyntaxError || error instanceof ZodError) {
          return c.json({ error: "Invalid webhook payload" }, 400);
        }
        throw error;
      }

      if (!event && !pingRepositoryId) return c.body(null, 204);
      const id = pingRepositoryId ?? event!.details.repositoryId;
      const projectId = connection.projectsByRepository.get(id);
      if (!projectId) return c.json({ error: "Repository is not bound to this connection" }, 403);
      const env = process.env;
      const project = dispatchProject(await loadConfig(env.CONFIG_ROOT ?? process.cwd()), projectId);
      const selected = project?.repo.selectedRepository;
      if (selected && (selected.provider !== connection.provider || selected.repositoryId !== id))
        return c.json({ error: "Webhook repository does not match selected repository" }, 403);
      const remote = project?.repo.remote;
      const host = new URL(connection.origin).host;
      const name =
        event?.details.repositoryName ??
        z.object({ repository: z.object({ full_name: z.string() }) }).safeParse(payload).data?.repository
          .full_name;
      if (remote && (!name || remoteIdentity(remote) !== host + "/" + name))
        return c.json({ error: "Webhook repository does not match project remote" }, 403);
      const binding = receiptBinding(connection.provider, connection.origin, projectId, remote);
      if (!event) {
        await recordVerifiedWebhook({
          binding,
          secretVersion: secret.version,
          connectionId: connection.id,
          repositoryId: id,
          deliveryId: delivery.deliveryId,
          eventName: "ping",
        });
        return c.body(null, 204);
      }
      const url = new URL(event.details.url);
      if (url.protocol !== "https:" || url.origin !== connection.origin || url.username || url.password) {
        return c.json({ error: "Webhook object URL does not match the configured instance" }, 400);
      }

      const { inserted, dispatchId } = await recordRepositoryEvent(
        {
          ...event,
          connectionId: connection.id,
          provider: connection.provider,
          deliveryId: delivery.deliveryId,
          projectId,
        },
        delivery.eventName,
        async (tx, eventId) => {
          const repositoryId = scopedRepositoryId(connection.provider, connection.origin, event.details.repositoryId);
          if (event.kind === "issue" && event.details.number !== undefined) {
            const rule = project?.issueRule;
            const trusted = z
              .object({
                sender: z.object({ id: z.number().int().positive().safe() }),
                issue: z.object({
                  user: z.object({ id: z.number().int().positive().safe() }),
                  labels: z.array(z.object({ name: z.string() })),
                }),
              })
              .safeParse(payload);
            const removal = connection.provider === "github" && event.details.action === "unlabeled"
              ? githubLabelRemoval.safeParse(payload).data
              : undefined;
            const auto =
              !!rule &&
              connection.provider === "github" &&
              event.details.action === "opened" &&
              project?.executionMode === "worker" &&
              !!project.worker &&
              remoteIdentity(project.repo.remote) === url.host + "/" + event.details.repositoryName &&
              trusted.success &&
              String(trusted.data.sender.id) === rule.authorId &&
              String(trusted.data.issue.user.id) === rule.authorId &&
              trusted.data.issue.labels.some((l) => l.name === rule.label);
            return (
              (await projectIssue(tx, eventId, event.details.occurredAt, {
                labelRemoval: removal && {
                  removed: removal.label.name,
                  remaining: removal.issue.labels.map((label) => label.name),
                },
                auto:
                  auto && project?.worker && rule
                    ? { ...rule, workerId: project.worker.id, agent: project.worker.agent }
                    : null,
                projectId,
                repositoryId,
                number: event.details.number,
                action: event.details.action,
                title: event.details.title,
                url: event.details.url,
                body: event.details.body,
                defaultBranch: event.details.defaultBranch,
                remote: project?.repo.remote ?? "",
              })) ?? null
            );
          }
          if (event.kind === "change_request") {
            const d = event.details;
            if (delivery.eventName === "pull_request_review" &&
                (d.action === "review_dismissed" || d.action === "review_edited")) {
              await retireReviews(tx, projectId, d.url, repositoryId, { nativeId: d.nativeId });
              return null;
            }
            if (
              d.action === "changes_requested" &&
              d.branch &&
              d.commitSha &&
              project?.executionMode === "worker"
            ) {
              const parents = await tx
                .select()
                .from(workItems)
                .where(
                  and(
                    eq(workItems.projectId, projectId),
                    itemRepository(repositoryId),
                    eq(workItems.prUrl, d.url),
                    eq(workItems.status, "pr_open"),
                  ),
                );
              if (
                parents.some(
                  (parent) => d.branch === "x-tinker/fix/" + parent.id && parent.resultSha?.toLowerCase() === d.commitSha,
                ) &&
                remoteIdentity(project.repo.remote) === url.host + "/" + d.repositoryName
              ) {
                await recordReview(tx, projectId, repositoryId, project.repo.remote, d);
              }
              return null;
            }
            if (!["closed", "merged", "reopened"].includes(d.action)) return null;
            const status = await reviewState(tx, projectId, connection.provider, d.url, repositoryId);
            if (status !== "pr_open") await retireReviews(tx, projectId, d.url, repositoryId);
            const changed = await tx
              .update(workItems)
              .set({ status, updatedAt: new Date() })
              .where(
                and(
                  eq(workItems.projectId, projectId),
                  itemRepository(repositoryId),
                  eq(workItems.prUrl, event.details.url),
                  inArray(workItems.status, ["pr_open", "pr_closed"]),
                ),
              )
              .returning({ id: workItems.id, sha: workItems.resultSha });
            const repo = url.host + "/" + d.repositoryName;
            if (
              connection.provider === "github" && d.action === "reopened" && status === "pr_open" &&
              project?.executionMode === "worker" && d.branch && d.commitSha &&
              remoteIdentity(project.repo.remote) === repo &&
              changed.some((row) => d.branch === "x-tinker/fix/" + row.id && row.sha?.toLowerCase() === d.commitSha)
            ) {
              await recoverReviews(tx, projectId, project.repo.remote, repo, d.url, d.branch, d.commitSha, repositoryId);
            }
          }
          if (event.kind === "ci_run" && event.details.commitSha && event.details.conclusion) {
            if (event.details.ciDetail || event.details.tag) return null;
            const repo = url.host + "/" + event.details.repositoryName;
            const branch = event.details.ciSource === "status" ? undefined : event.details.branch;
            const { errorFor, stale, priorFailure } = await ciFeedback(
              tx,
              projectId,
              repo,
              event.details.commitSha,
              connection.provider,
              repositoryId,
              event.details,
              eventId,
            );
            if (stale) return null;
            const candidates = await tx.select({
              id: workItems.id, branch: workItems.branch, key: workItems.idempotencyKey, run: workItems.dispatchRunId,
            }).from(workItems).where(and(
              eq(workItems.projectId, projectId),
              itemRepository(repositoryId),
              sql`lower(${workItems.resultSha}) = ${event.details.commitSha}`,
              sql`starts_with(${workItems.prUrl}, ${"https://" + repo + "/"})`,
              inArray(workItems.status, ["pr_open", "pr_closed"]),
            ));
            let linked = false;
            for (const item of candidates) {
              const target = item.run
                ? item.key.startsWith("review:") ? item.branch : "x-tinker/fix/" + item.id
                : undefined;
              if (branch && target && branch !== target) continue;
              await tx.update(workItems).set({
                error: errorFor(target ?? branch), updatedAt: new Date(),
              }).where(eq(workItems.id, item.id));
              linked = true;
            }
            if (linked || branch?.startsWith("x-tinker/fix/")) return null;
            const outcome = await applyCiOutcome(tx, {
              projectId,
              repositoryId,
              ciSource: event.details.ciSource,
              priorFailure,
              attempt: event.details.attempt,
              occurredAt: event.details.occurredAt,
              workflowName: event.details.title,
              workflowId: event.details.workflowId,
              runId: event.details.nativeId,
              conclusion: event.details.conclusion,
              needsAttention: event.needsAttention,
              title: event.details.title,
              url: event.details.url,
              branch: event.details.branch,
              commitSha: event.details.commitSha,
              remote: project?.repo.remote ?? "",
              policy: project?.ciFix ?? "off",
              dispatchBlocker: dispatchBlocker(project, env),
            });
            return outcome.dispatchId;
          }
          return null;
        },
        binding,
        secret.version,
      );
      // Never contact the node until the event and work item have committed.
      if (dispatchId) scheduleDispatch(dispatchId);
      return c.json({ status: inserted ? "accepted" : "duplicate" }, inserted ? 202 : 200);
    },
  );

  router.all("/:connectionId", (c) => c.json({ error: "Use POST to deliver a webhook" }, 405));
  return router;
}
