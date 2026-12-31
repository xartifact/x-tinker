import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { loadConfig } from "@xartifact/x-tinker-shared";

const host = z.string().regex(/^[a-z0-9][a-z0-9.-]*(?::[0-9]{1,5})?$/);
const provider = z.enum(["github", "gitlab", "gitea"]);
type Provider = z.infer<typeof provider>;
const alias = z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/);
const source = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("gh") }),
  z.object({
    kind: z.literal("managed"),
    token: z
      .string()
      .trim()
      .min(1)
      .max(8192)
      .regex(/^[!-~]+$/)
      .optional(),
  }),
  z.object({ kind: z.literal("env"), alias }),
  z.object({ kind: z.literal("file"), alias }),
]);
const revision = z.number().int().nonnegative().safe();
const repositoryId = z.string().regex(/^[1-9][0-9]*$/);
export const saveInput = z.object({
  id: z.string().uuid().optional(),
  name: z.string().trim().min(1).max(80),
  host,
  source,
  namespace: z
    .string()
    .trim()
    .max(255)
    .regex(/^[\w.-]+(?:\/[\w.-]+)*$/)
    .refine((s) => !s.split("/").some((x) => x === "." || x === ".."))
    .optional(),
  revision: revision.optional(),
  confirmRestore: z.string().uuid().optional(),
  projects: z.array(z.object({
    projectId: z.string().min(1),
    path: z.string().min(1),
    repositoryId: repositoryId.optional(),
  })).max(200),
  expiresAt: z.string().datetime().nullable(),
});
export const idInput = z.object({ id: z.string().uuid() });
export const revokeInput = idInput.extend({ revision });
const useInput = idInput.extend({ revision: revision.optional() });
export const checkInput = useInput.extend({
  projectId: z.string().min(1).optional(),
});
type Input = z.infer<typeof saveInput>;
type CheckResult = { time: string; status: string };
type Entry = Omit<Input, "id" | "projects" | "source" | "confirmRestore"> & {
  restoreId?: string;
  id: string;
  provider: Provider;
  source: Exclude<Input["source"], { kind: "managed" }> | { kind: "managed" };
  sealed?: string;
  grants: { projectId: string; path: string; repositoryId?: string; lastCheck?: CheckResult; recheck?: "identity" | "account" }[];
  accountCheck?: CheckResult;
  accountId?: number;
  last?: { time: string; projectId?: string; status: string };
};
type Audit = {
  repositoryId?: string;
  revision?: number;
  time: string;
  name: string;
  id: string;
  action: string;
  projectId?: string;
};
type Store = { entries: Entry[]; audit: Audit[] };
type StoredCredentials = Store & { suspended?: Entry[] };

