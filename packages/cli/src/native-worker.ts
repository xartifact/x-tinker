import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  lstat,
  mkdtemp,
  mkdir,
  readdir,
  readFile,
  writeFile,
  rename,
  realpath,
  rm,
  stat,
  statfs,
} from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { pathToFileURL } from "node:url";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

export const adapters = {
  codex: [
    "exec",
    "--ignore-user-config",
    "--skip-git-repo-check",
    "--ephemeral",
    "--sandbox",
    "workspace-write",
    "-",
  ],
  pi: ["--print", "--no-session"],
  omp: ["--print", "--no-session"],
  grok: ["--single", "--allow", "Edit", "--allow", "Write"],
};
type Agent = keyof typeof adapters;
type Job = {
  id: string;
  itemId: string;
  projectId: string;
  agent: Agent;
  branch: string;
  remote: string;
  prompt: string;
  verify: string | null;
  commitSha: string | null;
  issue: string | null;
  rule?: { authorId: string; label: string } | null;
  issueDigest?: string;
  provider?: Policy["provider"];
  repositoryId?: string;
  reviewUrl?: string | null;
  review?: { id: string; bodyDigest: string };
};
type Phase = "preparing" | "editing" | "verifying" | "publishing" | "waiting";
type Report = (message: Record<string, unknown>) => Promise<{
  cancel?: boolean;
  resume?: boolean;
  job?: Job;
  consumed?: boolean;
  settled?: boolean;
  commitSha?: string;
  prUrl?: string;
}>;
interface Policy {
  remote: string;
  verify: string;
  agents: Agent[];
  publish?: boolean;
  confirmPublish?: boolean;
  provider?: "github" | "gitlab" | "gitea";
  credential?: string;
  gitUser?: string;
  cacheFrom?: string;
  submodules?: Record<string, string>;
  lfs?: boolean;
}
const submodulePath = /^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/;
const policyFields = new Set<keyof Policy>([
  "remote", "verify", "agents", "publish", "confirmPublish", "provider",
  "credential", "gitUser", "cacheFrom", "submodules", "lfs",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

async function readPolicies(dir: string) {
  const policies = await load<unknown>(join(dir, "projects.json")).catch(() => {
    throw Error("Cannot read projects.json or parse its JSON");
  });
  if (!isRecord(policies)) throw Error("Invalid projects.json");
  return policies;
}

async function readPolicy(dir: string, projectId: string): Promise<Policy> {
  const policies = await readPolicies(dir);
  if (!Object.hasOwn(policies, projectId))
    throw Error("Project not authorized in projects.json");
  const policy = policies[projectId];
  validatePolicy(policy);
  return policy;
}

// The Server can check its own project binding without receiving local paths,
// repository URLs, commands or credential references. Keep legacy 8 KiB polls valid.
export async function policyReport(dir: string, secret: string, agents: Agent[]) {
  if (!agents.length) return undefined;
  const keys = new Set<string>();
  const salt = createHash("sha256").update(secret).digest("hex");
  try {
    const policies = await readPolicies(dir);
    let invalid = false;
    for (const [id, policy] of Object.entries(policies)) {
      try { validatePolicy(policy); } catch { invalid = true; continue; }
      for (const agent of agents) {
        if (!policy.agents.includes(agent)) continue;
        for (const verify of [null, policy.verify]) {
          keys.add(createHash("sha256").update(JSON.stringify([salt, id, policy.remote, agent, verify])).digest("base64url"));
        }
        if (keys.size > 160) return undefined;
      }
    }
    return [...keys, ...(invalid ? ["invalid"] : [])];
  } catch {
    return ["invalid"];
  }
}

function validatePolicy(policy: unknown): asserts policy is Policy {
  if (!isRecord(policy) || Object.keys(policy).some(key => !policyFields.has(key as keyof Policy)))
    throw Error("Expected project policy object with supported fields only");
  for (const key of ["publish", "confirmPublish", "lfs"]) {
    if (key in policy && typeof policy[key] !== "boolean") throw Error(key + " must be a boolean");
  }
  for (const key of ["remote", "verify", "credential", "gitUser", "cacheFrom"] as const) {
    if (key !== "remote" && key !== "verify" && !(key in policy)) continue;
    const value = policy[key];
    if (typeof value !== "string" || !value.trim() || value.includes("\0"))
      throw Error(key + " must be a nonempty string");
  }
  if (!Array.isArray(policy.agents) || !policy.agents.length ||
      !policy.agents.every(agent => typeof agent === "string" && Object.hasOwn(adapters, agent)))
    throw Error("agents must be an array of supported Agent names");
  if ("submodules" in policy && (!isRecord(policy.submodules) ||
      !Object.values(policy.submodules).every(value => typeof value === "string" && value.trim())))
    throw Error("submodules must map paths to repository URLs");
  if ("provider" in policy && policy.provider !== "github" && policy.provider !== "gitlab" && policy.provider !== "gitea")
    throw Error("Unsupported provider");
  if (typeof policy.credential === "string" && !/^[A-Z][A-Z0-9_]{0,63}$/.test(policy.credential))
    throw Error("Invalid credential reference");
  let remote: ReturnType<typeof repo>;
  try {
    remote = repo(policy.remote as string);
    if (isRecord(policy.submodules)) {
      for (const [path, url] of Object.entries(policy.submodules)) {
        if (!submodulePath.test(path) || repo(url as string).host !== remote.host)
          throw Error("Invalid submodule");
      }
    }
  } catch {
    throw Error("Invalid project remote or submodule mapping");
  }
  const { host, path } = remote;
  const provider = policy.provider ?? "github";
  if ((provider === "github" && host !== "github.com") || (provider !== "gitlab" && path.split("/").length !== 2))
    throw Error("Remote does not match provider");
}

interface Config {
  server: string;
  secret: string;
  id: string;
}
const root = () => resolve(process.env.X_TINKER_WORKER_DIR || join(homedir(), ".x-tinker/worker-data"));
class InvalidWorkerLimit extends Error {}

function integerLimit(name: string, fallback: number, min: number, max: number) {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!/^[0-9]+$/.test(raw) || !Number.isSafeInteger(value) || value < min || value > max)
    throw new InvalidWorkerLimit(name + " must be a decimal integer between " + min + " and " + max);
  return value;
}

const timeout = () => integerLimit("X_TINKER_JOB_TIMEOUT_MS", 1800000, 1, 2147483647);
async function capacity(dir: string) {
  const timeoutMs = timeout();
  const minFreeBytes = integerLimit("X_TINKER_MIN_FREE_BYTES", 268435456, 0, Number.MAX_SAFE_INTEGER);
  const space = await statfs(dir);
  const freeBytes = space.bavail * space.bsize;
  return { timeoutMs, minFreeBytes, freeBytes, storageReady: freeBytes >= minFreeBytes };
}

async function command(
  cmd: string,
  args: string[],
  opts: {
    gitAuth?: Record<string, string>;
    cwd?: string;
    signal?: AbortSignal;
    input?: string;
    clean?: boolean;
    duration?: number;
    outputLimit?: number;
  } = {},
) {
  opts.signal?.throwIfAborted();
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    LANG: "C.UTF-8",
    GIT_TERMINAL_PROMPT: "0",
    GIT_LFS_SKIP_SMUDGE: "1",
    GH_PROMPT_DISABLED: "1",
  };
  if (!opts.clean)
    for (const k of [
      "HOME",
      "SSH_AUTH_SOCK",
      "GH_TOKEN",
      "GH_CONFIG_DIR",
      "GIT_SSL_CAINFO",
      "SSL_CERT_FILE",
      "HTTPS_PROXY",
      "NO_PROXY",
    ])
      if (process.env[k]) env[k] = process.env[k];
  return new Promise<string>((ok, fail) => {
    const child = spawn(cmd, args, {
      env: { ...env, ...opts.gitAuth },
      cwd: opts.cwd,
      stdio: ["pipe", "pipe", "ignore"],
      detached: true,
    });
    const stop = () => {
      if (child.pid)
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {}
    };
    const timer = setTimeout(stop, opts.duration ?? 120000);
    opts.signal?.addEventListener("abort", stop, { once: true });
    let output = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      if (output.length < (opts.outputLimit ?? 65536)) output += chunk;
    });
    child.stdin.on("error", () => {});
    child.stdin.end(opts.input);
    child.once("error", () => fail(new Error("process unavailable")));
    child.once("close", (code) => {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", stop);
      if (code === 0 && !opts.signal?.aborted) ok(output.trim());
      else fail(new Error("process failed"));
    });
  });
}
async function store(path: string, data: unknown) {
  const tmp = path + "." + randomUUID() + ".tmp";
  await writeFile(tmp, JSON.stringify(data), { mode: 0o600, flag: "wx" });
  try {
    await rename(tmp, path);
  } catch (error) {
    await rm(tmp, { force: true });
    throw error;
  }
}
async function load<T>(file: string): Promise<T> {
  return JSON.parse(await readFile(file, "utf8"));
}
const exists = async (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );
async function authFile(agent: Agent) {
  const file =
    process.env["X_TINKER_" + agent.toUpperCase() + "_AUTH"] ||
    {
      codex: ".codex/auth.json",
      pi: ".pi/agent/auth.json",
      omp: ".omp/agent/auth.json",
      grok: ".grok/auth.json",
    }[agent];
  const path = resolve(homedir(), file);
  return (await exists(path)) ? path : null;
}
const configNames = {
  pi: "agent/models.json",
  omp: "agent/models.yml",
  grok: "config.toml",
};
async function agentFiles(agent: Agent) {
  const prefix = "X_TINKER_" + agent.toUpperCase();
  const model = process.env[prefix + "_MODEL"];
  const config = agent === "codex" ? undefined : process.env[prefix + "_CONFIG"];
  const auth = config && !process.env[prefix + "_AUTH"] ? null : await authFile(agent);
  if (process.env[prefix + "_AUTH"] && !auth) return null;
  for (const path of [config, auth])
    if (
      path &&
      !(await stat(path).then(
        (s) => s.isFile(),
        () => false,
      ))
    )
      return null;
  if (!config && !auth) return null;
  const mounts: string[] = [];
  if (auth)
    mounts.push(
      "--ro-bind",
      auth,
      "/home/runner/." + agent + (agent === "pi" || agent === "omp" ? "/agent/auth.json" : "/auth.json"),
    );
  if (config && agent !== "codex")
    mounts.push("--ro-bind", await realpath(config), "/home/runner/." + agent + "/" + configNames[agent]);
  return { mounts, model, paths: [config, auth] };
}
async function profile(agent: Agent) {
  const binary = Bun.which(agent, { PATH: process.env.PATH });
  const files = await agentFiles(agent);
  if (!files || !binary) throw Error("Missing agent or profile");
  const metadata = [];
  for (const path of [binary, ...files.paths])
    if (path) {
      const { mtimeMs, size, ino } = await stat(path);
      metadata.push([await realpath(path), mtimeMs, size, ino]);
    }
  return createHash("sha256")
    .update(JSON.stringify([agent, metadata, files.model, adapters[agent]]))
    .digest("hex");
}
function receipt(agent: Agent) {
  return join(root(), agent + ".verified.json");
}
async function verifyAgent(agent: Agent) {
  if (!Object.hasOwn(adapters, agent)) throw Error("Expected codex, pi, omp or grok");
  const fingerprint = await profile(agent);
  await rm(receipt(agent), { force: true });
  const dir = await mkdtemp(join(root(), "verify-"));
  try {
    await writeFile(join(dir, ".git"), "");
    const file = join(dir, "example.txt");
    await writeFile(file, "one\n");
    await sandbox(
      dir,
      {
        agent,
        prompt:
          "Local CLI smoke test in an isolated temporary directory. Replace the word one in example.txt with two. Do nothing else.",
        verify: null,
      },
      AbortSignal.timeout(120000),
      true,
    );
    if ((await readFile(file, "utf8")).trim() !== "two" || fingerprint !== (await profile(agent)))
      throw Error("Agent verification failed");
    await store(receipt(agent), { fingerprint });
    return { agent, verified: true };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
export async function capabilities() {
  const found: Agent[] = [];
  for (const agent of Object.keys(adapters) as Agent[]) {
    try {
      if (!Bun.which(agent, { PATH: process.env.PATH }) || !Bun.which("bwrap", { PATH: process.env.PATH }) || !(await agentFiles(agent))) continue;
      await command(agent, ["--version"], { duration: 5000, clean: true });
      if (agent === "codex") await command(agent, ["login", "status"], { duration: 5000 });
      if (
        agent !== "codex" &&
        (process.env["X_TINKER_" + agent.toUpperCase() + "_ENABLED"] !== "1" ||
          (await load<{ fingerprint: string }>(receipt(agent))).fingerprint !== (await profile(agent)))
      )
        continue;
      found.push(agent);
    } catch {}
  }
  return found;
}
export async function sandbox(
  dir: string,
  job: Pick<Job, "agent" | "prompt" | "verify">,
  signal: AbortSignal,
  agent: boolean,
) {
  const args = [
    "--die-with-parent",
    "--new-session",
    "--unshare-all",
    "--ro-bind",
    "/usr",
    "/usr",
    "--symlink",
    "usr/bin",
    "/bin",
    "--symlink",
    "usr/lib",
    "/lib",
    "--symlink",
    "usr/lib64",
    "/lib64",
    "--dev",
    "/dev",
    "--proc",
    "/proc",
    "--tmpfs",
    "/tmp",
    "--dir",
    "/home/runner",
    "--dir",
    "/tools",
    "--bind",
    dir,
    "/work",
    "--ro-bind",
    "/dev/null",
    "/work/.git",
    "--chdir",
    "/work",
    "--clearenv",
    "--setenv",
    "HOME",
    "/home/runner",
    "--setenv",
    "PATH",
    "/tools:/usr/bin",
    "--setenv",
    "LANG",
    "C.UTF-8",
  ];
  for (const name of ["node", "bun"]) {
    const path = Bun.which(name, { PATH: process.env.PATH });
    if (path) args.push("--ro-bind", await realpath(path), "/tools/" + name);
  }
  if (agent) {
    const binary = Bun.which(job.agent, { PATH: process.env.PATH });
    const files = await agentFiles(job.agent);
    if (!binary || !files) throw Error("Missing agent");
    // Node-owned paths only. Never bind an entire profile or a credential database.
    args.push("--share-net", "--ro-bind", await realpath(binary), "/tools/" + job.agent, ...files.mounts);
    const bin = await realpath(binary);
    if (job.agent === "codex") {
      for (const name of ["codex-code-mode-host", "codex-exec-server"]) {
        const path = resolve(bin, "..", name);
        if (await exists(path)) args.push("--ro-bind", path, "/tools/" + name);
      }
    }
    let executable = job.agent as string;
    if (job.agent === "pi" && bin.endsWith("/bin/pi")) {
      const install = resolve(bin, "../../install");
      if (await exists(join(install, "current-version"))) {
        const version = (await readFile(join(install, "current-version"), "utf8")).trim();
        if (!/^[a-zA-Z0-9][a-zA-Z0-9._+-]*$/.test(version)) throw Error("Invalid Pi version");
        args.push("--ro-bind", join(install, "releases", version), "/opt/pi");
        executable = "/opt/pi/node_modules/.bin/pi";
      }
    }
    for (const file of ["/etc/resolv.conf", "/etc/hosts", "/etc/ssl", "/etc/ca-certificates", "/etc/pki"])
      if (await exists(file)) args.push("--ro-bind", file, file);
    args.push("--", executable);
    if (files.model) args.push("--model", files.model);
    args.push(...adapters[job.agent]);
  } else args.push("--", "/bin/sh", "-ec", job.verify!);
  await command("bwrap", args, {
    input: agent ? job.prompt : undefined,
    signal,
    clean: true,
    duration: timeout(),
  });
}
function repo(remote: string) {
  const url = new URL(remote.replace(/^git@([\w.-]+):/, "ssh://git@$1/"));
  if (
    !["https:", "ssh:"].includes(url.protocol) ||
    url.search ||
    url.hash ||
    url.password ||
    (url.username && !(url.protocol === "ssh:" && url.username === "git"))
  )
    throw Error("Invalid remote");
  // Match the server's repository path without rewriting the trusted Git remote.
  const path = url.pathname.slice(1).replace(/\/$/, "").replace(/\.git$/i, "");
  if (!/^[\w.-]+(?:\/[\w.-]+)+$/.test(path)) throw Error("Invalid repository");
  return { host: url.host, path };
}
type Publication = Pick<Job, "id" | "itemId" | "repositoryId" | "projectId" | "agent" | "remote" | "branch"> & {
  provider: NonNullable<Policy["provider"]>;
  reviewUrl?: string;
  recoveryAttempts?: number;
  retryAt?: number;
  recoveryReason?: "timeout";
  issueBodyDigest?: string;
  commitSha: string;
};
async function repositoryAccess(policy: Policy, host: string) {
  let gitAuth: Record<string, string> | undefined;
  const token = async () => {
    if (!policy.credential || !/^[A-Z][A-Z0-9_]{0,63}$/.test(policy.credential))
      throw Error("Credential required");
    const prefix = "X_TINKER_GIT_" + policy.credential;
    if (process.env[prefix + "_HOST"] !== host) throw Error("Host mismatch");
    const file = process.env[prefix + "_FILE"];
    const value = (file ? await readFile(file, "utf8") : process.env[prefix + "_TOKEN"])?.trim();
    if (!value || /\s/.test(value)) throw Error("Missing credential");
    return value;
  };
  if (policy.gitUser && policy.remote.startsWith("https://")) {
    const basic = Buffer.from(policy.gitUser + ":" + (await token())).toString("base64");
    gitAuth = {
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: "http." + policy.remote + ".extraHeader",
      GIT_CONFIG_VALUE_0: "Authorization: Basic " + basic,
      GIT_CONFIG_KEY_1: "http.followRedirects",
      GIT_CONFIG_VALUE_1: "false",
    };
  }

  return { token, gitAuth };
}
// Repository paths can be reused after deletion. Check the native ID with
// Worker credentials, independently of the server's last signed delivery.
async function verifyRepository(
  job: Pick<Job, "remote" | "repositoryId">,
  policy: Policy,
  signal: AbortSignal,
) {
  if (job.repositoryId === undefined) return;
  const { host, path } = repo(job.remote);
  const provider = policy.provider ?? "github";
  let record: unknown;
  if (provider === "github") {
    const raw = await command("gh", [
      "api", "--hostname", "github.com", "repos/" + path, "--jq", "{id,full_name}",
    ], { signal, duration: 15000 }).catch(unavailableRead);
    record = parsePublicationResponse(raw);
  } else {
    const gitlab = provider === "gitlab";
    const { token } = await repositoryAccess(policy, host);
    const headers: Record<string, string> = gitlab
      ? { "PRIVATE-TOKEN": await token() }
      : { Authorization: "token " + (await token()) };
    const response = await fetch(repositoryEndpoint(host, path, gitlab), {
      headers, redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
    }).catch(unavailableRead);
    checkPublicationRead(response);
    record = await response.json().catch(unavailableRead);
  }
  if (!record || typeof record !== "object" || !("id" in record)) throw Error("Invalid repository");
  const name = provider === "gitlab"
    ? "path_with_namespace" in record && record.path_with_namespace
    : "full_name" in record && record.full_name;
  if (!Number.isSafeInteger(record.id) || String(record.id) !== job.repositoryId ||
      typeof name !== "string" || name.toLowerCase() !== path.toLowerCase())
    throw Error("Repository identity changed");
}

function repositoryEndpoint(host: string, path: string, gitlab: boolean) {
  return "https://" + host + (gitlab ? "/api/v4/projects/" + encodeURIComponent(path) : "/api/v1/repos/" + path);
}

function forgeEndpoint(host: string, path: string, gitlab: boolean) {
  return repositoryEndpoint(host, path, gitlab) + (gitlab ? "/merge_requests" : "/pulls");
}
class PublicationReadError extends Error {
  constructor(readonly retryAt?: number) {
    super(retryAt
      ? `Publication check deferred until ${new Date(retryAt).toISOString()}. Recovery journal retained.`
      : "Publication check unavailable. Recovery journal retained.");
  }
}
function unavailableRead(): never {
  throw new PublicationReadError();
}
function checkPublicationRead(response: Response) {
  if (response.status === 408 || response.status === 429 || response.status >= 500) {
    const value = response.headers.get("retry-after")?.trim() ?? "";
    const now = Date.now();
    const until = /^\d+$/.test(value) ? now + Number(value) * 1000
      : value.endsWith(" GMT") ? Date.parse(value) : NaN;
    // A misconfigured forge must not reserve the entire node indefinitely.
    if (until > now) throw new PublicationReadError(Math.min(until, now + 3600_000));
    unavailableRead();
  }
  if (!response.ok) throw Error("Publication lookup rejected");
}
function parsePublicationResponse(raw: string) {
  try {
    return JSON.parse(raw);
  } catch {
    unavailableRead();
  }
}
const maxRecoveryAttempts = 3;

// Follow page numbers on the configured forge only. A Link URL is not a trusted
// credential destination. Never infer "no prior draft" from a partial listing.
async function readForgePulls(
  endpoint: string,
  gitlab: boolean,
  branch: string,
  token: () => Promise<string>,
  signal: AbortSignal,
) {
  const headers: Record<string, string> = gitlab
    ? { "PRIVATE-TOKEN": await token() }
    : { Authorization: "token " + (await token()) };
  const query = gitlab ? "?state=all&source_branch=" + encodeURIComponent(branch) : "?state=all&limit=50";
  const matches: unknown[] = [];
  for (let page = 1; page <= 1000; page++) {
    const response = await fetch(endpoint + query + (page > 1 ? "&page=" + page : ""), {
      method: "GET",
      headers,
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
    }).catch(unavailableRead);
    checkPublicationRead(response);
    const rows = await response.json().catch(unavailableRead);
    if (!Array.isArray(rows)) unavailableRead();
    for (const row of rows) {
      if (gitlab || row?.head?.ref === branch) matches.push(row);
    }
    const more =
      /rel="?next"?/i.test(response.headers.get("link") ?? "") ||
      !!response.headers.get("x-next-page") ||
      (!gitlab && rows.length === 50);
    if (!more) return matches;
  }
  throw Error("Incomplete pull request list");
}

function draftBodyDigest(body: string) {
  return createHash("sha256").update(body.trim()).digest("hex");
}

function draftIdentity(job: Publication) {
  const { host, path } = repo(job.remote);
  const provider = job.provider,
    gitlab = provider === "gitlab",
    title = "x-tinker: " + job.itemId;
  const prefix =
    "https://" +
    host +
    "/" +
    path +
    (gitlab ? "/-/merge_requests/" : provider === "gitea" ? "/pulls/" : "/pull/");
  const validUrl = (value: unknown): value is string =>
    typeof value === "string" && value.startsWith(prefix) && /^[1-9][0-9]*$/.test(value.slice(prefix.length));
  const draftTitle = gitlab ? "Draft: " + title : provider === "gitea" ? "WIP: " + title : title;
  return { draftTitle, validUrl };
}
// The webhook snapshot can become obsolete while the job waits for a Worker.
async function verifyAutomaticIssue(job: Job, path: string, signal: AbortSignal) {
  const prefix = "https://github.com/" + path + "/issues/";
  const number = job.issue?.startsWith(prefix) ? job.issue.slice(prefix.length) : "";
  const rule = job.rule;
  if (!rule || !job.issueDigest || !/^[1-9][0-9]*$/.test(number)) throw Error("Invalid automatic Issue");
  const current = JSON.parse(
    await command(
      "gh",
      [
        "api",
        "--hostname",
        "github.com",
        `repos/${path}/issues/${number}`,
        "--jq",
        "{html_url,state,title,body,user:{id:.user.id},labels:[.labels[]|{name}],pull_request}",
      ],
      { signal, duration: 15000, outputLimit: 512 * 1024 },
    ),
  );
  if (
    current.html_url !== job.issue ||
    current.state !== "open" ||
    current.pull_request ||
    String(current.user?.id) !== rule.authorId ||
    !Array.isArray(current.labels) ||
    !current.labels.some((label: { name: string }) => label.name === rule.label) ||
    (current.body !== null && typeof current.body !== "string") ||
    createHash("sha256")
      .update(JSON.stringify([current.title, current.body ?? ""]))
      .digest("hex") !== job.issueDigest
  )
    throw Error("Automatic Issue no longer matches");
}

type ReviewTarget = Pick<Job, "remote" | "branch" | "reviewUrl"> & Pick<Publication, "provider">;

async function checkReviewHead(job: ReviewTarget, expected: string, signal: AbortSignal) {
  const { host, path } = repo(job.remote);
  const prefix = "https://github.com/" + path + "/pull/";
  if (
    job.provider !== "github" ||
    host !== "github.com" ||
    !job.reviewUrl?.startsWith(prefix) ||
    !/^x-tinker\/fix\/[0-9a-f-]{36}$/.test(job.branch)
  )
    throw Error("Invalid review target");
  const number = job.reviewUrl.slice(prefix.length);
  if (!/^[1-9][0-9]*$/.test(number)) throw Error("Invalid PR number");
  const info = parsePublicationResponse(
    await command(
      "gh",
      ["pr", "view", number, "--repo", path, "--json", "url,state,headRefName,headRefOid,isCrossRepository"],
      { signal },
    ).catch(unavailableRead),
  );
  if (
    info.url !== job.reviewUrl ||
    info.state !== "OPEN" ||
    info.isCrossRepository !== false ||
    info.headRefName !== job.branch ||
    info.headRefOid !== expected
  )
    throw Error("PR changed");
  return { path, number };
}

// Check before editing and again before pushing. Recovery of an existing
// publication only checks the published head, even if the review changed later.
async function checkApprovedReview(job: Job, provider: Publication["provider"], base: string, signal: AbortSignal) {
  if (!job.commitSha || job.commitSha !== base) throw Error("Invalid review base");
  const approved = job.review;
  if (!approved || !/^[1-9][0-9]*$/.test(approved.id)) throw Error("Missing approved review");
  const { path, number } = await checkReviewHead({ ...job, provider }, base, signal);
  const current = JSON.parse(
    await command(
      "gh",
      [
        "api",
        "--hostname",
        "github.com",
        `repos/${path}/pulls/${number}/reviews/${approved.id}`,
        "--jq",
        "{id,state,commit_id,body}",
      ],
      // A 64 KiB review can grow up to sixfold under JSON escaping.
      { signal, outputLimit: 400_000 },
    ),
  );
  if (
    String(current.id) !== approved.id ||
    current.state?.toUpperCase() !== "CHANGES_REQUESTED" ||
    current.commit_id !== base ||
    !(current.body === null || typeof current.body === "string") ||
    createHash("sha256")
      .update(current.body ?? "")
      .digest("hex") !== approved.bodyDigest
  )
    throw Error("Review changed");
}
async function verifyPublication(job: Publication, policy: Policy, signal: AbortSignal) {
  await verifyRepository(job, policy, signal);
  if (job.reviewUrl) {
    const { gitAuth } = await repositoryAccess(policy, "github.com");
    const current = await command(
      "git",
      [
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "protocol.ext.allow=never",
        "ls-remote",
        "--heads",
        job.remote,
        "refs/heads/" + job.branch,
      ],
      { signal, gitAuth },
    ).catch(unavailableRead);
    if (current.split("\t")[0] !== job.commitSha) throw Error("Review branch moved");
    await checkReviewHead(job, job.commitSha, signal);
    return job.reviewUrl;
  }
  const { host, path } = repo(job.remote);
  const { provider, commitSha } = job,
    gitlab = provider === "gitlab",
    branch = "x-tinker/fix/" + job.itemId;
  const { draftTitle, validUrl } = draftIdentity(job);
  const { token, gitAuth } = await repositoryAccess(policy, host);
  const gh = (...args: string[]) =>
    command("gh", ["pr", ...args, "--repo", path], { signal }).catch(unavailableRead);
  const rows =
    provider === "github"
      ? parsePublicationResponse(
          await gh(
            "list",
            "--state",
            "open",
            "--head",
            branch,
            "--json",
            "url,state,isDraft,isCrossRepository,headRefName,headRefOid,baseRefName,title,body",
          ),
        )
      : await readForgePulls(forgeEndpoint(host, path, gitlab), gitlab, branch, token, signal);
  if (!Array.isArray(rows)) unavailableRead();
  const matches = rows.filter((r) => {
    if (r?.title !== draftTitle) return false;
    // A matching branch and title do not establish which Issue this draft closes.
    if (job.issueBodyDigest !== undefined) {
      const body = gitlab ? r.description : r.body;
      if (typeof body !== "string" || draftBodyDigest(body) !== job.issueBodyDigest) return false;
    }
    if (provider === "github")
      return (
        r.state === "OPEN" &&
        r.isDraft === true &&
        r.isCrossRepository === false &&
        r.headRefName === branch &&
        r.baseRefName === job.branch &&
        r.headRefOid === commitSha
      );
    if (gitlab)
      return (
        r.state === "opened" &&
        r.draft === true &&
        Number.isSafeInteger(r.target_project_id) &&
        r.source_project_id === r.target_project_id &&
        (!job.repositoryId || String(r.target_project_id) === job.repositoryId) &&
        r.source_branch === branch &&
        r.target_branch === job.branch &&
        r.sha === commitSha
      );
    return (
      r.state === "open" &&
      r.draft === true &&
      r.head?.repo?.full_name === path &&
      r.base?.repo?.full_name === path &&
      (!job.repositoryId || (String(r.head.repo.id) === job.repositoryId && String(r.base.repo.id) === job.repositoryId)) &&
      r.head.ref === branch &&
      r.base.ref === job.branch &&
      r.head.sha === commitSha
    );
  });
  if (matches.length !== 1) throw Error("Unconfirmed draft");
  const match = matches[0];
  const prUrl = provider === "github" ? match.url : gitlab ? match.web_url : match.html_url;
  if (!validUrl(prUrl)) throw Error("Unexpected PR URL");
  const current = await command(
    "git",
    [
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "protocol.ext.allow=never",
      "ls-remote",
      "--heads",
      job.remote,
      "refs/heads/" + branch,
    ],
    { signal, gitAuth },
  ).catch(unavailableRead);
  if (current.split("\t")[0] !== commitSha) throw Error("Publication branch changed");
  return prUrl;
}
async function recoverPublication(dir: string, job: Publication) {
  const policy = await readPolicy(dir, job.projectId);
  if (
    !policy?.publish ||
    policy.remote !== job.remote ||
    !policy.agents.includes(job.agent) ||
    (policy.provider ?? "github") !== job.provider ||
    (job.provider === "github" && repo(job.remote).host !== "github.com")
  )
    throw Error("Publication policy changed");
  const prUrl = await verifyPublication(job, policy, AbortSignal.timeout(30000));
  return { id: job.id, action: "success", commitSha: job.commitSha, prUrl };
}

async function checkRemovedPaths(dir: string, run: string, base: string, tree: string, signal: AbortSignal) {
  // The candidate index cannot see a removed path recreated by a test.
  // A temporary base index makes those paths visible even if now ignored.
  const temp = await mkdtemp(join(dir, "verify-index-"));
  try {
    const baseIndex = (...args: string[]) =>
      command("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], {
        cwd: run, signal, gitAuth: { GIT_INDEX_FILE: join(temp, "index") },
      });
    await baseIndex("read-tree", base);
    await baseIndex("diff", "--quiet", "--no-renames", "--diff-filter=A", tree, "--");
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

// Both live and replayed receipts use the same checks. Never accept a path
// from a result file. Git's two links must identify this exact Worker checkout.
async function cleanupPublished(dir: string, result: Record<string, unknown>) {
  const { id, commitSha } = result;
  if (result.action !== "success" || typeof id !== "string" || !/^worker-[a-f0-9-]{36}$/.test(id) ||
      typeof commitSha !== "string" || !/^[a-f0-9]{40}$/.test(commitSha)) return;
  const root = await realpath(dir);
  const run = join(root, "worktrees", id);
  const link = join(run, ".git");
  if ((await realpath(link)) !== link) return;
  const pointer = await readFile(link, "utf8");
  const prefix = "gitdir: " + join(root, "repos") + "/";
  if (!pointer.startsWith(prefix)) return;
  const name = pointer.slice(prefix.length).split("/")[0];
  if (!/^[a-f0-9]{64}\.git$/.test(name)) return;
  const cache = join(root, "repos", name);
  const metadata = join(cache, "worktrees", id);
  if (pointer !== "gitdir: " + metadata + "\n" || (await realpath(metadata)) !== metadata ||
      (await readFile(join(metadata, "gitdir"), "utf8")) !== link + "\n") return;

  const git = (path: string, ...args: string[]) =>
    command("git", ["--no-replace-objects", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
      "-C", path, ...args], { clean: true, duration: 15000 });
  const work = (...args: string[]) => git(run, ...args);
  if ((await work("rev-parse", "--path-format=absolute", "--git-common-dir")) !== cache) return;
  if ((await work("rev-parse", "--abbrev-ref", "HEAD")) !== "HEAD") return;
  // commit-tree leaves the detached checkout at the published commit's sole parent.
  const base = await work("rev-parse", "HEAD");
  if ((await work("show", "-s", "--format=%P", commitSha)) !== base) return;
  await work("diff", "--cached", "--quiet", commitSha, "--");
  await work("diff", "--quiet", commitSha, "--");
  // Include ignored files, which a normal worktree removal can discard.
  if (await work("ls-files", "--others", "--directory", "-z")) return;
  await work("update-ref", "--no-deref", "HEAD", commitSha, base);
  await git(cache, "worktree", "remove", run);
}

function matchesPublication(job: Publication, commitSha: unknown, prUrl: unknown) {
  return typeof commitSha === "string" && /^[a-f0-9]{40}$/.test(commitSha) &&
    commitSha === job.commitSha && draftIdentity(job).validUrl(prUrl) &&
    (job.reviewUrl === undefined || job.reviewUrl === prUrl);
}

async function readPublication(path: string): Promise<Publication> {
  try {
    const job = await load<Publication>(path);
    if (typeof job.id !== "string" || !job.id.startsWith("worker-") || !uuidPattern.test(job.id.slice(7)) ||
        typeof job.itemId !== "string" || !uuidPattern.test(job.itemId) ||
        typeof job.commitSha !== "string" || !/^[a-f0-9]{40}$/.test(job.commitSha) ||
        ![job.branch, job.projectId, job.remote].every(v => typeof v === "string" && v.trim()) ||
        typeof job.agent !== "string" || !Object.hasOwn(adapters, job.agent) ||
        !["github", "gitlab", "gitea"].includes(job.provider) ||
        (job.repositoryId !== undefined && (typeof job.repositoryId !== "string" || !job.repositoryId.trim())) ||
        (job.issueBodyDigest !== undefined && (typeof job.issueBodyDigest !== "string" || !/^[a-f0-9]{64}$/.test(job.issueBodyDigest))) ||
        (job.recoveryReason !== undefined && job.recoveryReason !== "timeout") ||
        (job.recoveryAttempts !== undefined && (!Number.isSafeInteger(job.recoveryAttempts) ||
          job.recoveryAttempts < 0 || job.recoveryAttempts > maxRecoveryAttempts)) ||
        (job.retryAt !== undefined && (!Number.isSafeInteger(job.retryAt) || job.retryAt < 0 ||
          !Number.isFinite(new Date(job.retryAt).getTime()))))
      throw Error();
    const draft = draftIdentity(job);
    if (job.reviewUrl !== undefined && !draft.validUrl(job.reviewUrl)) throw Error();
    return job;
  } catch {
    throw Error("Invalid publication record; journal retained");
  }
}

class RecoveryConflict extends Error {}

// Keep this wire format aligned with the receiver's failure schema. Never send
// arbitrary text or extra fields from a local recovery file to the receiver.
const failureReasons = new Set([
  "repository_unverified", "issue_unverified", "review_unverified", "verify_changed",
  "checkout", "agent", "verify", "publish", "cancelled", "configuration", "timeout", "interrupted",
]);

function validDraftLink(value: unknown) {
  if (typeof value !== "string" || value.length > 1024 || !value.startsWith("https://")) return false;
  try {
    const url = new URL(value);
    return value === url.origin + url.pathname &&
      /^\/(?:[\w.-]+\/){2,}(?:pull|pulls|-\/merge_requests)\/[1-9]\d*$/.test(url.pathname);
  } catch {
    return false;
  }
}

async function readResult(path: string) {
  try {
    return await load<Record<string, unknown>>(path);
  } catch {
    throw Error("Invalid Worker result journal");
  }
}

function checkResult(result: Record<string, unknown>, job?: Publication) {
  if (!isRecord(result) || typeof result.id !== "string" || !result.id.startsWith("worker-") ||
      !uuidPattern.test(result.id.slice(7)) ||
      (result.action !== "success" && result.action !== "failure"))
    throw Error("Invalid Worker result journal");
  if (job) {
    const matches = result.action === "success"
      ? matchesPublication(job, result.commitSha, result.prUrl)
      : result.action === "failure" && result.commitSha === undefined && result.prUrl === undefined;
    if (!matches || !job.id || job.id !== result.id) throw new RecoveryConflict("Conflicting Worker recovery records");
  }
  if (result.action === "success"
    ? (typeof result.commitSha !== "string" || !/^[a-f0-9]{40}$/.test(result.commitSha) ||
       !validDraftLink(result.prUrl) || Object.keys(result).length !== 4)
    : (typeof result.reason !== "string" || !failureReasons.has(result.reason) || Object.keys(result).length !== 3))
    throw Error("Invalid Worker result journal");
}

async function reportResult(report: Report, result: Record<string, unknown>, dir: string) {
  const journal = join(dir, "publication.json");
  const entry = await hasWorkerRecord(journal);
  checkResult(result, entry ? await readPublication(journal) : undefined);
  const response = await report(result);
  if (response?.settled !== true) throw Error("Worker result not acknowledged");
  // A crash between removals leaves a replayable result, never a publication
  // requiring a second forge lookup after an acknowledged failure.
  if (entry) await rm(journal);
  await rm(join(dir, "result.json"));
  // An uncertain checkout remains available for inspection after acknowledgement.
  await cleanupPublished(dir, result).catch(() => {});
}

const stagingMarker = ".x-tinker-initializing";
const stagingOwner = (name: string) => "x-tinker-cache-v1 " + name + "\n";

// Seed only the requested tracking ref. Never clone a developer's local heads,
// tags or working files, and keep network credentials out of the local transfer.
async function seedCache(staging: string, source: string, job: Job, ref: string, signal: AbortSignal) {
  const local = (cwd: string, ...args: string[]) => command("git", [
    "-c", "core.hooksPath=/dev/null", "-c", "protocol.allow=never", "-c", "protocol.file.allow=always",
    "-C", cwd, ...args,
  ], { signal, clean: true });
  const directory = await realpath(source);
  if (await local(directory, "remote", "get-url", "origin") !== job.remote) throw Error("Source mismatch");
  const bare = await local(directory, "rev-parse", "--is-bare-repository");
  const from = bare === "true" ? "refs/heads/" + job.branch : ref;
  const found = await local(directory, "for-each-ref", "--format=%(refname)", from);
  if (!found.split("\n").includes(from)) return;
  const gitDir = await local(directory, "rev-parse", "--absolute-git-dir");
  await local(staging, "fetch", "--no-tags", "--no-recurse-submodules", pathToFileURL(gitDir).href, "+" + from + ":" + ref);
}

function cacheName(projectId: string, remote: string) {
  return createHash("sha256").update(JSON.stringify([projectId, remote])).digest("hex") + ".git";
}

export async function execute(job: Job, report: Report, dir = root(), claimId?: string) {
  if (!/^worker-[a-f0-9-]{36}$/.test(job.id) || !/^[a-f0-9-]{36}$/.test(job.itemId))
    throw Error("Invalid task");
  const run = join(dir, "worktrees", job.id);
  const cache = join(dir, "repos", cacheName(job.projectId, job.remote));
  const controller = new AbortController(),
    signal = controller.signal;
  let phase: Phase = "preparing",
    base: string | undefined;
  let reason = "configuration";
  const tick = async () => {
    const reply = await report({
      action: "progress", id: job.id, phase, base,
      ...(claimId ? { checkingClaimId: claimId } : {}),
    }).catch((error) => {
      controller.abort("interrupted");
      throw error;
    });
    if (reply.cancel || reply.settled) controller.abort("cancelled");
    signal.throwIfAborted();
    if (reply.resume !== undefined && typeof reply.resume !== "boolean") {
      controller.abort("interrupted");
      signal.throwIfAborted();
    }
    return reply.resume === true;
  };
  const timeoutMs = timeout();
  const interval = setInterval(() => void tick().catch(() => controller.abort("interrupted")), 5000);
  const timer = setTimeout(() => controller.abort("timeout"), timeoutMs);
  let gitAuth: Record<string, string> | undefined;
  const call = (cmd: string, args: string[]) =>
    command(cmd, args, {
      signal,
      gitAuth: cmd === "git" ? gitAuth : undefined,
    });
  const cacheGit = (cwd: string, ...args: string[]) =>
    call("git", ["-c", "core.hooksPath=/dev/null", "-c", "protocol.ext.allow=never", "-C", cwd, ...args]);
  const git = (...args: string[]) => cacheGit(cache, ...args);
  const work = (...args: string[]) =>
    call("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-C", run, ...args]);
  let result: Record<string, unknown>;
  try {
    const policy = await readPolicy(dir, job.projectId);
    if (
      policy.remote !== job.remote ||
      !policy.agents.includes(job.agent) ||
      (job.verify && job.verify !== policy.verify)
    )
      throw Error("Policy mismatch");
    job = { ...job, verify: policy.verify };
    const { host, path } = repo(job.remote);
    const provider = policy.provider ?? "github";
    if (job.provider !== undefined && job.provider !== provider)
      throw Error("No delivery provider");
    // Authorization can change during a checkout, a remote lookup or an Agent run.
    // Allow publication to be enabled while waiting, but never broaden the
    // checkout or switch verification commands for an existing attempt.
    const needsConfirmation = !policy.publish || policy.confirmPublish;
    const recheckPolicy = async (publishing = false) => {
      const previous = reason;
      reason = "configuration";
      const current = await readPolicy(dir, job.projectId);
      if (
        current.remote !== policy.remote ||
        current.verify !== policy.verify ||
        !current.agents.includes(job.agent) ||
        (current.provider ?? "github") !== provider ||
        current.credential !== policy.credential ||
        current.gitUser !== policy.gitUser ||
        current.cacheFrom !== policy.cacheFrom ||
        (current.lfs ?? false) !== (policy.lfs ?? false) ||
        !isDeepStrictEqual(current.submodules ?? {}, policy.submodules ?? {}) ||
        (publishing && (!current.publish || (!needsConfirmation && current.confirmPublish)))
      )
        throw Error("Worker policy changed");
      reason = previous;
      return current;
    };
    // Check cancellation and binding before accessing credentials. During the
    // read-only phase a restart can still recover this exact delivery.
    if (claimId) {
      await tick();
      await recheckPolicy();
    }
    reason = "repository_unverified";
    await verifyRepository(job, policy, signal);
    reason = "configuration";
    const access = await repositoryAccess(policy, host);
    const token = access.token;
    gitAuth = access.gitAuth;
    reason = "checkout";
    await tick();
    await recheckPolicy();
    if (claimId) {
      // The server has just rechecked the binding. Consume before making
      // local changes so no crash can replay checkout or launch a second agent.
      await rm(join(dir, "claim.json"));
      claimId = undefined;
    }
    const repos = join(dir, "repos");
    for (const folder of [repos, join(dir, "worktrees")]) {
      await mkdir(folder, { recursive: true, mode: 0o700 });
      if (!(await lstat(folder)).isDirectory()) throw Error("Invalid Worker directory");
    }
    if (!(await capacity(dir)).storageReady) throw Error("Storage low");
    await call("git", ["check-ref-format", "--branch", job.branch]);
    const ref = "refs/remotes/origin/" + job.branch;
    const prior = await localEntry(cache);
    if (prior && !prior.isDirectory()) throw Error("Invalid Worker repository");
    const staging = prior ? undefined : await mkdtemp(join(repos, ".initializing-"));
    const target = staging ?? cache;
    try {
      if (staging) {
        await command("git", ["init", "--bare", staging], { signal, clean: true });
        await writeFile(join(staging, stagingMarker), stagingOwner(basename(staging)), { flag: "wx", mode: 0o600 });
        if (policy.cacheFrom) await seedCache(staging, policy.cacheFrom, job, ref, signal);
        await cacheGit(staging, "remote", "add", "origin", job.remote);
      }
      if (await cacheGit(target, "remote", "get-url", "origin") !== job.remote) throw Error("Unexpected origin");
      await recheckPolicy();
      await cacheGit(target, "fetch", "--no-tags", "origin", "+refs/heads/" + job.branch + ":" + ref);
      if (staging) {
        await rm(join(staging, stagingMarker));
        await rename(staging, cache);
      }
    } catch (error) {
      if (staging) await rm(staging, { recursive: true, force: true });
      throw error;
    }
    if (job.commitSha && !/^[a-f0-9]{40}$/.test(job.commitSha)) throw Error("Invalid commit");
    base = await git("rev-parse", "--verify", (job.commitSha || ref) + "^{commit}");
    await git("merge-base", "--is-ancestor", base, ref);
    await git("worktree", "add", "--detach", run, base);
    await tick();
    await recheckPolicy();
    // Only check out individually authorized modules. Never trust URLs or update commands supplied by a repository.
    if (await exists(join(run, ".gitmodules"))) {
      const modules = (
        await work("config", "-f", ".gitmodules", "--name-only", "--get-regexp", "^submodule[.].*[.]path$")
      ).split("\n");
      for (const key of modules) {
        if (!/^submodule[.][A-Za-z0-9_-]+[.]path$/.test(key)) throw Error("Unsupported submodule");
        const subpath = await work("config", "-f", ".gitmodules", "--get", key);
        const source = await work("config", "-f", ".gitmodules", "--get", key.slice(0, -4) + "url");
        if (
          !submodulePath.test(subpath) ||
          source !== policy.submodules?.[subpath] ||
          repo(source).host !== host
        )
          throw Error("Unapproved submodule");
        await recheckPolicy();
        await work(
          "-c",
          key.slice(0, -4) + "url=" + source,
          "submodule",
          "update",
          "--init",
          "--checkout",
          "--",
          subpath,
        );
      }
    }
    if (await exists(join(run, ".lfsconfig"))) throw Error("Custom LFS endpoint denied");
    const attrs = await work("ls-files", "--", ".gitattributes", "*/.gitattributes");
    if (attrs) {
      const files = attrs.split("\n");
      for (const file of files) {
        if (!/^[a-zA-Z0-9_./-]+$/.test(file) || file.split("/").includes(".."))
          throw Error("Invalid attributes");
        if (!(await work("show", "HEAD:" + file)).includes("filter=lfs")) continue;
        if (!policy.lfs) throw Error("LFS access requires opt in");
        await recheckPolicy();
        await work("lfs", "pull", "origin");
        break;
      }
    }
    if (job.rule) {
      reason = "issue_unverified";
      if (provider !== "github" || job.reviewUrl) throw Error("Unexpected automatic Issue provider");
      await verifyAutomaticIssue(job, path, signal);
    }
    if (job.reviewUrl || job.review) {
      reason = "review_unverified";
      await checkApprovedReview(job, provider, base, signal);
    }
    reason = "agent";
    phase = "editing";
    await tick();
    await recheckPolicy();
    await sandbox(run, job, signal, true);
    reason = "verify";
    phase = "verifying";
    await tick();
    await work("add", "-A");
    const tree = await work("write-tree");
    if (tree === (await work("rev-parse", "HEAD^{tree}"))) throw Error("No changes");
    await recheckPolicy();
    await sandbox(run, job, signal, false);
    // Publish only the tree that was verified. Ignore new test reports, but
    // catch edits, deletions, mode changes and dirty tracked submodule files.
    reason = "verify_changed";
    const candidateBase = base;
    const deletions = await work("diff", "--no-renames", "--diff-filter=D", "--name-only", "-z", candidateBase, tree, "--");
    const checkCandidate = async () => {
      await work("diff", "--quiet", "--ignore-submodules=untracked", tree, "--");
      if (!deletions) return;
      await checkRemovedPaths(dir, run, candidateBase, tree, signal);
    };
    await checkCandidate();
    if (needsConfirmation) {
      phase = "waiting";
      while (!(await tick())) await sleep(2000, undefined, { signal });
      await checkCandidate();
    }
    const authorizePublication = async () => {
      reason = "configuration";
      const current = await recheckPolicy(true);
      reason = "repository_unverified";
      await verifyRepository(job, current, signal);
      reason = "configuration";
      await recheckPolicy(true);
      gitAuth = (await repositoryAccess(current, host)).gitAuth;
      reason = "publish";
    };
    reason = "publish";
    phase = "publishing";
    await tick();
    await authorizePublication();
    const branch = job.reviewUrl ? job.branch : "x-tinker/fix/" + job.itemId;
    const title = "x-tinker: " + job.itemId;
    const commitSha = await work(
      "-c",
      "user.name=x-tinker",
      "-c",
      "user.email=x-tinker@localhost",
      "commit-tree",
      tree,
      "-p",
      base,
      "-m",
      title,
    );
    const gh = (...args: string[]) => call("gh", ["pr", ...args, "--repo", path]);
    const body = job.issue ? "Closes " + job.issue : "Automated repair";
    const publication: Publication = {
      issueBodyDigest: job.issue ? draftBodyDigest(body) : undefined,
      repositoryId: job.repositoryId,
      id: job.id,
      itemId: job.itemId,
      projectId: job.projectId,
      agent: job.agent,
      remote: job.remote,
      branch: job.branch,
      provider,
      commitSha,
      reviewUrl: job.reviewUrl ?? undefined,
    };
    if (job.reviewUrl) {
      reason = "review_unverified";
      await checkApprovedReview(job, provider, base, signal);
      reason = "publish";
      await tick();
      await authorizePublication();
      await store(join(dir, "publication.json"), publication);
      try {
        // commit-tree above makes the verified base the direct parent. The lease
        // additionally rejects a concurrent deletion or rewind of the PR branch.
        await git(
          "push",
          "--force-with-lease=refs/heads/" + branch + ":" + base,
          "origin",
          commitSha + ":refs/heads/" + branch,
        );
      } catch {
        signal.throwIfAborted();
        await verifyPublication(publication, policy, signal);
      }
      result = {
        action: "success",
        id: job.id,
        prUrl: job.reviewUrl,
        commitSha,
      };
    } else {
      const gitlab = provider === "gitlab";
      const endpoint = forgeEndpoint(host, path, gitlab);
      const readPulls = () => readForgePulls(endpoint, gitlab, branch, token, signal);
      const forge = async (body: object, attempt = 0): Promise<unknown> => {
        if (attempt > 0) {
          await tick();
          await authorizePublication();
        }
        const headers: Record<string, string> = {
          "Content-Type": "application/json",
        };
        if (gitlab) headers["PRIVATE-TOKEN"] = await token();
        else headers.Authorization = "token " + (await token());
        const res = await fetch(endpoint, {
          headers,
          method: "POST",
          body: JSON.stringify(body),
          redirect: "error",
          signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
        });
        // GitLab can reject an immediately preceding, successful push until its branch cache catches up.
        // Only this explicit validation failure is safe to retry. Never replay an ambiguous POST.
        if (gitlab && res.status === 400 && attempt < 5) {
          const error = (await res.json()) as { message?: { source_branch?: unknown } };
          const reasons = error.message?.source_branch;
          if (
            Array.isArray(reasons) &&
            reasons.length === 1 &&
            reasons[0] === "does not exist" &&
            Object.keys(error.message!).length === 1
          ) {
            await sleep(500 * 2 ** attempt, undefined, { signal });
            const current = await git("ls-remote", "--heads", "origin", "refs/heads/" + branch);
            if (current.split("\t")[0] !== commitSha || (await readPulls()).length !== 0)
              throw Error("Check prior publication");
            return forge(body, attempt + 1);
          }
        }
        if (!res.ok) throw Error("Forge unavailable");
        return res.json();
      };
      const hasPrior = async () =>
        provider !== "github"
          ? (await readPulls()).length !== 0
          : await gh(
              "list",
              "--state",
              "all",
              "--head",
              branch,
              "--json",
              "url",
              "--jq",
              ".[0].url // empty",
            );
      if (await hasPrior()) throw Error("Review existing PR");
      if (await git("ls-remote", "--heads", "origin", "refs/heads/" + branch))
        throw Error("Check prior publication");
      if (job.rule) {
        // Revalidate after verification, any operator wait, and remote branch checks.
        reason = "issue_unverified";
        await verifyAutomaticIssue(job, path, signal);
        await tick();
      }
      await authorizePublication();
      await store(join(dir, "publication.json"), publication);
      let recoveredUrl: string | undefined;
      try {
        await git(
          "push",
          "--force-with-lease=refs/heads/" + branch + ":",
          "origin",
          commitSha + ":refs/heads/" + branch,
        );
      } catch {
        // The server may have accepted the push before the transport failed.
        // Do not push again. Only proceed on an exact remote ref and commit.
        signal.throwIfAborted();
        await tick();
        await authorizePublication();
        const prior = await hasPrior();
        const ref = "refs/heads/" + branch;
        if ((await git("ls-remote", "--heads", "origin", ref)) !== commitSha + "\t" + ref)
          throw Error("Unconfirmed push");
        if (prior) recoveredUrl = await verifyPublication(publication, policy, signal);
      }
      const { draftTitle, validUrl } = draftIdentity(publication);
      let prUrl: unknown = recoveredUrl;
      if (!recoveredUrl) {
        await tick();
        await authorizePublication();
        try {
          if (provider === "github")
            prUrl = await gh(
              "create",
              "--draft",
              "--head",
              branch,
              "--base",
              job.branch,
              "--title",
              title,
              "--body",
              body,
            );
          else if (gitlab)
            prUrl = (
              (await forge({
                source_branch: branch,
                target_branch: job.branch,
                title: draftTitle,
                description: body,
              })) as { web_url: string }
            ).web_url;
          else
            prUrl = (
              (await forge({ head: branch, base: job.branch, title: draftTitle, body })) as {
                html_url: string;
              }
            ).html_url;
        } catch (e) {
          signal.throwIfAborted();
          if (reason === "configuration") throw e;
        }
      }
      if (!validUrl(prUrl)) {
        // The forge may have committed a draft before the connection dropped.
        // Never replay creation here; require one exact, open, same-repository draft.
        prUrl = await verifyPublication(publication, policy, signal);
      }
      result = { action: "success", id: job.id, prUrl, commitSha };
    }
  } catch (error) {
    const journal = join(dir, "publication.json");
    // Before the journal exists a failed lookup is just a preflight failure.
    // Once a write may have reached the forge, keep recovery strictly read-only.
    if (
      ((error instanceof PublicationReadError && !signal.aborted) ||
        signal.reason === "interrupted" || signal.reason === "timeout") &&
      (await hasWorkerRecord(journal))
    ) {
      const retryAt = error instanceof PublicationReadError ? error.retryAt : undefined;
      if (retryAt || signal.reason === "timeout") {
        const publication = await readPublication(journal);
        if (publication.id !== job.id) throw Error("Unexpected publication journal");
        if (signal.reason === "timeout") publication.recoveryReason = "timeout";
        if (retryAt) publication.retryAt = retryAt;
        await store(journal, publication);
      }
      throw new PublicationReadError(retryAt);
    }
    result = {
      action: "failure",
      id: job.id,
      reason: signal.aborted ? signal.reason : reason,
    };
  } finally {
    clearInterval(interval);
    clearTimeout(timer);
  }
  await store(join(dir, "result.json"), result);
  if (claimId) await rm(join(dir, "claim.json"), { force: true });
  await reportResult(report, result, dir);
  return result;
}

const uuidPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;

export function validClaim(job: unknown, agents: unknown): job is Job {
  const text = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
  const digest = (v: unknown) => text(v) && /^[a-f0-9]{64}$/.test(v);
  if (!isRecord(job) || !text(job.id) || !job.id.startsWith("worker-") || !uuidPattern.test(job.id.slice(7)) ||
      !text(job.itemId) || !uuidPattern.test(job.itemId) ||
      !text(job.agent) || !Object.hasOwn(adapters, job.agent) || !Array.isArray(agents) || !agents.includes(job.agent) ||
      !text(job.projectId) || !text(job.remote) || !text(job.branch) || !text(job.prompt) ||
      (job.verify !== null && !text(job.verify)) || (job.issue !== null && !text(job.issue)) ||
      (job.repositoryId !== undefined && !text(job.repositoryId)) ||
      (job.provider !== undefined && (!text(job.provider) || !["github", "gitlab", "gitea"].includes(job.provider)))) return false;

  // Issue and review events always originate from a bound forge repository.
  // Runtime repairs may be pinned without a platform repository ID.
  if (job.issue && !text(job.repositoryId)) return false;
  // Only a new Issue may resolve the branch tip instead of a pinned commit.
  if (job.commitSha === null) {
    if (!job.issue || job.reviewUrl != null || job.review !== undefined) return false;
  } else {
    if (!text(job.commitSha) || !/^[a-f0-9]{40}$/.test(job.commitSha)) return false;
    if (job.issue) {
      if (job.reviewUrl !== job.issue || !isRecord(job.review) ||
          !text(job.review.id) || !digest(job.review.bodyDigest)) return false;
    } else if (job.reviewUrl != null || job.review !== undefined) return false;
  }
  if (job.rule == null) return job.issueDigest === undefined;
  return job.commitSha === null && isRecord(job.rule) && text(job.rule.authorId) &&
    text(job.rule.label) && digest(job.issueDigest);
}

// A proxy or mismatched service may return HTTP 200 with an unrelated body.
// Validate before writing identity, consuming a claim or proceeding with work.
function validateReply(value: unknown, body?: Record<string, unknown>) {
  const action = body?.action;
  const invalid = () => { throw Error("Invalid Worker " + (action ?? "pairing") + " response"); };
  if (!value || typeof value !== "object" || Array.isArray(value) || "error" in value) return invalid();
  const reply = value as Record<string, unknown>;
  switch (action) {
    case undefined:
      if (typeof reply.id !== "string" || !uuidPattern.test(reply.id) ||
          typeof reply.secret !== "string" || !/^[a-f0-9]{64}$/.test(reply.secret)) invalid();
      break;
    case "heartbeat":
      if (reply.ok !== true) invalid();
      break;
    case "claim": {
      const { job, consumed } = reply;
      if (consumed !== undefined && typeof consumed !== "boolean") invalid();
      if (job === null) break;
      if (consumed || !validClaim(job, body?.agents)) invalid();
      break;
    }
    case "progress":
      if (reply.settled === true) {
        if (reply.resume !== undefined || reply.cancel !== undefined) invalid();
      } else if (typeof reply.cancel !== "boolean" ||
                 (reply.settled !== undefined && reply.settled !== false) ||
                 (reply.resume !== undefined && typeof reply.resume !== "boolean") ||
                 (reply.resume && reply.cancel)) invalid();
      break;
    // Success and failure receipts require settled === true in reportResult.
  }
}

async function readPairCode() {
  if (process.env.X_TINKER_PAIR_CODE) return process.env.X_TINKER_PAIR_CODE;
  if (!process.stdin.isTTY) return (await Bun.stdin.text()).trim();
  // Terminal mode disables input echo. Suppress readline's own redraws too.
  const muted = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const input = createInterface({ input: process.stdin, output: muted, terminal: true, historySize: 0 });
  try {
    return await new Promise<string>((resolve, reject) => {
      const cancel = () => reject(new Error("Pairing cancelled"));
      input.once("SIGINT", cancel);
      input.once("close", cancel);
      input.once("line", line => resolve(line.trim()));
      process.stderr.write("Pairing code (hidden): ");
    });
  } finally {
    input.close();
    muted.end();
    process.stderr.write("\n");
  }
}

function workerOrigin(server: string) {
  const origin = new URL(server);
  if (
    origin.username ||
    origin.password ||
    origin.pathname !== "/" ||
    origin.search ||
    origin.hash ||
    (origin.protocol !== "https:" &&
      !(origin.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname)))
  )
    throw Error("Use HTTPS or loopback HTTP");
  return origin.origin;
}

async function request(server: string, secret: string, body?: Record<string, unknown>) {
  const response = await fetch(workerOrigin(server) + "/api/worker/" + (body ? "poll" : "pair"), {
    method: "POST",
    headers: {
      Authorization: "Bearer " + secret,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
    redirect: "error",
  });
  if (!response.ok) throw Error("Worker request failed " + response.status);
  const reply: unknown = await response.json().catch(() => null);
  validateReply(reply, body);
  return reply as Config & Awaited<ReturnType<Report>>;
}
// A dangling link or failed stat is not an empty recovery queue.
async function hasWorkerRecord(path: string) {
  const entry = await localEntry(path);
  if (entry && !entry.isFile()) throw Error("Invalid Worker record: " + basename(path));
  return entry !== null;
}

async function localEntry(path: string) {
  return lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
}

// Never follow a replacement link or enumerate the contents of a checkout.
async function workspaces(dir: string) {
  const root = join(dir, "worktrees");
  const info = await localEntry(root);
  if (!info) return [];
  if (!info.isDirectory()) throw Error("Invalid Worker worktrees directory");
  const rows = [];
  for (const id of await readdir(root)) {
    if (!id.startsWith("worker-") || !uuidPattern.test(id.slice(7))) continue;
    const path = join(root, id);
    const entry = await localEntry(path);
    if (!entry) continue;
    let cache: string | null = null;
    let linked = false;
    if (entry.isDirectory()) {
      const file = join(path, ".git");
      const pointer = await localEntry(file);
      if (pointer?.isFile() && pointer.size <= 8192) {
        const line = await readFile(file, "utf8");
        const name = line.slice(("gitdir: " + join(dir, "repos") + "/").length).split("/")[0];
        const metadata = join(dir, "repos", name, "worktrees", id);
        if (/^[a-f0-9]{64}\.git$/.test(name) && line === "gitdir: " + metadata + "\n") {
          cache = name;
          const back = join(metadata, "gitdir");
          if (await realpath(back).catch(() => null) === back) {
            const reverse = await localEntry(back);
            linked = !!reverse?.isFile() && reverse.size <= 8192 && await readFile(back, "utf8") === file + "\n";
          }
        }
      }
    }
    rows.push({ id, modifiedAt: entry.mtime.toISOString(), cache, linked });
  }
  return rows.sort((a, b) => a.modifiedAt.localeCompare(b.modifiedAt) || a.id.localeCompare(b.id));
}

// Resolve only the current local authorization. Older remotes may have separate
// retained worktrees. A bare cache by itself is never a checkout.
async function locateProject(dir: string, projectId: string) {
  const policyFile = join(dir, "projects.json");
  const entry = await localEntry(policyFile);
  const base = { projectId, directory: dir, policyFile };
  if (!entry) return { ...base, status: "no_policy_file" };
  if (!entry.isFile()) throw Error("Expected a regular projects.json");
  const policies = await readPolicies(dir);
  if (!Object.hasOwn(policies, projectId)) return { ...base, status: "not_authorized" };
  const policy = policies[projectId];
  validatePolicy(policy);
  const root = await realpath(dir);
  const name = cacheName(projectId, policy.remote);
  const repos = join(root, "repos");
  const folder = await localEntry(repos);
  if (folder && !folder.isDirectory()) throw Error("Invalid Worker cache directory");
  const cachePath = join(repos, name);
  const cache = await localEntry(cachePath);
  if (cache && !cache.isDirectory()) throw Error("Invalid Worker repository");
  const rows = (await workspaces(root)).filter(row => row.cache === name);
  return {
    ...base,
    status: "authorized",
    cachePath: cache ? cachePath : null,
    worktrees: rows.filter(row => row.linked).map(({ id, modifiedAt }) =>
      ({ id, path: join(root, "worktrees", id), modifiedAt })),
    brokenLinks: rows.filter(row => !row.linked).length,
  };
}

// Exclusive Worker lock must be held. Worktrees are never candidates for eviction.
export async function pruneCaches(dir: string, days: number, apply: boolean) {
  if (!Number.isInteger(days) || days < 1) throw Error("Invalid retention");
  const base = await realpath(dir);
  const root = join(base, "repos");
  const info = await localEntry(root);
  if (!info) return [];
  if (!info.isDirectory()) throw Error("Invalid Worker cache directory");
  for (const name of ["publication.json", "result.json"]) {
    if (await localEntry(join(base, name))) throw Error("Complete Worker recovery before pruning");
  }
  const retained = await workspaces(base);
  if (retained.some(row => !row.cache)) throw Error("Unidentified checkout. Inspect worker workspaces before pruning");
  const protectedCaches = new Set(retained.map(row => row.cache));
  const selected: string[] = [];
  const cutoff = Date.now() - days * 86400000;
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || protectedCaches.has(entry.name)) continue;
    const staging = /^\.initializing-[a-zA-Z0-9]{6}$/.test(entry.name);
    if (!staging && !/^[0-9a-f]{64}\.git$/.test(entry.name)) continue;
    const path = join(root, entry.name);
    const fetchHead = await localEntry(join(path, "FETCH_HEAD"));
    if (fetchHead && (!fetchHead.isFile() || fetchHead.mtimeMs > cutoff)) continue;
    if (staging) {
      // An interrupted fetch may never have created FETCH_HEAD. The name alone
      // is not evidence that this directory belongs to a Worker.
      const marker = join(path, stagingMarker);
      const owner = await localEntry(marker);
      const expected = stagingOwner(entry.name);
      if (!owner?.isFile() || owner.size !== expected.length || owner.mtimeMs > cutoff ||
          (await lstat(path)).mtimeMs > cutoff || await readFile(marker, "utf8") !== expected) continue;
    } else if (!fetchHead) continue;
    const metadata = join(path, "worktrees");
    const index = await localEntry(metadata);
    if (index && (!index.isDirectory() || (await readdir(metadata)).length)) continue;
    const listing = await command("git", ["--git-dir", path, "worktree", "list", "--porcelain"], { clean: true });
    if (listing !== "worktree " + path + "\nbare") continue;
    selected.push(entry.name);
    if (apply) await rm(path, { recursive: true });
  }
  return selected;
}
async function readClaim(path: string, workerId: string) {
  if (!(await hasWorkerRecord(path))) return undefined;
  const request = await load<unknown>(path).catch(() => null);
  if (!isRecord(request) || !workerId || request.workerId !== workerId || typeof request.claimId !== "string" || !uuidPattern.test(request.claimId))
    throw Error("Invalid Worker claim journal");
  return request.claimId;
}

