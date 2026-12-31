import { bigserial, boolean, index, jsonb, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import type {
  CiFixPolicy,
  ErrorEvent,
  RepositoryEventDetails,
  RepositoryEventKind,
  RepositoryProvider,
  WorkItemSource,
  WorkItemStatus,
} from "@xartifact/x-tinker-shared";

export const events = pgTable("events", {
  id: uuid("id").primaryKey().defaultRandom(),
  projectId: text("project_id").notNull(),
  errorType: text("error_type").notNull(),
  message: text("message").notNull(),
  stackTrace: text("stack_trace").notNull(),
  sourceFile: text("source_file").notNull(),
  sourceLine: text("source_line").notNull(),
  environment: jsonb("environment").$type<Record<string, string> | null>().default(null),
  occurredAt: timestamp("occurred_at", { withTimezone: true }),
  rawEvent: jsonb("raw_event").$type<ErrorEvent>().notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const fixes = pgTable("fixes", {
  id: uuid("id").primaryKey().defaultRandom(),
  eventId: uuid("event_id").notNull().references(() => events.id),
  status: text("status", { enum: ["pending", "applied", "verified", "failed", "rejected"] }).notNull().default("pending"),
  diff: text("diff").notNull().default(""),
  files: text("files").array().notNull().default([]),
  summary: text("summary").notNull().default(""),
  verificationOutput: text("verification_output"),
  commitSha: text("commit_sha"),
  error: text("error"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

// Keep ordering metadata independent of payload retention, including close-before-open.
export const issueEventState = pgTable("issue_event_state", {
  key: text("issue_key").primaryKey(),
  reopenDigest: text("reopen_digest"),
  occurredAt: timestamp("occurred_at", { withTimezone: true }),
  closed: boolean("closed").notNull(),
  eventId: uuid("event_id").notNull(),
});

export const repositoryEvents = pgTable("repository_events", {
  id: uuid("id").primaryKey().defaultRandom(),
  connectionId: text("connection_id").notNull(),
  deliveryId: text("delivery_id").notNull(),
  provider: text("provider").$type<RepositoryProvider>().notNull(),
  projectId: text("project_id").notNull(),
  kind: text("kind").$type<RepositoryEventKind>().notNull(),
  needsAttention: boolean("needs_attention").notNull().default(false),
  details: jsonb("details").$type<RepositoryEventDetails>().notNull(),
  receivedAt: timestamp("received_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  uniqueIndex("repository_events_delivery").on(table.connectionId, table.deliveryId),
  index("repository_events_received").on(table.receivedAt),
]);

export const workItems = pgTable("work_items", {
  id: uuid("id").primaryKey().defaultRandom(),
  projectId: text("project_id").notNull(),
  source: text("source").$type<WorkItemSource>().notNull(),
  sourceEventId: uuid("source_event_id").references(() => events.id).unique(),
  idempotencyKey: text("idempotency_key").notNull(),
  status: text("status").$type<WorkItemStatus>().notNull(),
  title: text("title").notNull(),
  url: text("url").notNull(),
  /** The issue body a dispatched Issue run is started from. */
  body: text("body"),
  branch: text("branch"),
  commitSha: text("commit_sha"),
  remote: text("remote").notNull().default(""),
  policy: text("policy").$type<CiFixPolicy>().notNull(),
  repositoryId: text("repository_id"),
  workflowName: text("workflow_name"),
  ciAttempt: text("ci_attempt"),
  runId: text("run_id"),
  /** x-arbiter run id for the dispatched fix. Never the CI run id. */
  dispatchRunId: text("dispatch_run_id"),
  // Both executors use the original x-arbiter column for upgrade compatibility.
  ciPassedDuringDispatch: boolean("remote_ci_passed").notNull().default(false),
  remoteIssueFailureStatus: text("remote_issue_failure_status").$type<"received" | "rejected">(),
  dispatchAttemptId: text("dispatch_attempt_id"),
  connectRun: jsonb("connect_run").$type<{
    provider: string; connection: string; resource: string; attemptId: string;
    revision: number; approvalId: string; invocationId: string | null;
    origin: string; instance: string; namespaceId: string; remote: string; harness: string; sourceSha: string;
    revoked?: boolean;
    publication?: { branch: string; commitSha: string; stage: "push" | "draft" };
    phase: "pending" | "accepted" | "running" | "failed" | "succeeded";
  }>(),
  dispatchNodeId: text("dispatch_node_id"),
  dispatchNode: text("dispatch_node"),
  approvalRule:jsonb("approval_rule").$type<{authorId:string; label:string; workerId:string; agent:string}>(),
  dispatchPending: boolean("dispatch_pending").notNull().default(false),
  previousRuns: jsonb("previous_runs").$type<{ runId: string; error: string | null; finishedAt: string }[]>().notNull().default([]),
  xcartProductId: text("xcart_product_id"),
  // Retain the original column and its values across upgrades.
  decisionRevision: uuid("xcart_revision"),
  prUrl: text("pr_url"),
  resultSha: text("result_sha"),
  error: text("error"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  uniqueIndex("work_items_key").on(table.idempotencyKey),
  index("work_items_updated").on(table.updatedAt),
]);

// Keep only the work key after event retention, including dismissals that arrived first.
export const dismissedReviews = pgTable("dismissed_reviews", {
  key: text("review_key").primaryKey(),
});

export const repositoryWebhookReceipts = pgTable("repository_webhook_receipts", {
  binding: text("binding"),
  secretVersion: text("secret_version"),
  connectionId: text("connection_id").notNull(),
  repositoryId: text("repository_id").notNull(),
  eventName: text("event_name").notNull(),
  deliveryId: text("delivery_id").notNull(),
  verifiedAt: timestamp("verified_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [primaryKey({ columns: [table.connectionId, table.repositoryId] })]);

export const workHistory = pgTable("work_history", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  workItemId: uuid("work_item_id").notNull().references(() => workItems.id),
  occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull().defaultNow(),
  actor: text("actor").notNull(),
  action: text("action").notNull(),
  reason: text("reason").notNull(),
  changedFields: text("changed_fields").array(),
  beforeProjectId: text("before_project_id"),
  afterProjectId: text("after_project_id"),
  beforeStatus: text("before_status").$type<WorkItemStatus>(),
  afterStatus: text("after_status").$type<WorkItemStatus>().notNull(),
}, (table) => [index("work_history_item").on(table.workItemId, table.id)]);

export const removedDeliveries = pgTable("removed_deliveries", {
  connectionId: text("connection_id").notNull(),
  deliveryId: text("delivery_id").notNull(),
}, (table) => [primaryKey({ columns: [table.connectionId, table.deliveryId] })]);

export const workers = pgTable("workers",{
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  digest: text("digest").notNull().unique(),
  paired: boolean("paired").notNull().default(false),
  revoked: boolean("revoked").notNull().default(false),
  agents: text("agents").array().notNull().default([]),
  pauseReason: text("pause_reason"),
  policyKeys: text("policy_keys").array(),
  seen: timestamp("seen",{withTimezone:true}).notNull().defaultNow(),
});
export const workerRuns = pgTable("worker_runs",{
  id:text("id").primaryKey(),
  workerId:uuid("worker_id").notNull().references(()=>workers.id),
  itemId:uuid("item_id").notNull().references(()=>workItems.id,{onDelete:"cascade"}),
  agent:text("agent").notNull(),
  task:jsonb("task").notNull(),
  phase:text("phase").notNull().default("queued"),
  claimId: uuid("claim_id"),
  claimConfirmed: boolean("claim_confirmed").notNull().default(false),
  base:text("base"),
  resultSha: text("result_sha"),
  resultPrUrl: text("result_pr_url"),
  failureReason: text("failure_reason"),
  issueFailureStatus: text("issue_failure_status").$type<"received" | "rejected">(),
  cancel:boolean("cancel").notNull().default(false),
  created:timestamp("created",{withTimezone:true}).notNull().defaultNow(),
  updated:timestamp("updated",{withTimezone:true}).notNull().defaultNow(),
  log:jsonb("log").$type<string[]>().notNull().default([]),
});

export const repositorySyncs = pgTable("repository_syncs", {
  scope: text("scope").primaryKey(),
  since: timestamp("since", { withTimezone: true }),
  history: jsonb("history").$type<Array<{ at: string; mode: string; added: number; updated: number; skipped: number }>>().notNull(),
});
