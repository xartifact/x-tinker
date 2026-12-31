import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { TRPCError } from "@trpc/server";
import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import {
  getDb,
  issueEventState,
  removedDeliveries,
  repositoryEvents,
  repositorySyncs,
  workItems,
} from "@xartifact/x-tinker-db";
import {
  issueWorkItemKey,
  loadConfig,
  withConfigSnapshot,
  type AppConfig,
  type RepositoryEventDetails,
} from "@xartifact/x-tinker-shared";
import { syncAccess, syncOptions } from "../credentials/index.js";
import {
  remoteIdentity,
  itemRepository,
  scopedRepositoryId,
} from "./repository-scope.js";
import { projectIssue } from "./issue-state.js";
import { retireReviews, reviewState } from "./review-state.js";
import { verifiedRepositoryIds, type EventTransaction } from "./store.js";

const root = () => process.env.CONFIG_ROOT ?? process.cwd();
export const syncTarget = z.object({
  projectId: z.string().min(1),
  namespaceId: z.string().min(1),
});
export const syncInput = syncTarget.extend({
  id: z.string().uuid(),
  revision: z.number().int().nonnegative(),
  binding: z.string().regex(/^[a-f0-9]{64}$/),
  mode: z.enum(["incremental", "history", "issue", "change_request"]),
  number: z.number().int().positive().safe().optional(),
  windowMinutes: z.number().int().min(1).max(10080).optional(),
  from: z.string().datetime().optional(),
  to: z.string().datetime().optional(),
});
type Input = z.infer<typeof syncInput>;
type Access = Awaited<ReturnType<typeof syncAccess>>;
type Snapshot = {
  kind: "issue" | "change_request";
  details: RepositoryEventDetails;
};
const active = new Set<string>();
function project(config: AppConfig, input: z.infer<typeof syncTarget>) {
  const row = config.projects.find(
    (p) =>
      p.id === input.projectId &&
      (p.namespaceId ?? "default") === input.namespaceId,
  );
  if (!row) throw new TRPCError({ code: "NOT_FOUND" });
  return row;
}
// A project-wide cursor could skip private records when account visibility changes.
// Older cursors lack grant provenance. Leave them unused and replay the initial window.
function scope(
  input: z.infer<typeof syncTarget>,
  remote: string,
  grant: Pick<Input, "id" | "revision">,
  identity: Pick<Access, "accountId" | "repositoryId">,
) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        input.namespaceId,
        input.projectId,
        remote,
        identity.repositoryId,
        grant.id,
        grant.revision,
        identity.accountId,
      ]),
    )
    .digest("hex");
}
async function previous(key: string) {
  return (
    await getDb()
      .select()
      .from(repositorySyncs)
      .where(eq(repositorySyncs.scope, key))
  )[0];
}
export async function syncInfo(input: z.infer<typeof syncTarget>) {
  const p = project(await loadConfig(root()), input);
  const options = await syncOptions(p.id);
  if (new Set(options.map((option) => option.repositoryId)).size > 1)
    throw new TRPCError({ code: "CONFLICT" });
  const grants = options.map(({ accountId, ...grant }) => ({
    ...grant,
    binding: scope(input, p.repo.remote, grant, {
      accountId,
      repositoryId: grant.repositoryId,
    }),
  }));
  const progress = grants.length
    ? await getDb()
        .select()
        .from(repositorySyncs)
        .where(
          inArray(
            repositorySyncs.scope,
            grants.map((g) => g.binding),
          ),
        )
    : [];
  const byGrant = new Map(progress.map((row) => [row.scope, row]));
  return {
    publicIssue: grants.length ? undefined : await publicTarget(getDb(), p),
    options: grants.map((grant) => {
      const prior = byGrant.get(grant.binding);
      return {
        ...grant,
        history: prior?.history ?? [],
        since: prior?.since?.toISOString(),
      };
    }),
  };
}