// Do not print raw IDs, paths, URLs, JSON parser errors or credential values.
async function recoveryStatus(dir: string) {
  let record = "publication";
  try {
    const journal = join(dir, "publication.json");
    const job = await hasWorkerRecord(journal) ? await readPublication(journal) : undefined;
    record = "result";
    const pending = join(dir, "result.json");
    if (await hasWorkerRecord(pending)) {
      const result = await readResult(pending);
      checkResult(result, job);
      return { status: "report_pending" };
    }
    if (job) {
      const attempts = job.recoveryAttempts ?? 0;
      return job.retryAt && job.retryAt > Date.now()
        ? { status: "deferred", attempts, retryAt: new Date(job.retryAt).toISOString() }
        : { status: "publication_pending", attempts };
    }
    record = "claim";
    const receipt = join(dir, "claim.json");
    if (await hasWorkerRecord(receipt)) {
      const identity = join(dir, "identity.json");
      if (!(await hasWorkerRecord(identity))) return { status: "invalid", record };
      await readClaim(receipt, (await load<Config>(identity)).id);
      return { status: "claim_recorded" };
    }
    return { status: "clear" };
  } catch (error) {
    return error instanceof RecoveryConflict
      ? { status: "conflict" } : { status: "invalid", record };
  }
}

// Import a reviewed, single-project draft. Never accept publishing privileges,
// local filesystem mappings or credentials other than a node-owned alias.
async function addPolicy(dir: string, source: string, apply: boolean) {
  const file = join(dir, "projects.json");
  const entry = await localEntry(source);
  if (!entry?.isFile() || entry.size > 65536) throw Error("Expected a regular policy draft up to 64 KiB");
  const draft = await load<unknown>(source).catch(() => { throw Error("Cannot read policy draft JSON"); });
  if (!isRecord(draft) || Object.keys(draft).length !== 1) throw Error("Expected a single project");
  const [id, policy] = Object.entries(draft)[0];
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(id)) throw Error("Invalid project ID");
  validatePolicy(policy);
  if (policy.publish !== false || policy.agents.length !== 1 ||
      Object.keys(policy).some(k => !["remote", "verify", "agents", "publish", "provider", "credential"].includes(k)))
    throw Error("Expected one agent, publish=false and no local overrides");
  if (policy.provider && policy.provider !== "github" && !policy.credential)
    throw Error("A node credential alias is required for GitLab or Gitea");
  const summary = { projectId: id, remote: policy.remote, agent: policy.agents[0], verify: policy.verify,
    provider: policy.provider ?? "github", credentialAlias: policy.credential, publish: false, policyFile: file };
  async function merge() {
    const current = await localEntry(file);
    if (current && !current.isFile()) throw Error("Expected a regular projects.json");
    const policies = current ? await readPolicies(dir) : {};
    if (Object.hasOwn(policies, id)) {
      if (apply) throw Error("Project already exists. Review projects.json on the Worker.");
      const existing = policies[id];
      validatePolicy(existing);
      // Compare only what a draft specifies. Never print local policy values.
      const differences: string[] = (["remote", "verify", "credential"] as const)
        .filter(key => existing[key] !== (key === "credential" ? summary.credentialAlias : summary[key]));
      if ((existing.provider ?? "github") !== summary.provider) differences.push("provider");
      if (!existing.agents.includes(summary.agent)) differences.push("agent");
      if (existing.publish) differences.push("publish");
      return { ...summary, applied: false, canAppend: false, differences,
        message: "Project already exists. Review projects.json on the Worker. --apply will refuse to overwrite it." };
    }
    if (apply) {
      const latest = await localEntry(file);
      if (latest?.ino !== current?.ino || latest?.ctimeMs !== current?.ctimeMs)
        throw Error("projects.json changed. Review the current policy before retrying.");
      await store(file, { ...policies, [id]: policy });
    }
    return { ...summary, applied: apply, canAppend: !apply };
  }
  if (!apply) return merge();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  // Serialize imports independently of the polling process. The next heartbeat
  // reads the atomically replaced file without restarting the Worker.
  const { open } = await import("node:fs/promises");
  const guard = await open(dir, "r");
  try {
    const lock = spawnSync("flock", ["-n", "3"], { stdio: ["ignore", "ignore", "ignore", guard.fd] });
    if (lock.status !== 0) throw Error("Cannot lock Worker policy directory");
    return await merge();
  } finally {
    await guard.close();
  }
}

