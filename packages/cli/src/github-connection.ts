import { execFile } from "node:child_process";
import { promisify } from "node:util";

type Connection = {
  projectId: string;
  provider: string;
  origin?: string;
  repositoryId: string;
  connectionId: string;
  endpoint: string | null;
  lastDeliveryId?: string | null;
  lastEvent: string | null;
  verifiedAt?: string | null;
  secretAvailable?: boolean;
  secretChanged?: boolean;
};
type Project = { id: string; repo: { remote: string } };
type Hook = {
  id: number;
  active: boolean;
  updated_at: string;
  events: string[];
  config: { url: string; content_type?: string };
};
type Delivery = {
  id: number;
  guid: string;
  event: string;
  repository_id: number;
  status_code: number | null;
  delivered_at: string;
  redelivery?: boolean;
};
const required = ["issues", "push", "pull_request", "pull_request_review", "workflow_run"];

// This describes transport only. A 202 does not prove the work item changed.
function summarizeDeliveries(rows: Delivery[], repositoryId: number, hook: Hook) {
  const updated = Date.parse(hook.updated_at);
  if (!Number.isFinite(updated)) return null;
  return Object.fromEntries(required.map((event) => {
    const counts = {
      total: 0, accepted: 0, duplicate: 0, ignored: 0, noResponse: 0,
      failed: 0, other2xx: 0, redeliveries: 0,
    };
    for (const row of rows) {
      if (row.repository_id !== repositoryId || row.event !== event) continue;
      const delivered = Date.parse(row.delivered_at);
      if (!Number.isFinite(delivered) || delivered < updated) continue;
      counts.total++;
      if (row.redelivery === true) counts.redeliveries++;
      const code = row.status_code;
      if (!code) counts.noResponse++;
      else if (code === 202) counts.accepted++;
      else if (code === 200) counts.duplicate++;
      else if (code === 204) counts.ignored++;
      else if (code >= 200 && code < 300) counts.other2xx++;
      else counts.failed++;
    }
    return [event, counts] as const;
  }));
}

function latestDelivery(rows: Delivery[], repositoryId: number) {
  // The server acknowledges unsupported actions with 204 without recording a receipt.
  // A verified ping also returns 204, but does update the receipt.
  const relevant = rows.filter(
    (d) =>
      d.repository_id === repositoryId &&
      (d.event === "ping" || (required.includes(d.event) && d.status_code !== 204)),
  );
  if (relevant.some((d) => !Number.isFinite(Date.parse(d.delivered_at)))) return;
  return relevant.sort((a, b) => Date.parse(b.delivered_at) - Date.parse(a.delivered_at) || b.id - a.id)[0];
}

function receiptState(connection: Connection, hook: Hook, delivery?: Delivery) {
  if (!connection.lastDeliveryId) return "not_received";
  const updated = Date.parse(hook.updated_at);
  if (!delivery || !Number.isFinite(updated)) return "not_confirmed";
  if (Date.parse(delivery.delivered_at) < updated) return "before_update";
  if (!delivery.status_code || delivery.status_code < 200 || delivery.status_code >= 300)
    return "delivery_failed";
  if (delivery.guid !== connection.lastDeliveryId || delivery.event !== connection.lastEvent)
    return "not_confirmed";
  // Redeliveries reuse the GUID. A duplicate 200 does not refresh the receiver's stored receipt.
  const verified = Date.parse(connection.verifiedAt ?? "");
  if (!Number.isFinite(verified)) return "not_confirmed";
  return verified < updated ? "before_update" : "matched";
}