const id = z.number().int().positive().safe();
const object = z.object({
  id,
  number: id.optional(),
  iid: id.optional(),
  title: z.string().min(1).max(4096),
  state: z.enum(["opened", "open", "closed", "merged", "locked"]),
  updated_at: z.string().datetime({ offset: true }),
  body: z.string().max(65536).nullish(),
  description: z.string().max(65536).nullish(),
  html_url: z.string().optional(),
  web_url: z.string().optional(),
  merged: z.boolean().nullish(),
  merged_at: z.string().nullish(),
  pull_request: z
    .object({ merged_at: z.string().nullish(), merged: z.boolean().optional() })
    .nullish(),
});
function unavailable(): never {
  throw new TRPCError({ code: "BAD_GATEWAY", message: "sync_unavailable" });
}
async function readForge(
  a: Access | PublicTarget,
  input: Pick<Input, "mode" | "number" | "from" | "to">,
  since: Date | null,
  until?: Date,
) {
  const lab = a.provider === "gitlab",
    tea = a.provider === "gitea";
  const origin = "https://" + a.host;
  const base =
    a.host === "github.com"
      ? "https://api.github.com"
      : origin + (lab ? "/api/v4" : tea ? "/api/v1" : "/api/v3");
  const repo = lab ? "/projects/" + a.repositoryId : "/repos/" + a.path;
  const headers: Record<string, string> = !("token" in a)
    ? { "User-Agent": "x-tinker" }
    : lab
      ? { "PRIVATE-TOKEN": a.token }
      : { Authorization: (tea ? "token " : "Bearer ") + a.token };
  const signal = AbortSignal.timeout(20000);
  async function get(path: string) {
    const res = await fetch(base + path, {
      headers,
      redirect: "error",
      signal,
    });
    if (res.status === 429)
      throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: "sync_limit" });
    if (!res.ok || Number(res.headers.get("content-length")) > 8388608)
      unavailable();
    // Bound decompressed and chunked responses as well as declared sizes.
    if (!res.body) unavailable();
    const stream = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (true) {
      const chunk = await stream.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > 8388608) {
        await stream.cancel();
        unavailable();
      }
      chunks.push(chunk.value);
    }
    return {
      data: JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown,
      next:
        res.headers.has("x-next-page") || res.headers.has("link")
          ? !!res.headers.get("x-next-page") ||
            /rel="?next"?/i.test(res.headers.get("link") ?? "")
          : undefined,
    };
  }
  if (
    "token" in a &&
    z.object({ id }).parse((await get("/user")).data).id !== a.accountId
  )
    unavailable();
  const info = z
    .object({
      id,
      private: z.boolean().optional(),
      full_name: z.string().optional(),
      path_with_namespace: z.string().optional(),
      default_branch: z.string().nullish(),
    })
    .parse((await get(repo)).data);
  const path = lab ? info.path_with_namespace : info.full_name;
  if (
    (!("token" in a) && info.private !== false) ||
    String(info.id) !== a.repositoryId ||
    !path ||
    path.toLowerCase() !== a.path.toLowerCase()
  )
    unavailable();
  const snapshots: Snapshot[] = [];
  const single = input.mode === "issue" || input.mode === "change_request";
  const min =
    input.mode === "history"
      ? Date.parse(input.from!)
      : (since?.getTime() ?? 0);
  const max =
    input.mode === "history"
      ? Date.parse(input.to!)
      : (until?.getTime() ?? Infinity);
  for (const kind of ["issue", "change_request"] as const) {
    if (single && input.mode !== kind) continue;
    // GitHub and Gitea include pull requests in their issue listing.
    if (!single && !lab && kind === "change_request") continue;
    const endpoint =
      repo +
      (kind === "issue" ? "/issues" : lab ? "/merge_requests" : "/pulls");
    for (let page = 1; ; page++) {
      if (page > 20)
        throw new TRPCError({
          code: "PAYLOAD_TOO_LARGE",
          message: "sync_range",
        });
      const query = new URLSearchParams({
        state: "all",
        page: String(page),
        [tea ? "limit" : "per_page"]: "50",
      });
      if (min)
        query.set(
          lab ? "updated_after" : "since",
          new Date(min - 1000).toISOString(),
        );
      if (lab) query.set("scope", "all");
      if ((lab || tea) && Number.isFinite(max))
        query.set(
          lab ? "updated_before" : "before",
          new Date(max + 1000).toISOString(),
        );
      if (!lab && !tea) {
        query.set("sort", "updated");
        query.set("direction", "asc");
      }
      const { data, next } = await get(
        endpoint + (single ? "/" + input.number : "?" + query),
      );
      const rows = single ? [data] : z.array(z.unknown()).max(100).parse(data);
      let past = false;
      for (const raw of rows) {
        const r = object.parse(raw);
        const time = Date.parse(r.updated_at);
        if (!single && time > max) {
          past = true;
          continue;
        }
        if (time < min && !single) continue;
        if (r.state === "locked") unavailable();
        const pr = kind === "change_request" || (!lab && !!r.pull_request);
        const number = lab ? r.iid : r.number;
        if (
          !number ||
          (single && (number !== input.number || (pr && kind === "issue")))
        )
          unavailable();
        const url = lab ? r.web_url : r.html_url;
        const segment = lab
          ? pr
            ? "-/merge_requests"
            : "-/issues"
          : pr
            ? tea
              ? "pulls"
              : "pull"
            : "issues";
        if (url !== origin + "/" + path + "/" + segment + "/" + number)
          unavailable();
        const merged =
          pr &&
          (r.merged ||
            r.merged_at ||
            r.state === "merged" ||
            r.pull_request?.merged_at ||
            r.pull_request?.merged);
        snapshots.push({
          kind: pr ? "change_request" : "issue",
          details: {
            manualSync: true,
            repositoryId: a.repositoryId,
            repositoryName: path,
            nativeId: String(r.id),
            number,
            title: r.title,
            url,
            occurredAt: new Date(time).toISOString(),
            defaultBranch: info.default_branch ?? undefined,
            body: pr
              ? undefined
              : ((lab ? r.description : r.body) ?? undefined),
            action: merged
              ? "merged"
              : r.state === "closed"
                ? "closed"
                : "opened",
          },
        });
      }
      if (
        single ||
        (!lab && !tea && past) ||
        next === false ||
        (next === undefined && rows.length < 50)
      )
        break;
    }
  }
  return snapshots;
}