export async function worker(args: string[]) {
  const dir = root(),
    file = join(dir, "identity.json");
  if (args[0] === "recovery") {
    if (args.length !== 1) throw Error("Expected worker recovery");
    return recoveryStatus(dir);
  }
  if (args[0] === "add-policy") {
    if (!args[1] || args[1].startsWith("-") || args.length > 3 || (args.length === 3 && args[2] !== "--apply"))
      throw Error("Expected worker add-policy <draft.json> [--apply]");
    return addPolicy(dir, args[1], args[2] === "--apply");
  }
  if (args[0] === "locate") {
    if (args.length !== 2 || !args[1].trim() || args[1].startsWith("-")) throw Error("Expected worker locate <project-id>");
    return locateProject(dir, args[1]);
  }
  if (args[0] === "workspaces") {
    const days = args[1] ?? "0";
    if (args.length > 2 || !/^[0-9]+$/.test(days) || !Number.isSafeInteger(Number(days)))
      throw Error("Expected worker workspaces [days]");
    if (!(await localEntry(dir))) return [];
    const rows = await workspaces(await realpath(dir));
    const cutoff = Date.now() - Number(days) * 86400000;
    return rows.filter(row => days === "0" || Date.parse(row.modifiedAt) <= cutoff)
      .map(({ id, modifiedAt, linked }) => ({ id, modifiedAt, linked }));
  }
  if (args[0] === "prune" && (args.length > 3 || (args.length === 3 && args[2] !== "--apply") ||
      (args.length > 1 && (!/^[1-9][0-9]*$/.test(args[1]) || !Number.isSafeInteger(Number(args[1]))))))
    throw Error("Expected worker prune [days] [--apply]");
  if (args[0] === "check-policy") {
    if (args.length !== 2 || !args[1].trim()) throw Error("Expected worker check-policy <project-id>");
    const policy = await readPolicy(dir, args[1]);
    return {
      provider: policy.provider ?? "github",
      agents: policy.agents,
      publication: !policy.publish ? "disabled" : policy.confirmPublish ? "confirmation" : "automatic",
      lfs: policy.lfs ?? false,
      submodules: Object.keys(policy.submodules ?? {}).length,
    };
  }
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (args[0] === "verify-agent") return verifyAgent(args[1] as Agent);
  if (args[0] === "probe") return { ...await capacity(dir), agents: await capabilities(), directory: dir };
  if (args[0] !== "register" && args[0] !== "start" && args[0] !== "prune")
    throw Error("Expected worker register <url>, probe, add-policy <draft.json> [--apply], locate <project-id>, check-policy <project-id>, verify-agent <agent>, recovery, workspaces, prune or start [--once]");
  if (args[0] === "register" && args[1]) workerOrigin(args[1]);
  const once = args[1] === "--once";
  const lock = join(dir, "worker.lock");
  const { open } = await import("node:fs/promises");
  // The kernel releases the advisory lock on exit, including SIGKILL. Keep
  // the PID file for operators and to avoid racing a running pre-flock Worker.
  const handle = await open(join(dir, "worker.guard"), "a+", 0o600);
  try {
    const guard = spawnSync("flock", ["-n", "3"], { stdio: ["ignore", "ignore", "ignore", handle.fd] });
    if (guard.error) throw Error("Worker requires flock");
    if (guard.status !== 0) throw Error("Worker directory locked");
    if (await hasWorkerRecord(lock)) {
      const pid = Number(await readFile(lock, "utf8"));
      if (!Number.isSafeInteger(pid) || pid <= 0) throw Error("Invalid worker.lock; check previous process");
      if (pid !== process.pid) {
        try {
          process.kill(pid, 0);
          throw Error("Worker directory locked");
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e;
        }
      }
    }
    await store(lock, process.pid);
  } catch (e) {
    await handle.close();
    throw e;
  }
  let last = 0;
  let lastPauseReason: string | undefined;
  const advertised = new Map<Agent, string>();
  let closing = false;
  const drain = () => {
    closing = true;
  };
  process.once("SIGTERM", drain);
  process.once("SIGINT", drain);
  try {
    if (args[0] === "register") {
      const server = args[1];
      const entries = await readdir(dir);
      const reserved = ["identity.json", "claim.json", "publication.json", "result.json"];
      if (!server || reserved.some((name) => entries.includes(name)))
        throw Error("Provide server URL and unused pairing code using a new Worker directory");
      const code = await readPairCode();
      if (!code) throw Error("Provide an unused pairing code");
      const { storageReady } = await capacity(dir);
      const { id, secret } = await request(server, code);
      await store(file, { server, id, secret });
      const agents = storageReady ? await capabilities() : [];
      await request(server, secret, {
        action: "heartbeat",
        agents,
        policies: await policyReport(dir, secret, agents),
        pauseReason: storageReady ? undefined : "worker_storage_low",
      });
      return { id };
    }
    const identity = await load<Config>(file);
    const report: Report = (body) => request(identity.server, identity.secret, body);
    if (args[0] === "prune") return pruneCaches(dir, Number(args[1] ?? 30), args[2] === "--apply");
    const pending = join(dir, "result.json");
    const journal = join(dir, "publication.json");
    const receiptPath = join(dir, "claim.json");
    const recoveryPause = "worker_recovery_pending";
    const claimReceipt = () => readClaim(receiptPath, identity.id);
    async function heartbeat(reason?: string) {
      advertised.clear();
      if (!reason) {
        for (const agent of await capabilities()) advertised.set(agent, await profile(agent));
      }
      try {
        const agents = [...advertised.keys()];
        await report({ action: "heartbeat", agents, pauseReason: reason,
          policies: await policyReport(dir, identity.secret, agents) });
      } catch (error) {
        // Older receivers reject unknown reasons. Withhold capacity there too.
        if (reason !== recoveryPause || !(error instanceof Error) || error.message !== "Worker request failed 400") throw error;
        await report({ action: "heartbeat", agents: [] });
      }
      lastPauseReason = reason;
      last = Date.now();
    }
    do {
      try {
        // A full disk or a bad limit must not prevent a durable receipt from
        // reaching the server. Withhold capacity until new work can start.
        const availability = await capacity(dir).catch((error: unknown) =>
          error instanceof InvalidWorkerLimit ? error : new Error("Cannot determine Worker disk space"));
        const resourcePause = availability instanceof InvalidWorkerLimit ? "worker_invalid_limit"
          : availability instanceof Error ? "worker_storage_unknown"
          : !availability.storageReady ? "worker_storage_low" : undefined;
        let claimId: string | undefined;
        let hasResult: boolean;
        let hasPublication: boolean;
        try {
          hasResult = await hasWorkerRecord(pending);
          hasPublication = await hasWorkerRecord(journal);
          if (!hasResult && !hasPublication) claimId = await claimReceipt();
        } catch (error) {
          await heartbeat(resourcePause ?? recoveryPause);
          throw error;
        }
        const pauseReason = resourcePause ?? (hasResult || hasPublication ? recoveryPause : undefined);
        if (Date.now() - last > 20000 || pauseReason !== lastPauseReason) {
          if (resourcePause && resourcePause !== lastPauseReason && !once) console.error("Worker paused; check worker probe");
          await heartbeat(pauseReason);
        }
        if (!hasResult && hasPublication) {
          const job = await readPublication(journal);
          const state = await report({ action: "progress", id: job.id, phase: "publishing", recoverySha: job.commitSha });
          if (state.settled === true) {
            if (!matchesPublication(job, state.commitSha, state.prUrl))
              throw Error("Publication receipt mismatch; journal retained");
            // Use the normal result path so a crash cannot discard the only receipt
            // and --once cannot claim unrelated work after recovery.
            await store(pending, { id: job.id, action: "success", commitSha: state.commitSha, prUrl: state.prUrl });
          } else {
            const attempts = job.recoveryAttempts ?? 0;
            let outcome: Record<string, unknown> = {
              action: "failure",
              id: job.id,
              reason: state.cancel ? "cancelled" : job.recoveryReason === "timeout" ? "timeout" : "publish",
            };
            const waiting = job.retryAt !== undefined && job.retryAt > Date.now();
            if (waiting && !state.cancel) throw new PublicationReadError(job.retryAt);
            if (!waiting && Number.isSafeInteger(attempts) && attempts >= 0 && attempts < maxRecoveryAttempts) {
              delete job.retryAt;
              // Count before querying so another crash cannot reset the retry bound.
              job.recoveryAttempts = attempts + 1;
              await store(journal, job);
              try {
                outcome = await recoverPublication(dir, job);
              } catch (error) {
                if (
                  error instanceof PublicationReadError &&
                  !state.cancel &&
                  job.recoveryAttempts < maxRecoveryAttempts
                ) {
                  if (error.retryAt) await store(journal, { ...job, retryAt: error.retryAt });
                  throw error;
                }
              }
            }
            await store(pending, outcome);
          }
        }
        if (await hasWorkerRecord(pending)) {
          const outcome = await readResult(pending);
          await reportResult(report, outcome, dir);
          if (once) {
            // Clearing the pause is best effort after acknowledgement. A lost
            // heartbeat must not turn a settled publication into a failed one.
            if (!resourcePause) await claimReceipt().then(() => heartbeat()).catch(() => {});
            return outcome;
          }
          continue;
        }
        if (closing) break;
        if (availability instanceof Error) throw availability;
        if (pauseReason) {
          if (once) throw Error("Worker disk space below X_TINKER_MIN_FREE_BYTES");
          await sleep(4000);
          continue;
        }
        // Recheck file metadata on each poll without running CLI login probes every four seconds.
        const agents: Agent[] = [];
        for (const [agent, fingerprint] of advertised) {
          if ((await profile(agent).catch(() => null)) !== fingerprint) continue;
          if (
            agent !== "codex" &&
            (await load<{ fingerprint: string }>(receipt(agent)).then(
              (r) => r.fingerprint,
              () => null,
            )) !== fingerprint
          )
            continue;
          agents.push(agent);
        }
        // Keep the same request across transport errors and process restarts.
        // The worker directory lock covers the journal and the entire execution.
        if (!claimId) {
          claimId = randomUUID();
          await store(receiptPath, { workerId: identity.id, claimId });
        }
        const { job, consumed } = await report({ action: "claim", agents, claimId });
        // Empty polls reuse the nonce. A returned job owns the journal until
        // it either finishes read-only checks or records a durable failure.
        if (consumed === true) await rm(receiptPath);
        if (job) {
          const outcome = await execute(job, report, dir, claimId);
          if (once) return outcome;
        }
      } catch (err) {
        if (once || err instanceof InvalidWorkerLimit) throw err;
        if (!(err instanceof PublicationReadError && err.retryAt)) {
          if (String(err).includes("401")) throw err;
          console.error("Worker temporarily unavailable, retrying");
        }
      }
      if (!once && !closing) await sleep(4000);
    } while (!once && !closing);
  } finally {
    process.off("SIGTERM", drain);
    process.off("SIGINT", drain);
    try {
      await rm(lock, { force: true });
    } finally {
      await handle.close();
    }
  }
}