async function readGitHub<T>(path: string, paginate = false): Promise<T> {
  const env: NodeJS.ProcessEnv = {};
  for (const key of [
    "PATH",
    "HOME",
    "GH_CONFIG_DIR",
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "XDG_CONFIG_HOME",
    "HTTPS_PROXY",
    "NO_PROXY",
    "SSL_CERT_FILE",
  ]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  try {
    const { stdout } = await promisify(execFile)(
      "gh",
      [
        "api",
        "--hostname",
        "github.com",
        "--method",
        "GET",
        ...(paginate ? ["--paginate", "--slurp"] : []),
        path,
      ],
      { env: { ...env, GH_PROMPT_DISABLED: "1" }, timeout: 20000, maxBuffer: 4 * 1024 * 1024 },
    );
    const data = JSON.parse(stdout);
    return paginate ? data.flat() : data;
  } catch {
    // gh diagnostics can contain callback URLs. Never forward stderr or the response.
    throw new Error("GitHub read failed. Check gh login, repository and webhook read access.");
  }
}

export async function checkGitHub(
  slug: string,
  project: string | undefined,
  connections: Connection[],
  projects: Project[],
  read = readGitHub,
) {
  if (!/^[a-z0-9-]+\/[\w.-]+$/i.test(slug) || ["..", "."].includes(slug.split("/")[1]))
    throw new Error("Expected a GitHub owner/repository.");
  const root = "repos/" + slug;
  const repo = await read<{ id: number; full_name: string }>(root);
  if (!Number.isSafeInteger(repo.id) || repo.full_name.toLowerCase() !== slug.toLowerCase())
    throw new Error("GitHub repository identity mismatch.");
  const hooks = await read<Hook[]>(root + "/hooks?per_page=100", true);
  const candidates = connections.filter(
    (c) =>
      c.provider === "github" &&
      (!c.origin || c.origin === "https://github.com") &&
      c.repositoryId === String(repo.id) &&
      (!project || project === c.projectId),
  );
  // Older receivers lack instance identity or the delivery ID field. Matching
  // the callback URL is useful for diagnosis but cannot establish either one.
  const legacyBindings = candidates.flatMap((c) => {
    const missing = [];
    if (!c.origin) missing.push("origin");
    if (c.lastDeliveryId === undefined) missing.push("lastDeliveryId");
    if (!missing.length) return [];
    return [{
      projectId: c.projectId,
      connectionId: c.connectionId,
      endpointMatches: !!c.endpoint && hooks.some((h) => h.config.url === c.endpoint),
      missing,
    }];
  });
  const bindings = candidates.filter((c) => c.origin === "https://github.com" && c.lastDeliveryId !== undefined);
  const checks = [];
  for (const hook of hooks) {
    const missingEvents = required.filter((e) => !hook.events.includes("*") && !hook.events.includes(e));
    const matching = bindings.filter((c) => c.endpoint && c.endpoint === hook.config.url);
    const endpointMatches = candidates.some((c) => c.endpoint && c.endpoint === hook.config.url);
    let deliveries: Delivery[] | undefined;
    if (endpointMatches) {
      try {
        deliveries = await read<Delivery[]>(root + "/hooks/" + hook.id + "/deliveries?per_page=100");
      } catch (error) {
        // Keep the existing hard failure when verifying a receipt. Optional
        // diagnostics for older or empty receivers may lack delivery access.
        if (matching.some((c) => c.lastDeliveryId)) throw error;
      }
    }
    const deliverySummary = deliveries ? summarizeDeliveries(deliveries, repo.id, hook) : null;
    const latest = latestDelivery(deliveries ?? [], repo.id);
    const receivers = matching.map((c) => {
      const remote = projects.find((p) => p.id === c.projectId)?.repo.remote;
      const path = remote?.match(
        /^(?:https?:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([\w.-]+\/[\w.-]+)\/?$/,
      )?.[1];
      const remoteMatches = path?.replace(/\.git$/i, "") === repo.full_name;
      return {
        projectId: c.projectId,
        connectionId: c.connectionId,
        remoteMatches,
        secretAvailable: c.secretAvailable ?? null,
        secretChanged: c.secretChanged ?? null,
        receipt: receiptState(c, hook, latest),
      };
    });
    const json = hook.config.content_type === "json";
    const verified =
      hook.active &&
      json &&
      !missingEvents.length &&
      receivers.some((r) => r.secretAvailable !== false && !r.secretChanged && r.remoteMatches && r.receipt === "matched");
    checks.push({ hookId: hook.id, active: hook.active, json, missingEvents, deliverySummary, receivers, verified });
  }
  return {
    repositoryId: String(repo.id),
    projectId: project,
    bindings: bindings.length,
    legacyBindings,
    publicEndpoints: bindings.filter((c) => c.endpoint).length,
    hooks: checks,
    verified: checks.some((c) => c.verified),
  };
}