async function save(
  tx: EventTransaction,
  snapshot: Snapshot,
  a: Pick<Access, "provider" | "host" | "repositoryId">,
  projectId: string,
  remote: string,
  started: Date,
) {
  const { kind, details: d } = snapshot;
  const repositoryId = scopedRepositoryId(
    a.provider,
    "https://" + a.host,
    a.repositoryId,
  );
  const time = Date.parse(d.occurredAt!);
  const previousRows = await tx
    .select({
      details: repositoryEvents.details,
      received: repositoryEvents.receivedAt,
    })
    .from(repositoryEvents)
    .where(
      and(
        eq(repositoryEvents.projectId, projectId),
        eq(repositoryEvents.provider, a.provider),
        eq(repositoryEvents.kind, kind),
        sql`${repositoryEvents.details}->>'repositoryId' = ${a.repositoryId}`,
        sql`${repositoryEvents.details}->>'number' = ${String(d.number)}`,
        sql`${repositoryEvents.details}->>'url' = ${d.url}`,
        sql`${repositoryEvents.details}->>'action' not in ('changes_requested','review_edited','review_dismissed')`,
      ),
    );
  let prior: RepositoryEventDetails | undefined;
  for (const row of previousRows) {
    const stamp = Date.parse(row.details.occurredAt ?? "");
    if (
      row.details.action === "merged" ||
      stamp >= time ||
      (!Number.isFinite(stamp) && row.received >= started)
    )
      return "skipped";
    if (
      !prior ||
      stamp > Date.parse(prior.occurredAt ?? "") ||
      !prior.occurredAt
    )
      prior = row.details;
  }
  if (kind === "issue") {
    const key = issueWorkItemKey(repositoryId, d.number!);
    const [work] = await tx
      .select({ project: workItems.projectId })
      .from(workItems)
      .where(eq(workItems.idempotencyKey, key));
    if (work && work.project !== projectId) return "skipped";
    const [state] = await tx
      .select()
      .from(issueEventState)
      .where(eq(issueEventState.key, key));
    if (state?.occurredAt && state.occurredAt.getTime() >= time)
      return "skipped";
    if (d.action === "opened") {
      if (state?.closed || (!state && prior?.action === "closed"))
        d.action = "reopened";
      else if (work) d.action = "edited";
    }
  } else if (d.action === "opened") {
    const [closed] = await tx
      .select({ id: workItems.id })
      .from(workItems)
      .where(
        and(
          eq(workItems.projectId, projectId),
          itemRepository(repositoryId),
          eq(workItems.prUrl, d.url),
          eq(workItems.status, "pr_closed"),
        ),
      );
    if (closed || prior?.action === "closed") d.action = "reopened";
  }
  const connectionId = "manual:" + projectId;
  const deliveryId = createHash("sha256")
    .update(JSON.stringify([repositoryId, kind, d.number, d.occurredAt]))
    .digest("hex");
  if (
    (
      await tx
        .select()
        .from(removedDeliveries)
        .where(
          and(
            eq(removedDeliveries.connectionId, connectionId),
            eq(removedDeliveries.deliveryId, deliveryId),
          ),
        )
    ).length
  )
    return "skipped";
  const [event] = await tx
    .insert(repositoryEvents)
    .values({
      ...snapshot,
      provider: a.provider,
      projectId,
      connectionId,
      deliveryId,
    })
    .onConflictDoNothing()
    .returning({ id: repositoryEvents.id });
  if (!event) return "skipped";
  if (kind === "issue") {
    await projectIssue(tx, event.id, d.occurredAt, {
      ...d,
      projectId,
      remote,
      number: d.number!,
      repositoryId,
      auto: null,
    });
  } else if (["closed", "merged", "reopened"].includes(d.action)) {
    const status = await reviewState(
      tx,
      projectId,
      a.provider,
      d.url,
      repositoryId,
    );
    if (status !== "pr_open")
      await retireReviews(tx, projectId, d.url, repositoryId);
    await tx
      .update(workItems)
      .set({ status, updatedAt: new Date() })
      .where(
        and(
          eq(workItems.projectId, projectId),
          itemRepository(repositoryId),
          eq(workItems.prUrl, d.url),
          inArray(workItems.status, ["pr_open", "pr_closed"]),
        ),
      );
  }
  return prior ? "updated" : "added";
}

