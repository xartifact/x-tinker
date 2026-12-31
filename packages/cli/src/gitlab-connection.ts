import { execFile } from "node:child_process";
import { promisify } from "node:util";

type Receiver = {
  projectId: string;
  provider: string;
  origin: string;
  repositoryId: string;
  endpoint: string | null;
  verifiedAt?: string | null;
  secretAvailable?: boolean;
  secretChanged?: boolean;
};
type Read = (host: string, path: string) => Promise<unknown>;
const events = ["issues_events", "push_events", "tag_push_events", "merge_requests_events", "pipeline_events"] as const;

async function readGitLab(host: string, path: string) {
  // Use host-specific glab login only. Do not forward ambient tokens or server credentials.
  const env: NodeJS.ProcessEnv = { GLAB_PROMPT_DISABLED: "1" };
  for (const key of ["HOME", "PATH", "XDG_CONFIG_HOME", "GLAB_CONFIG_DIR", "XDG_RUNTIME_DIR",
    "DBUS_SESSION_BUS_ADDRESS", "HTTPS_PROXY", "NO_PROXY", "SSL_CERT_FILE", "SSL_CERT_DIR"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const { stdout } = await promisify(execFile)("glab", ["api", "--hostname", host, "--method", "GET", path],
    { env, timeout: 15000, maxBuffer: 4 * 1024 * 1024 });
  return JSON.parse(stdout);
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export async function checkGitLab(target: string, projectId?: string, receivers: Receiver[] = [], read: Read = readGitLab) {
  const [host, ...segments] = target.split("/");
  if (!/^[a-z0-9][a-z0-9.-]*(?::[0-9]{1,5})?$/i.test(host) || segments.length < 2 ||
      segments.some(part => !/^[a-z0-9_][a-z0-9._-]*$/i.test(part)) || target.endsWith(".git")) {
    throw new Error("Expected host/group[/subgroup]/project without credentials or .git.");
  }
  const slug = segments.join("/");
  let repo: unknown;
  try {
    repo = await read(host, "projects/" + encodeURIComponent(slug));
  } catch {
    throw new Error("Cannot read GitLab project. Check glab auth status --hostname " + host + " and project access.");
  }
  if (!record(repo) || typeof repo.id !== "number" || !Number.isSafeInteger(repo.id) || repo.id < 1 ||
      repo.path_with_namespace !== slug || repo.web_url !== "https://" + target) {
    throw new Error("GitLab project identity mismatch. Check the canonical HTTPS host and path.");
  }
  const repositoryId = String(repo.id);
  const bindings = receivers.filter(c => c.provider === "gitlab" && c.origin === "https://" + host &&
    c.projectId === projectId && c.repositoryId === repositoryId);
  const summary = { target, repositoryId, projectId, receiverCount: projectId ? bindings.length : undefined };
  const hooks = [];
  for (let page = 1; page <= 10; page++) {
    let rows: unknown;
    try {
      rows = await read(host, "projects/" + repositoryId + "/hooks?per_page=100&page=" + page);
    } catch {
      return { ...summary, hookAccess: "unavailable", hint: "Check project webhook read permission and connectivity." };
    }
    if (!Array.isArray(rows)) throw new Error("Unexpected GitLab hooks response.");
    for (const row of rows) {
      if (!record(row) || !Number.isSafeInteger(row.id) || typeof row.url !== "string" ||
          (row.project_id !== undefined && row.project_id !== repo.id)) throw new Error("Unexpected GitLab hook identity.");
      const matches = bindings.filter(c => c.endpoint && c.endpoint === row.url);
      hooks.push({
        id: row.id,
        missingEvents: events.filter(event => row[event] !== true),
        jobEvents: row.job_events === true,
        tlsVerification: row.enable_ssl_verification === true,
        endpointMatches: projectId ? matches.length > 0 : undefined,
        // Historical receipt, not proof of delivery from this particular hook.
        receiverVerifiedAt: projectId ? matches.map(c =>
          c.secretAvailable === true && c.secretChanged === false && c.verifiedAt &&
          Number.isFinite(Date.parse(c.verifiedAt)) ? new Date(c.verifiedAt).toISOString() : null) : undefined,
      });
    }
    if (rows.length < 100) return { ...summary, hookAccess: "readable", hooks };
  }
  throw new Error("Too many GitLab hooks to verify all pages.");
}
