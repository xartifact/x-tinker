import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { AppConfig, CiFixPolicy, DispatchHarness, ProjectConfig, RepoConfig } from "./types.js";
import { ciFixPolicies, dispatchHarnesses } from "./types.js";
import { DEFAULT_APP_CONFIG } from "./types.js";

const CONFIG_DIR = ".x-tinker";
const CONFIG_FILE = "config.json";

function getConfigPath(rootDir: string): string {
  return resolve(rootDir, CONFIG_DIR, CONFIG_FILE);
}

function getConfigDir(rootDir: string): string {
  return resolve(rootDir, CONFIG_DIR);
}

/**
 * Whether the operator has saved a config file to disk.
 */
export async function configExists(rootDir: string): Promise<boolean> {
  return existsSync(getConfigPath(rootDir));
}

/**
 * Legacy single-project configs ({ agent, llm, repo, server }) are migrated
 * on load into the multi-project shape: repo becomes projects[0] with id
 * "default". The deprecated top-level repo field is dropped from the result,
 * so the next saveConfig() writes the new format only.
 */
function migrateLegacyConfig(parsed: Record<string, unknown>): ProjectConfig[] | null {
  if (Array.isArray(parsed.projects)) return null; // already multi-project
  const legacyRepo = parsed.repo as Partial<RepoConfig> | undefined;
  if (!legacyRepo) return null; // fresh config — use defaults

  return [
    {
      id: "default",
      name: "Default Project",
      repo: { ...DEFAULT_APP_CONFIG.projects[0].repo, ...legacyRepo },
      verifyCommand: "",
      ciFix: "off",
    },
  ];
}

function normalizeCiFix(value: CiFixPolicy | undefined): CiFixPolicy {
  return value && ciFixPolicies.includes(value) ? value : "off";
}

/**
 * Optional dispatch fields stay optional: a blank value is omitted rather than
 * stored as an empty string, so `draft_pr` can tell "not configured" from
 * "configured as empty" and refuse with a specific reason.
 */
export function normalizeProject(p: Partial<ProjectConfig>): ProjectConfig {
  const project: ProjectConfig = {
    id: p.id ?? "default",
    name: p.name ?? p.id ?? "Unnamed Project",
    repo: { ...DEFAULT_APP_CONFIG.projects[0].repo, ...p.repo },
    verifyCommand: p.verifyCommand ?? "",
    ciFix: normalizeCiFix(p.ciFix),
  };
  if (p.namespaceId) project.namespaceId = p.namespaceId;
  if(p.issueRule?.authorId&&p.issueRule.label)project.issueRule={authorId:p.issueRule.authorId,label:p.issueRule.label};
  if(p.worker?.id && dispatchHarnesses.includes(p.worker.agent))project.worker={id:p.worker.id,agent:p.worker.agent};
  if (p.repairConnection) project.repairConnection = p.repairConnection;
  if (p.arbiterNodeId) project.arbiterNodeId = p.arbiterNodeId;
  if (p.executionMode) project.executionMode = p.executionMode;
  const arbiterUrl = p.arbiterUrl?.trim();
  const runRoot = p.runRoot?.trim();
  const xcartProductId = p.xcartProductId?.trim();
  const harness: DispatchHarness | undefined =
    p.harness && dispatchHarnesses.includes(p.harness) ? p.harness : undefined;
  if (arbiterUrl) project.arbiterUrl = arbiterUrl;
  if (runRoot) project.runRoot = runRoot;
  if (harness) project.harness = harness;
  if (xcartProductId) project.xcartProductId = xcartProductId;
  return project;
}

export async function loadConfig(rootDir: string): Promise<AppConfig> {
  const configPath = getConfigPath(rootDir);
  let raw: string;
  try {
    raw = await readFile(configPath, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return structuredClone(DEFAULT_APP_CONFIG);
    }
    throw error;
  }

  const parsed = JSON.parse(raw) as Record<string, unknown>;
  const migrated = migrateLegacyConfig(parsed);
  const rawProjects = migrated ?? (parsed.projects as Partial<ProjectConfig>[] | undefined);

  return {
    ...(Array.isArray(parsed.namespaces) ? { namespaces: parsed.namespaces } : {}),
    projects: rawProjects ? rawProjects.map(normalizeProject) : structuredClone(DEFAULT_APP_CONFIG.projects),
    server: { ...DEFAULT_APP_CONFIG.server, ...(parsed.server as object) },
  };
}

export async function saveConfig(rootDir: string, config: AppConfig): Promise<void> {
  const dir = getConfigDir(rootDir);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const { projects, server } = config;
  const temporary = resolve(dir, `config-${crypto.randomUUID()}.tmp`);
  try {
    await writeFile(temporary, JSON.stringify({ projects: projects.map(normalizeProject), server, namespaces: config.namespaces }, null, 2), {
      mode: 0o600,
      flag: "wx",
    });
    await rename(temporary, getConfigPath(rootDir));
  } finally {
    await rm(temporary, { force: true });
  }
}

let pendingWrite = Promise.resolve();

// Serialize short, scope-sensitive database operations with configuration writes.
// Callbacks must not queue another config operation or wait for a remote executor.
export function withConfigSnapshot<T>(rootDir: string, read: (config: AppConfig) => Promise<T>): Promise<T> {
  const operation = pendingWrite.then(async () => read(await loadConfig(rootDir)));
  pendingWrite = operation.then(() => undefined, () => undefined);
  return operation;
}

export function updateConfig<T>(rootDir: string, update: (config: AppConfig) => T): Promise<T> {
  return withConfigSnapshot(rootDir, async (config) => {
    const result = update(config);
    await saveConfig(rootDir, config);
    return result;
  });
}

/**
 * Strictly look up a project config by the projectId reported in an ErrorEvent.
 * Returns undefined for unknown projectIds.
 */
export function findProject(config: AppConfig, projectId: string): ProjectConfig | undefined {
  return config.projects.find((p) => p.id === projectId);
}

/** The first project with id "default", or the first configured project. */
export function defaultProject(config: AppConfig): ProjectConfig | undefined {
  return config.projects.find((p) => p.id === "default") ?? config.projects[0];
}

/** Resolve execution only at dispatch time. Project reads always return raw bindings. */
export function dispatchProject(config: AppConfig, id: string): ProjectConfig | undefined {
  const project = findProject(config, id);
  if (!project || !project.executionMode || project.executionMode === "custom") return project;
  const { arbiterUrl, runRoot, harness, ...base } = project;
  return project.executionMode === "shared" && config.server.execution
    ? { ...base, ...config.server.execution }
    : base;
}