export async function sync(input: Input) {
  if (
    (input.windowMinutes !== undefined && input.mode !== "incremental") ||
    (input.mode === "history" &&
      (!input.from ||
        !input.to ||
        Date.parse(input.from) > Date.parse(input.to))) ||
    ((input.mode === "issue" || input.mode === "change_request") &&
      !input.number)
  )
    throw new TRPCError({ code: "BAD_REQUEST" });
  const p = project(await loadConfig(root()), input);
  if (active.has(p.id)) throw new TRPCError({ code: "CONFLICT" });
  active.add(p.id);
  try {
    const a = await syncAccess(input);
    const key = scope(input, p.repo.remote, input, a);
    if (input.binding !== key) throw new TRPCError({ code: "CONFLICT" });
    const last = await previous(key);
    const started = new Date();
    const incremental = input.mode === "incremental";
    const since = incremental
      ? (last?.since ?? new Date(started.getTime() - 30 * 86400000))
      : null;
    // Take a contiguous slice from the server cursor. A client cannot skip ahead.
    const end =
      since && input.windowMinutes
        ? new Date(
            Math.min(
              started.getTime(),
              since.getTime() + input.windowMinutes * 60000,
            ),
          )
        : started;
    const partial = end < started;
    const rows = await readForge(
      a,
      input,
      since,
      partial ? end : undefined,
    ).catch((error) => {
      if (error instanceof TRPCError) throw error;
      return unavailable();
    });
    if (!isDeepStrictEqual(a, await syncAccess(input)))
      throw new TRPCError({ code: "CONFLICT" });
    return await withConfigSnapshot(root(), async (config) => {
      if (!isDeepStrictEqual(project(config, input).repo, p.repo))
        throw new TRPCError({ code: "CONFLICT" });
      return getDb().transaction(async (tx) => {
        const result = {
          at: started.toISOString(),
          partial,
          through: incremental ? end.toISOString() : undefined,
          mode: input.mode,
          added: 0,
          updated: 0,
          skipped: 0,
        };
        for (const row of rows)
          result[await save(tx, row, a, p.id, p.repo.remote, started)]++;
        const values = {
          scope: key,
          since: incremental ? end : (last?.since ?? null),
          history: [result, ...(last?.history ?? [])].slice(0, 10),
        };
        await tx
          .insert(repositorySyncs)
          .values(values)
          .onConflictDoUpdate({ target: repositorySyncs.scope, set: values });
        return result;
      });
    });
  } finally {
    active.delete(p.id);
  }
}