// Older receivers only consult entries. Keep unconfirmed grants out of that list
// even if a rollback starts a receiver that predates the restore check.
function encodeStore(store: Store): StoredCredentials {
  const suspended = store.entries.filter((entry) => entry.restoreId);
  const entries = store.entries.filter((entry) => !entry.restoreId);
  return { ...store, entries, suspended: suspended.length ? suspended : undefined };
}
const root = () => process.env.CONFIG_ROOT ?? process.cwd();
function conflict(): never {
  throw new TRPCError({
    code: "CONFLICT",
    message: "Credential or repository changed",
  });
}
function fail(): never {
  throw new TRPCError({
    code: "BAD_REQUEST",
    message: "Credential operation unavailable",
  });
}
function targets(): Record<string, Provider> {
  const configured = z
    .record(host, provider)
    .parse(JSON.parse(process.env.X_TINKER_GIT_HOSTS?.trim() || "{}"));
  return { ...configured, "github.com": "github" as const };
}
// A mounted master key is pinned on first successful use. Hot-reloading it
// could silently encrypt different entries in the same store under different keys.
let mounted: { path: string; key: Buffer } | undefined;
async function key() {
  const value = process.env.X_TINKER_CREDENTIAL_KEY ?? "";
  const path = process.env.X_TINKER_CREDENTIAL_KEY_FILE;
  if (!path) return /^[0-9a-f]{64}$/i.test(value) ? Buffer.from(value, "hex") : null;
  if (value || !isAbsolute(path)) return null;
  if (mounted?.path === path) return mounted.key;
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size < 64 || info.size > 66) return null;
    const hex = (await readFile(path, "utf8")).replace(/\r?\n$/, "");
    if (!/^[0-9a-f]{64}$/i.test(hex)) return null;
    mounted = { path, key: Buffer.from(hex, "hex") };
    return mounted.key;
  } catch {
    return null;
  }
}
function seal(entry: Entry, token: string, master: Buffer) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", master, iv);
  cipher.setAAD(Buffer.from(JSON.stringify([entry.id, entry.host, entry.provider])));
  return Buffer.concat([iv, cipher.update(token, "utf8"), cipher.final(), cipher.getAuthTag()]).toString(
    "base64",
  );
}
function openManaged(entry: Entry, master: Buffer, verifyOnly = false) {
  const data = Buffer.from(entry.sealed ?? fail(), "base64");
  if (data.length < 29) fail();
  const cipher = createDecipheriv("aes-256-gcm", master, data.subarray(0, 12));
  cipher.setAAD(Buffer.from(JSON.stringify([entry.id, entry.host, entry.provider])));
  cipher.setAuthTag(data.subarray(-16));
  const bytes = cipher.update(data.subarray(12, -16));
  try {
    const final = cipher.final();
    return verifyOnly ? "" : bytes.toString("utf8") + final.toString("utf8");
  } finally {
    bytes.fill(0);
  }
}

// Older stores have no separate key identifier. Check every managed entry
// locally so a partially migrated store cannot accept more mixed-key writes.
function canOpenManaged(store: Store, master: Buffer) {
  try {
    for (const entry of store.entries) {
      if (entry.source.kind === "managed") openManaged(entry, master, true);
    }
    return true;
  } catch {
    return false;
  }
}

async function resolve(entry: Entry) {
  const s = entry.source;
  if (s.kind === "gh") {
    if (entry.host !== "github.com") fail();
    const result = await promisify(execFile)("gh", ["auth", "token", "--hostname", "github.com"], {
      timeout: 4000,
      maxBuffer: 16384,
    });
    return result.stdout.trim();
  }
  if (s.kind === "managed") return openManaged(entry, (await key()) ?? fail());
  // Operators bind every external secret to one API host. Clients cannot specify arbitrary paths or env keys.
  const name = alias.parse(s.alias);
  const prefix = "X_TINKER_GIT_" + name;
  if (process.env[prefix + "_HOST"] !== entry.host) fail();
  if (s.kind === "env") return process.env[prefix + "_TOKEN"]?.trim() ?? fail();
  return (await readFile(process.env[prefix + "_FILE"] ?? fail(), "utf8")).trim();
}