const publicBinding = z.object({
  provider: z.literal("github"),
  host: z.literal("github.com"),
  path: z.string(),
  repositoryId: z.string(),
});
type PublicTarget = z.infer<typeof publicBinding>;
export const publicInput = syncTarget
  .extend({ binding: publicBinding, number: id })
  .strict();

async function publicTarget(
  db: Pick<EventTransaction, "select">,
  p: ReturnType<typeof project>,
): Promise<PublicTarget | undefined> {
  const remote = p.repo.remote;
  const identity = remoteIdentity(remote);
  if (
    p.repo.selectedRepository ||
    !identity ||
    !/^github\.com\/[a-z0-9-]+\/[a-z0-9_.-]+$/i.test(identity)
  )
    return;
  const path = identity.slice(11);
  if (path.split("/").some((x) => x === "." || x === "..")) return;
  const ids = await verifiedRepositoryIds(db, p.id, remote);
  const [repositoryId] = ids;
  if (ids.size !== 1 || !repositoryId || !/^\d+$/.test(repositoryId)) return;
  return { provider: "github", host: "github.com", path, repositoryId };
}

export async function syncPublicIssue(input: z.infer<typeof publicInput>) {
  const p = project(await loadConfig(root()), input);
  const binding = await publicTarget(getDb(), p);
  if (
    !binding ||
    !isDeepStrictEqual(binding, input.binding) ||
    active.has(p.id)
  )
    throw new TRPCError({ code: "CONFLICT" });
  active.add(p.id);
  try {
    const started = new Date();
    const [row] = await readForge(
      binding,
      { mode: "issue", number: input.number },
      null,
    ).catch((error) => {
      if (error instanceof TRPCError) throw error;
      return unavailable();
    });
    if (!row || row.kind !== "issue") unavailable();
    return await withConfigSnapshot(root(), (config) =>
      getDb().transaction(async (tx) => {
        const current = project(config, input);
        if (
          current.repo.remote !== p.repo.remote ||
          !isDeepStrictEqual(binding, await publicTarget(tx, current))
        )
          throw new TRPCError({ code: "CONFLICT" });
        const key = issueWorkItemKey(binding.repositoryId, input.number);
        if (
          (
            await tx
              .select({ id: workItems.id })
              .from(workItems)
              .where(eq(workItems.idempotencyKey, key))
          ).length
        )
          return "skipped" as const;
        return save(tx, row, binding, p.id, p.repo.remote, started);
      }),
    );
  } finally {
    active.delete(p.id);
  }
}