export function repoPath(remote: string, domain: string) {
  const scp = /^git@([\w.-]+):(.+)$/.exec(remote);
  try {
    const text = scp ? `ssh://git@${scp[1]}/${scp[2]}` : remote;
    if (/[\\?#%\s]/.test(text) || /\/\.{1,2}(\/|$)/.test(text)) return null;
    const url = new URL(text);
    if (
      !["https:", "ssh:", "http:"].includes(url.protocol) ||
      url.password ||
      url.host !== domain ||
      (url.username && !(url.protocol === "ssh:" && url.username === "git"))
    )
      return null;
    const path = url.pathname
      .slice(1)
      .replace(/\/$/, "")
      .replace(/\.git$/i, "");
    return /^[\w.-]+(?:\/[\w.-]+)+$/.test(path) && path.split("/").every((x) => x !== "." && x !== "..")
      ? path
      : null;
  } catch {
    return null;
  }
}
async function projectsFor(domain: string) {
  const projects = (await loadConfig(root())).projects;
  return projects.flatMap((p) => {
    const path = repoPath(p.repo.remote, domain);
    const selected = p.repo.selectedRepository;
    if (selected && selected.provider !== targets()[domain]) return [];
    return path ? [{ projectId: p.id, path, name: p.name, repositoryId: selected?.repositoryId }] : [];
  });
}

// Serialize writes, including the check and its audit record, within the single server process.
let pending = Promise.resolve();
function transaction<T>(fn: (store: Store) => Promise<T>, write = true): Promise<T> {
  const work = pending
    .then(async () => {
      const dir = join(root(), ".x-tinker"),
        path = join(dir, "credentials.json");
      let stored: StoredCredentials;
      try {
        stored = JSON.parse(await readFile(path, "utf8"));
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
        stored = { entries: [], audit: [] };
      }
      const { suspended = [], ...store } = stored;
      if (!Array.isArray(suspended) || suspended.some((entry) => !entry.restoreId)) fail();
      // Migrate snapshots prepared by the first version of the restore guard.
      const migrate = store.entries.some((entry) => entry.restoreId);
      store.entries.push(...suspended);
      if (new Set(store.entries.map((entry) => entry.id)).size !== store.entries.length) fail();
      // Earlier snapshots only kept the most recent check across all scopes.
      for (const entry of store.entries) {
        if (!entry.last || entry.restoreId) continue;
        const { time, status, projectId } = entry.last;
        if (!projectId) entry.accountCheck ??= { time, status };
        else {
          const grant = entry.grants.find(g => g.projectId === projectId);
          if (grant) grant.lastCheck ??= { time, status };
        }
      }
      const result = await fn(store);
      if (write || migrate) {
        await mkdir(dir, { recursive: true, mode: 0o700 });
        const tmp = path + "." + randomUUID();
        await writeFile(tmp, JSON.stringify(encodeStore(store)), {
          mode: 0o600,
          flag: "wx",
        });
        await rename(tmp, path);
      }
      return result;
    })
    .catch((error) => {
      if (error instanceof TRPCError && error.code === "CONFLICT") throw error;
      return fail();
    });
  pending = work.then(
    () => {},
    () => {},
  );
  return work;
}
function record(store: Store, e: Entry, action: string, projectId?: string) {
  const time = new Date().toISOString();
  store.audit.unshift({
    time,
    revision: e.revision ?? 0,
    name: e.name,
    id: e.id,
    action,
    projectId,
    repositoryId: e.grants.find((g) => g.projectId === projectId)?.repositoryId,
  });
  store.audit.length = Math.min(500, store.audit.length);
  return time;
}
const expiryWarningMs = 7 * 86400000;

function expiryState(expiresAt: string | null | undefined, now: number): "expired" | "soon" | null {
  if (!expiresAt) return null;
  const remaining = Date.parse(expiresAt) - now;
  return remaining <= 0 ? "expired" : remaining <= expiryWarningMs ? "soon" : null;
}

// Called offline only against the freshly extracted configuration volume.
export function suspendRestoredCredentials() {
  return transaction(async (store) => {
    for (const entry of store.entries) {
      entry.restoreId = randomUUID();
      entry.revision = (entry.revision ?? 0) + 1;
      delete entry.last;
      delete entry.accountCheck;
      delete entry.accountId;
      for (const grant of entry.grants) {
        delete grant.lastCheck;
        delete grant.recheck;
      }
      record(store, entry, "restore_pending");
    }
    return store.entries.length;
  });
}

export function inventory() {
  return transaction(async (store) => {
    const hosts = await Promise.all(
      Object.entries(targets()).map(async ([host, provider]) => ({
        host,
        provider,
        projects: await projectsFor(host),
      })),
    );
    const master = await key();
    const managedKeyMismatch = !!master && !canOpenManaged(store, master);
    const now = Date.now();
    const entries = store.entries.map(
      ({ id, name, host, provider, source, namespace, expiresAt, grants, last, accountCheck, revision, restoreId }) => ({
        restoreId,
        revision: revision ?? 0,
        id,
        name,
        host,
        provider,
        source,
        expiresAt,
        expiry: expiryState(expiresAt, now),
        last,
        accountCheck,
        namespace,
        projects: grants.map((g) => ({
          ...g,
          valid: !!hosts
            .find((h) => h.host === host && h.provider === provider)
            ?.projects.some((p) => p.projectId === g.projectId && p.path === g.path && (!p.repositoryId || p.repositoryId === g.repositoryId)),
        })),
      }),
    );
    const references = Object.keys(process.env).flatMap((k) => {
      const m = /^X_TINKER_GIT_([A-Z][A-Z0-9_]{0,63})_(FILE|TOKEN)$/.exec(k);
      if (!m) return [];
      const domain = process.env["X_TINKER_GIT_" + m[1] + "_HOST"];
      return domain
        ? [
            {
              host: domain,
              alias: m[1],
              kind: m[2] === "FILE" ? ("file" as const) : ("env" as const),
            },
          ]
        : [];
    });
    // Send a relative delay so a skewed client clock cannot change the warning window.
    let nextExpiryCheckMs: number | null = null;
    for (const { expiresAt, expiry } of entries) {
      if (!expiresAt || expiry === "expired") continue;
      const delay = Date.parse(expiresAt) - now - (expiry === "soon" ? 0 : expiryWarningMs);
      if (delay > 0) nextExpiryCheckMs = Math.min(nextExpiryCheckMs ?? delay, delay);
    }
    return { entries, nextExpiryCheckMs, hosts, managed: !!master && !managedKeyMismatch, managedKeyMismatch, references, audit: store.audit };
  }, false);
}
export function save(input: Input) {
  return transaction(async (store) => {
    const old = store.entries.find((e) => e.id === input.id);
    if (input.id && (!old || input.revision !== (old.revision ?? 0))) conflict();
    if (input.confirmRestore !== old?.restoreId) conflict();
    const providers = targets();
    if (
      !Object.hasOwn(providers, input.host) ||
      (old && (old.host !== input.host || old.provider !== providers[input.host]))
    )
      fail();
    const choices = await projectsFor(input.host);
    const grants = input.projects.map(({ projectId, path, repositoryId }) => {
      const choice = choices.find((p) => p.projectId === projectId && p.path === path);
      if (!choice || choice.repositoryId !== repositoryId) conflict();
      // Never accept a repository ID from the editor or reset it on token rotation.
      const prior = old?.grants.find((g) => g.projectId === projectId && g.path === path);
      if (prior?.repositoryId && choice.repositoryId && prior.repositoryId !== choice.repositoryId) conflict();
      return { projectId, path, repositoryId: choice.repositoryId ?? prior?.repositoryId };
    });
    if (new Set(grants.map((g) => g.projectId)).size !== grants.length) fail();
    const s = input.source;
    const e: Entry = {
      id: old?.id ?? randomUUID(),
      revision: (old?.revision ?? 0) + 1,
      name: input.name,
      host: input.host,
      provider: providers[input.host],
      namespace: input.namespace,
      expiresAt: input.expiresAt,
      source: s.kind === "managed" ? { kind: "managed" } : s,
      grants,
    };
    if (s.kind === "managed") {
      if (s.token) {
        const master = (await key()) ?? fail();
        if (!canOpenManaged(store, master)) fail();
        e.sealed = seal(e, s.token, master);
      } else e.sealed = old?.sealed ?? fail();
    }
    if (e.namespace && (e.provider === "github" || (e.provider === "gitea" && e.namespace.includes("/"))))
      fail();
    if (s.kind === "gh" && input.host !== "github.com") fail();
    if (s.kind === "file" || s.kind === "env") {
      const prefix = "X_TINKER_GIT_" + s.alias;
      if (
        process.env[prefix + "_HOST"] !== input.host ||
        !process.env[prefix + (s.kind === "file" ? "_FILE" : "_TOKEN")]
      )
        fail();
    }
    store.entries = [e, ...store.entries.filter((x) => x.id !== e.id)];
    if (old?.restoreId) record(store, e, "restore_confirmed");
    record(store, e, !old ? "created" : s.kind === "managed" && s.token ? "rotated" : "updated");
    return { id: e.id, revision: e.revision };
  });
}
export function revoke({ id, revision }: z.infer<typeof revokeInput>) {
  return transaction(async (store) => {
    const item = store.entries.find((e) => e.id === id);
    if (!item || (item.revision ?? 0) !== revision) conflict();
    store.entries = store.entries.filter((e) => e.id !== id);
    record(store, item, "revoked");
    return { id };
  });
}

export async function detectGithub() {
  try {
    await promisify(execFile)("gh", ["auth", "status", "--hostname", "github.com", "--active"], {
      timeout: 6000,
      maxBuffer: 16384,
    });
    return { available: true };
  } catch {
    return { available: false };
  }
}

function credentialBlocker(entry: Entry) {
  if (entry.restoreId) return "restore_pending";
  if (expiryState(entry.expiresAt, Date.now()) === "expired") return "expired";
  if (targets()[entry.host] !== entry.provider) return "blocked";
  return null;
}

// Project configuration can change independently of the serialized credential store.
async function checkScope(entry: Entry, projectId?: string) {
  if (projectId) {
    const grant = entry.grants.find((g) => g.projectId === projectId);
    if (!grant || !(await projectsFor(entry.host)).some((p) => p.projectId === projectId && p.path === grant.path && (!p.repositoryId || p.repositoryId === grant.repositoryId)))
      return "blocked";
  }
  return credentialBlocker(entry);
}

const accountResponse = z.object({ id: z.number().int().positive().safe() });
const membership = z.object({ access_level: z.number().int().nonnegative().safe() }).nullish();
const gitlabProject = accountResponse.extend({
  path_with_namespace: z.string().min(1),
  permissions: z.object({ project_access: membership, group_access: membership }).nullish(),
});
const repositoryResponse = accountResponse.extend({
  full_name: z.string().min(1),
  permissions: z.object({ push: z.boolean().optional(), pull: z.boolean().optional() }).nullish(),
});

async function probe(e: Entry, projectId: string | undefined, onIdentity: (id: number) => void) {
  const path = e.grants.find((g) => g.projectId === projectId)?.path;
  let token: string;
  try {
    token = await resolve(e);
  } catch {
    return "missing";
  }
  if (!token || !/^\S+$/.test(token)) return "missing";
  const gitlab = e.provider === "gitlab";
  const origin =
    e.host === "github.com"
      ? "https://api.github.com"
      : `https://${e.host}` + (gitlab ? "/api/v4" : e.provider === "gitea" ? "/api/v1" : "/api/v3");
  const headers: Record<string, string> = gitlab
    ? { "PRIVATE-TOKEN": token }
    : {
        Authorization: (e.provider === "github" ? "Bearer " : "token ") + token,
      };
  const request = (endpoint: string) =>
    fetch(origin + endpoint, {
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
  try {
    const beforeUser = await checkScope(e, projectId);
    if (beforeUser) return beforeUser;
    const user = await request("/user");
    if (!user.ok) return user.status === 401 ? "invalid" : user.status === 403 ? "denied" : "unavailable";
    onIdentity(accountResponse.parse(await user.json()).id);
    if (!path) return "connected";
    const beforeRepo = await checkScope(e, projectId);
    if (beforeRepo) return beforeRepo;
    const response = await request(gitlab ? "/projects/" + encodeURIComponent(path) : "/repos/" + path);
    if (response.status === 401) return "invalid";
    if (!response.ok) return [403, 404].includes(response.status) ? "denied" : "unavailable";
    const payload: unknown = await response.json();
    if (gitlab) {
      const body = gitlabProject.parse(payload);
      if (body.path_with_namespace.toLowerCase() !== path.toLowerCase()) return "denied";
      // Report membership only. Token scopes and branch protection can still limit writes.
      const roles: Record<number, string> = {
        10: "guest",
        15: "planner",
        20: "reporter",
        30: "developer",
        40: "maintainer",
        50: "owner",
        60: "admin",
      };
      const memberships = [body.permissions?.project_access, body.permissions?.group_access];
      const levels = memberships
        .map((role) => role?.access_level)
        .filter((n): n is number => typeof n === "number" && Object.hasOwn(roles, n));
      return {
        repositoryId: String(body.id),
        status: levels.length ? "gitlab_" + roles[Math.max(...levels)] : "visible",
      };
    }
    const body = repositoryResponse.parse(payload);
    if (body.full_name.toLowerCase() !== path.toLowerCase()) return "denied";
    return {
      repositoryId: String(body.id),
      status: body.permissions?.push ? "push" : body.permissions?.pull ? "pull" : "visible",
    };
  } catch {
    return "unavailable";
  }
}
// Older clients omit revision. The UI pins reads to the same version as the displayed grants.
function currentEntry(store: Store, id: string, expected?: number) {
  const entry = store.entries.find((e) => e.id === id);
  if (expected !== undefined && (!entry || (entry.revision ?? 0) !== expected)) conflict();
  return entry ?? fail();
}

export function check({ id, projectId, revision }: z.infer<typeof checkInput>) {
  return transaction(async (store) => {
    const entry = currentEntry(store, id, revision);
    let status: string | null = await checkScope(entry, projectId);
    let accountId: number | undefined;
    if (!status) {
      const result = await probe(entry, projectId, id => { accountId = id; });
      const blocker = await checkScope(entry, projectId);
      if (blocker) status = blocker;
      else if (typeof result === "string") status = result;
      else {
        // Pin only after both the response and the final project scope check pass.
        const grant = entry.grants.find((g) => g.projectId === projectId)!;
        grant.repositoryId ??= result.repositoryId;
        status = grant.repositoryId === result.repositoryId ? result.status : "repository_changed";
      }
    }
    const result = { time: record(store, entry, status, projectId), status };
    entry.last = { ...result, projectId };
    // A failed /user request affects every grant. A repository 403 affects only that repository.
    // An external credential can switch accounts without changing the configured revision.
    const accountFailed = status === "invalid" ||
      (accountId === undefined && ["missing", "denied", "unavailable"].includes(status));
    if (accountFailed || (accountId !== undefined && accountId !== entry.accountId)) {
      for (const grant of entry.grants) {
        if (grant.lastCheck) grant.recheck = accountFailed ? "account" : "identity";
        delete grant.lastCheck;
      }
    }
    if (accountFailed) entry.accountCheck = result;
    else if (accountId !== undefined) {
      entry.accountId = accountId;
      entry.accountCheck = { time: result.time, status: "connected" };
    } else if (!projectId) entry.accountCheck = result;
    if (projectId) {
      const grant = entry.grants.find(g => g.projectId === projectId);
      if (grant) {
        grant.lastCheck = result;
        delete grant.recheck;
      }
    }
    return { status };
  });
}

export const browseInput = useInput.extend({
  page: z.number().int().min(1).max(10000).default(1),
});
export function repositories({ id, page, revision }: z.infer<typeof browseInput>) {
  return transaction(async (store) => {
    const entry = currentEntry(store, id, revision);
    const namespace = entry.namespace;
    const empty = { items: [], nextPage: null };
    const denied = (status: string) => {
      record(store, entry, status);
      return { ...empty, status };
    };
    if (!namespace || entry.provider === "github") return denied("blocked");
    const initial = credentialBlocker(entry);
    if (initial) return denied(initial);
    const token = await resolve(entry).catch(() => null);
    const beforeList = credentialBlocker(entry);
    if (beforeList) return denied(beforeList);
    if (!token || !/^\S+$/.test(token)) return denied("missing");
    const lab = entry.provider === "gitlab";
    const origin = "https://" + entry.host;
    const endpoint = lab
      ? "/api/v4/projects?membership=true&simple=true&per_page=50"
      : "/api/v1/user/repos?limit=50";
    try {
      const headers: Record<string, string> = lab
        ? { "PRIVATE-TOKEN": token }
        : { Authorization: "token " + token };
      const response = await fetch(origin + endpoint + "&page=" + page, {
        headers,
        redirect: "error",
        signal: AbortSignal.timeout(6000),
      });
      if (!response.ok)
        return denied(
          response.status === 401 ? "invalid" : response.status === 403 ? "denied" : "unavailable",
        );
      const rows: unknown = await response.json();
      if (!Array.isArray(rows)) return denied("unavailable");
      const items = rows.flatMap((row) => {
        const path = lab ? row?.path_with_namespace : row?.full_name;
        if (
          typeof path !== "string" ||
          !path.startsWith(namespace + "/") ||
          row.archived ||
          !Number.isSafeInteger(row.id) ||
          row.id < 1
        )
          return [];
        const remote = origin + "/" + path + ".git";
        if (repoPath(remote, entry.host) !== path) return [];
        return [{ repositoryId: String(row.id), path, remote }];
      });
      const more =
        lab && response.headers.has("x-next-page")
          ? !!response.headers.get("x-next-page")
          : /rel="?next"?/.test(response.headers.get("link") ?? "") || rows.length === 50;
      const afterList = credentialBlocker(entry);
      if (afterList) return denied(afterList);
      record(store, entry, "browsed");
      return {
        status: "browsed",
        items,
        nextPage: more && page < 10000 ? page + 1 : null,
      };
    } catch {
      return denied("unavailable");
    }
  });
}

export const selectionInput = browseInput.extend({
  revision,
  repositoryId,
});

// Repeat the authorized listing, never request a URL supplied by the picker.
export async function verifySelection(input: z.infer<typeof selectionInput>, remote: string) {
  try {
    const list = await repositories(input);
    if (list.items.some((row) => row.repositoryId === input.repositoryId && row.remote === remote)) {
      const provider = targets()[new URL(remote).host];
      if (provider === "gitea" || provider === "gitlab") return { provider, repositoryId: input.repositoryId };
    }
  } catch (error) {
    if (!(error instanceof TRPCError && error.code === "CONFLICT")) throw error;
  }
  throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Select the repository again." });
}

// A sync may only use a checked project grant. Browsing a namespace is insufficient.
function syncGrant(e: Entry, projectId: string) {
  const grant = e.grants.find(g => g.projectId === projectId);
  if (!credentialBlocker(e) && e.accountId && grant?.repositoryId && !grant.recheck &&
      /^(visible|pull|push|gitlab_\w+)$/.test(grant.lastCheck?.status ?? "")) return grant;
}

export function syncOptions(projectId: string) {
  return transaction(async store => {
    const options = [];
    for (const entry of store.entries) {
      const grant = syncGrant(entry, projectId);
      if (grant && !await checkScope(entry, projectId))
        options.push({ id: entry.id, revision: entry.revision ?? 0, name: entry.name, host: entry.host, accountId: entry.accountId!, repositoryId: grant.repositoryId! });
    }
    return options;
  }, false);
}

export function syncAccess(input: { id: string; revision: number; projectId: string }) {
  return transaction(async store => {
    const entry = currentEntry(store, input.id, input.revision);
    const grant = syncGrant(entry, input.projectId);
    if (!grant || await checkScope(entry, input.projectId)) return fail();
    const token = await resolve(entry).catch(() => "");
    if (!token || !/^\S+$/.test(token)) return fail();
    return { host: entry.host, provider: entry.provider, accountId: entry.accountId!,
      token, path: grant.path, repositoryId: grant.repositoryId! };
  }, false);
}
