import { cartTargets, importCartTask, importTaskInput } from "../work-items/cart-connect.js";
import { repairConnection } from "../dispatch/connect.js";
import * as manual from "../repository-events/sync.js";
import { isDeepStrictEqual } from "node:util";
import * as native from "../dispatch/worker.js";
import * as credentials from "../credentials/index.js";
import { getDb, events, repositoryEvents, workItems, workerRuns } from "@xartifact/x-tinker-db";
import { count, eq } from "drizzle-orm";
import { createRepair, findRepair } from "../runtime-events/repair.js";
import { retention } from "../retention.js";
import { portSchema } from "../port.js";
import { initTRPC, TRPCError } from "@trpc/server";
import { z } from "zod";
import type { AppConfig, ProjectConfig } from "@xartifact/x-tinker-shared";
import { ciFixPolicies, dispatchHarnesses, dispatchProject, findProject, loadConfig, normalizeProject, withConfigSnapshot, repositoryEventKinds, updateConfig, workItemSources, workItemStatuses } from "@xartifact/x-tinker-shared";
import { listEventsWithFixes, getEvent } from "../runtime-events/store.js";
import { getRepositoryEvent, listRepositoryEvents, listWebhookConnections } from "../repository-events/store.js";
import { historyPage, listHistory, bindXCartTask, decideWorkItem, getWorkItem, listWorkItems, recordDispatchBlocker } from "../work-items/store.js";
import { arbiterReadiness, invalidArbiterOrigin, validArbiterOrigin, dispatchBlocker, dispatchCallbackUrl, dispatchWorkItem } from "../dispatch/index.js";

const t = initTRPC.create();

const configRoot = () => process.env.CONFIG_ROOT ?? process.cwd();

const namespaceId = z.string().min(1).max(80);
const namespaceScope = z.object({ namespaceId: namespaceId.optional() });
const namespaceName = z.string().trim().min(1).max(48).regex(/^[^\p{Cc}\p{Cf}]+$/u);
function validateNamespace(config: AppConfig, id: string) {
  if (id !== "default" && !config.namespaces?.some(space => space.id === id))
    throw new TRPCError({ code: "NOT_FOUND", message: "Unknown namespace" });
}
async function projectIds(id?: string) {
  if (!id) return undefined;
  return namespaceProjects(await loadConfig(configRoot()), id);
}
function namespaceProjects(config: AppConfig, id: string) {
  validateNamespace(config, id);
  return config.projects.filter(p => (p.namespaceId ?? "default") === id).map(p => p.id);
}
function checkName(config: AppConfig, name: string, except?: string) {
  const key = name.normalize("NFKC").toLowerCase();
  if (["default", "默认", "全部", "all", "全部项目", "all projects"].includes(key) ||
      config.namespaces?.some(n => n.id !== except && n.name.normalize("NFKC").toLowerCase() === key))
    throw new TRPCError({ code: "CONFLICT", message: "Namespace name already exists" });
}
const namespaces = t.router({
  list: t.procedure.query(async () => {
    const config = await loadConfig(configRoot());
    return { spaces: config.namespaces ?? [], projects: config.projects.map(p => ({
      id: p.id, name: p.name, namespaceId: p.namespaceId ?? "default",
    })) };
  }),
  create: t.procedure.input(z.object({ name: namespaceName })).mutation(({ input }) =>
    updateConfig(configRoot(), config => {
      checkName(config, input.name);
      const space = { id: crypto.randomUUID(), name: input.name };
      (config.namespaces ??= []).push(space);
      return space;
    })),
  edit: t.procedure.input(z.object({ id: namespaceId, expectedName: namespaceName, name: namespaceName.nullable() }))
    .mutation(({ input }) => updateConfig(configRoot(), config => {
      const space = config.namespaces?.find(n => n.id === input.id);
      if (!space || space.name !== input.expectedName) throw new TRPCError({ code: "CONFLICT" });
      if (input.name === null) {
        if (config.projects.some(p => p.namespaceId === space.id)) throw new TRPCError({ code: "PRECONDITION_FAILED" });
        config.namespaces = config.namespaces!.filter(n => n.id !== space.id);
      } else {
        checkName(config, input.name, space.id);
        space.name = input.name;
      }
      return { ok: true };
    })),
  move: t.procedure.input(z.object({ to: namespaceId, from: namespaceId, ids: z.array(z.string().min(1)).min(1).max(500) }))
    .mutation(({ input }) => updateConfig(configRoot(), config => {
      validateNamespace(config, input.to);
      const selected = config.projects.filter(p => input.ids.includes(p.id));
      if (selected.length !== input.ids.length || selected.some(p => (p.namespaceId ?? "default") !== input.from))
        throw new TRPCError({ code: "CONFLICT" });
      for (const project of selected) {
        if (project.repairConnection && input.to !== input.from) disconnectFirst();
        if (input.to === "default") delete project.namespaceId;
        else project.namespaceId = input.to;
      }
      return { moved: selected.length };
    })),
});

const repoConfigSchema = z.object({
  projectPath: z.string(),
  remote: z.string(),
  branchPrefix: z.string().optional(),
});

const serverConfigSchema = z.object({
  port: portSchema,
  execution: z.object({
    arbiterUrl: z.string().trim().refine(validArbiterOrigin, invalidArbiterOrigin),
    runRoot: z.string().trim().min(1),
    harness: z.enum(dispatchHarnesses),
  }).nullish(),
  retentionDays: z.number().int().min(0).max(36500).optional(),
});

const projectConfigSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  repo: repoConfigSchema,
  verifyCommand: z.string().optional(),
  ciFix: z.enum(ciFixPolicies).optional(),
  executionMode: z.enum(["shared", "off", "custom","worker","connect"]).optional(),
  issueRule:z.object({authorId:z.string().regex(/^[1-9][0-9]*$/),label:z.string().trim().min(1).max(100)}).nullish(),
  worker:z.object({id:z.string().uuid(),agent:z.enum(dispatchHarnesses)}).optional(),
  // `null` clears a stored dispatch field; `undefined` leaves it alone. A blank
  // string from the form is normalised to null by the caller.
  arbiterUrl: z.string().trim().refine(value => !value || validArbiterOrigin(value), invalidArbiterOrigin).nullish(),
  runRoot: z.string().trim().nullish(),
  harness: z.enum(dispatchHarnesses).nullish(),
  xcartProductId: z.string().trim().nullish(),
});

const settingsSchema = z.object({
  server: serverConfigSchema,
});
const appConfigSchema = settingsSchema.extend({ projects: z.array(projectConfigSchema) });
const newProjectSchema = projectConfigSchema.extend({
  namespaceId: namespaceId.optional(),
  selection: credentials.selectionInput.optional(),
  id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/, "Use letters, numbers, dots, underscores, or hyphens."),
  name: z.string().trim().min(1),
});
const updateProjectSchema = projectConfigSchema.partial().merge(namespaceScope).extend({
  selection: credentials.selectionInput.optional(),
  selectedConnectionId: z.string().optional(),
  selectedNodeId: z.string().optional(),
  expectedExecution: z.object({
    connectionId: z.string().optional(),
    arbiterNodeId: z.string().optional(),
    executionMode: projectConfigSchema.shape.executionMode,
    worker: z.object({ id: z.string(), agent: z.enum(dispatchHarnesses) }).optional(),
    arbiterUrl: z.string().optional(),
    runRoot: z.string().optional(),
    harness: projectConfigSchema.shape.harness,
  }).optional(),
  expectedName: z.string().optional(),
  expectedCheckout: z.object({ projectPath: z.string(), verifyCommand: z.string() }).optional(),
  expectedCiFix: projectConfigSchema.shape.ciFix,
  expectedIssueRule: projectConfigSchema.shape.issueRule,
  expectedXcartProductId: z.string().trim().min(1).nullish(),
  expectedRepo: z.object({
    remote: z.string(),
    selectedRepository: z.object({ provider: z.enum(["gitlab", "gitea"]), repositoryId: z.string() }).optional(),
  }).optional(),
  id: projectConfigSchema.shape.id,
  repo: repoConfigSchema.partial().optional(),
});

/** What a project write may carry: the form can clear a field, so nulls are allowed. */
type ProjectInput = Omit<Partial<ProjectConfig>, "arbiterUrl" | "runRoot" | "harness" | "repo" | "xcartProductId"> & {
  repo?: Partial<ProjectConfig["repo"]>;
  arbiterUrl?: string | null;
  runRoot?: string | null;
  harness?: ProjectConfig["harness"] | null;
  xcartProductId?: string | null;
};

/**
 * Applies a project write field by field so an omitted optional field keeps its
 * stored value while an explicit null or blank removes it.
 */
function mergeProject(project: ProjectConfig, input: ProjectInput): ProjectConfig {
  const { repo, arbiterUrl, runRoot, harness, xcartProductId, ...fields } = input;
  const merged: ProjectConfig = { ...project, ...fields };
  if (repo) {
    merged.repo = { ...project.repo, ...repo };
    if (native.remoteIdentity(merged.repo.remote) !== native.remoteIdentity(project.repo.remote))
      delete merged.repo.selectedRepository;
  }
  if (arbiterUrl === null || arbiterUrl === "") delete merged.arbiterUrl;
  else if (arbiterUrl !== undefined) merged.arbiterUrl = arbiterUrl;
  if (runRoot === null || runRoot === "") delete merged.runRoot;
  else if (runRoot !== undefined) merged.runRoot = runRoot;
  if (harness === null) delete merged.harness;
  else if (harness !== undefined) merged.harness = harness;
  if (xcartProductId === null || xcartProductId === "") delete merged.xcartProductId;
  else if (xcartProductId !== undefined) merged.xcartProductId = xcartProductId;
  return merged;
}

function sameRepository(a: ProjectConfig["repo"], b: ProjectConfig["repo"]) {
  const identity = native.remoteIdentity(a.remote);
  return (a.remote === b.remote || (identity !== null && identity === native.remoteIdentity(b.remote))) &&
    a.selectedRepository?.provider === b.selectedRepository?.provider &&
    a.selectedRepository?.repositoryId === b.selectedRepository?.repositoryId;
}

// A partial update may explicitly authorize the new target. A bulk settings
// save carries the old policy too, so require a separate decision in that case.
function retireInheritedRules(previous: ProjectConfig, next: ProjectConfig, explicit?: ProjectInput) {
  if (sameRepository(previous.repo, next.repo)) return;
  if (explicit?.issueRule === undefined) delete next.issueRule;
  if (explicit?.ciFix === undefined && next.ciFix === "draft_pr") next.ciFix = "approve";
}

function disconnectFirst(): never {
  throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Disconnect App Connect before changing the repository, namespace or project." });
}

export const configRouter = t.router({
  get: t.procedure.query((): Promise<AppConfig> => loadConfig(configRoot())),

  save: t.procedure.input(appConfigSchema).mutation(async ({ input }) => {
    await updateConfig(configRoot(), (config) => {
      if (config.projects.some(p => p.repairConnection && !input.projects.some(next => next.id === p.id))) disconnectFirst();
      const projects = input.projects.map((project) => {
        const previous = config.projects.find((p) => p.id === project.id);
        if (project.executionMode === "connect" && previous?.executionMode !== "connect")
          throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Select App Connect in the project's execution settings." });
        if (!previous) return project;
        const next = mergeProject({ id: project.id, name: project.name, repo: project.repo }, project);
        if (previous.repo.selectedRepository &&
            native.remoteIdentity(previous.repo.remote) === native.remoteIdentity(project.repo.remote)) {
          next.repo = { ...project.repo, selectedRepository: previous.repo.selectedRepository };
        }
        if (previous.repairConnection) {
          if (previous.repo.remote !== next.repo.remote) disconnectFirst();
          next.repairConnection = previous.repairConnection;
        }
        if (previous.arbiterNodeId) next.arbiterNodeId = previous.arbiterNodeId;
        if (previous.namespaceId) next.namespaceId = previous.namespaceId;
        retireInheritedRules(previous, next);
        return next;
      });
      Object.assign(config, input, { projects });
    });
    return { ok: true };
  }),

  updateSettings: t.procedure.input(z.object({
    server: serverConfigSchema.partial().optional(),
    expected: serverConfigSchema.partial().optional(),
  })).mutation(async ({ input }) => {
    await updateConfig(configRoot(), (config) => {
      const { expected } = input;
      const current = config.server;
      if (expected && (
        (expected.port !== undefined && expected.port !== current.port) ||
        (expected.retentionDays !== undefined && expected.retentionDays !== (current.retentionDays ?? 0)) ||
        (expected.execution !== undefined && !isDeepStrictEqual(expected.execution, current.execution ?? null))
      )) throw new TRPCError({ code: "CONFLICT", message: "Settings changed. Reload before saving." });
      if (input.server) Object.assign(config.server, input.server);
    });
    return { ok: true };
  }),
});

const projectLookup = namespaceScope.extend({ id: z.string().min(1) });
async function lookupProject({ id, namespaceId }: z.infer<typeof projectLookup>) {
  const config = await loadConfig(configRoot());
  if (namespaceId) validateNamespace(config, namespaceId);
  const project = findProject(config, id);
  if (!project || (namespaceId && (project.namespaceId ?? "default") !== namespaceId))
    throw new TRPCError({ code: "NOT_FOUND", message: `Project "${id}" was not found.` });
  return project;
}

const arbiterMode = z.enum(["shared", "custom"]);
function arbiterTarget(config: AppConfig, project: ProjectConfig, mode: z.infer<typeof arbiterMode>) {
  const { arbiterUrl, runRoot, harness } = (mode === "shared" ? config.server.execution : project) ?? {};
  return { arbiterUrl, runRoot, harness };
}
async function checkArbiter(input: z.infer<typeof projectLookup>, mode: z.infer<typeof arbiterMode>) {
  const config = await loadConfig(configRoot());
  const project = findProject(config, input.id);
  if (!project || (input.namespaceId && (project.namespaceId ?? "default") !== input.namespaceId))
    throw new TRPCError({ code: "NOT_FOUND" });
  const target = arbiterTarget(config, project, mode);
  return { target, status: await arbiterReadiness({ ...project, ...target }, process.env) };
}

export const projectsRouter = t.router({
  // A connection permits preflight only. Enabling it never changes the selected executor.
  connect: t.procedure.input(projectLookup.extend({
    action: z.enum(["enable", "preflight", "disable"]),
  })).mutation(async ({ input }) => {
    const snapshot = await lookupProject(input);
    if (input.action === "disable" && !snapshot.repairConnection) return null;
    try {
      const client = await repairConnection(snapshot, process.env);
      if (input.action === "preflight") return await client.preflight();
      const binding = input.action === "enable" ? await client.enable() : undefined;
      if (!binding) await client.disable();
      try {
        return await updateConfig(configRoot(), config => {
          const current = findProject(config, input.id);
          if (!current || current.namespaceId !== snapshot.namespaceId || current.repo.remote !== snapshot.repo.remote ||
              !isDeepStrictEqual(current.repairConnection, snapshot.repairConnection))
            throw new TRPCError({ code: "CONFLICT" });
          if (binding) current.repairConnection = binding;
          else {
            delete current.repairConnection;
            if (current.executionMode === "connect") current.executionMode = "off";
          }
          return binding ?? null;
        });
      } catch (error) {
        if (binding && !snapshot.repairConnection) await client.discard(binding.connection);
        throw error;
      }
    } catch (error) {
      if (error instanceof TRPCError) throw error;
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: "App Connect authorization or preflight failed." });
    }
  }),
  arbiter: t.procedure.input(projectLookup.extend({ mode: arbiterMode })).query(async ({input}) =>
    (await checkArbiter(input, input.mode)).status),
  overview: t.procedure.input(projectLookup).query(async ({ input }) => {
    if (input.namespaceId) await lookupProject(input);
    const db = getDb();
    const [runtime, repository, workByStatus] = await Promise.all([
      db.$count(events, eq(events.projectId, input.id)),
      db.$count(repositoryEvents, eq(repositoryEvents.projectId, input.id)),
      db.select({ status: workItems.status, total: count() }).from(workItems)
        .where(eq(workItems.projectId, input.id)).groupBy(workItems.status),
    ]);
    const work = workByStatus.reduce((sum, group) => sum + group.total, 0);
    return { runtime, repository, work, workByStatus };
  }),
  connections: t.procedure.query(() => listWebhookConnections(process.env)),
  list: t.procedure.input(namespaceScope.optional()).query(async ({ input }) => {
    const config = await loadConfig(configRoot());
    if (!input?.namespaceId) return config.projects;
    validateNamespace(config, input.namespaceId);
    return config.projects.filter(p => (p.namespaceId ?? "default") === input.namespaceId);
  }),
  get: t.procedure.input(projectLookup).query(({ input }) => lookupProject(input)),

  create: t.procedure.input(newProjectSchema).mutation(async ({ input: { selection, ...input } }) => {
    if (input.executionMode === "connect") throw new TRPCError({ code: "PRECONDITION_FAILED" });
    if (input.executionMode === "shared" || input.executionMode === "custom")
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Save the project first, then enable x-arbiter through projects.update." });
    const verified = selection ? await credentials.verifySelection(selection, input.repo.remote) : undefined;
    return updateConfig(configRoot(), (config) => {
      if (input.namespaceId) validateNamespace(config, input.namespaceId);
      if (config.projects.some((p) => p.id === input.id)) {
        throw new TRPCError({ code: "CONFLICT", message: `Project "${input.id}" already exists.` });
      }
      const project = mergeProject({ id: input.id, name: input.name, repo: { projectPath: "", remote: "" } }, input);
      if (verified) project.repo.selectedRepository = verified;
      const created = normalizeProject(project);
      config.projects.push(created);
      return created;
    });
  }),

  update: t.procedure.input(updateProjectSchema).mutation(async ({ input: { namespaceId, selection, selectedConnectionId, selectedNodeId, expectedRepo, expectedExecution, expectedName, expectedCheckout, expectedCiFix, expectedIssueRule, expectedXcartProductId, ...input } }) => {
    // Probe saved nodes only. Never forward the token to a URL supplied by a probe request.
    const mode = input.executionMode;
    let verifiedConnection: ProjectConfig["repairConnection"];
    if (mode === "connect") {
      const saved = await lookupProject({ id: input.id, namespaceId });
      if (!saved.repairConnection?.publish || selectedConnectionId !== saved.repairConnection.connection)
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Select a connection with publication permission." });
      try {
        verifiedConnection = await (await repairConnection(saved, process.env)).preflight();
      } catch {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: "App Connect preflight failed." });
      }
    }
    const checked = mode === "shared" || mode === "custom"
      ? await checkArbiter({ id: input.id, namespaceId }, mode) : null;
    if (checked && checked.status.state !== "ready")
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: "x-arbiter recovery unavailable." });
    // Older clients may provision a binding before the worker has connected.
    // The console selects from advertised agents. Dispatch checks them again.
    if (expectedExecution && input.executionMode === "worker") {
      const target = input.worker;
      const saved = await lookupProject({ id: input.id, namespaceId });
      if (!target || !(await native.nodes(saved)).some(n =>
        n.id === target.id && !n.pauseReason && n.agents.includes(target.agent) &&
        n.policy?.[target.agent] !== "mismatch" && n.policy?.[target.agent] !== "invalid")) {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Worker or agent unavailable." });
      }
    }
    const verified = selection ? await credentials.verifySelection(selection, input.repo?.remote ?? "") : undefined;
    return updateConfig(configRoot(), (config) => {
      const idx = config.projects.findIndex((p) => p.id === input.id);
      const previous = config.projects[idx];
      if (!previous || (namespaceId && (previous.namespaceId ?? "default") !== namespaceId))
        throw new TRPCError({ code: "NOT_FOUND", message: `Project "${input.id}" was not found.` });
      if (expectedName !== undefined && expectedName !== previous.name)
        throw new TRPCError({ code: "CONFLICT", message: "Project name changed." });
      if (expectedCheckout && (
        expectedCheckout.projectPath !== previous.repo.projectPath ||
        expectedCheckout.verifyCommand !== (previous.verifyCommand ?? "")
      )) throw new TRPCError({ code: "CONFLICT", message: "Checkout or verification changed." });
      // Compare only the policy being edited. CI and Issue edits are independent.
      if (expectedCiFix !== undefined && expectedCiFix !== (previous.ciFix ?? "off"))
        throw new TRPCError({ code: "CONFLICT", message: "CI policy changed." });
      if (expectedIssueRule !== undefined && (
        expectedIssueRule?.authorId !== previous.issueRule?.authorId ||
        expectedIssueRule?.label !== previous.issueRule?.label
      )) throw new TRPCError({ code: "CONFLICT", message: "Issue approval rule changed." });
      if (expectedExecution && (
        previous.repairConnection?.connection !== expectedExecution.connectionId ||
        previous.arbiterNodeId !== expectedExecution.arbiterNodeId ||
        previous.executionMode !== expectedExecution.executionMode ||
        previous.worker?.id !== expectedExecution.worker?.id ||
        previous.worker?.agent !== expectedExecution.worker?.agent ||
        previous.arbiterUrl !== expectedExecution.arbiterUrl ||
        previous.runRoot !== expectedExecution.runRoot ||
        previous.harness !== expectedExecution.harness
      )) throw new TRPCError({ code: "CONFLICT", message: "Project execution configuration changed." });
      // Test both the original value and the new owner inside the serialized
      // write. Legacy callers may still manage intentionally ambiguous products.
      if (expectedXcartProductId !== undefined) {
        if (input.xcartProductId === undefined)
          throw new TRPCError({ code: "BAD_REQUEST", message: "Missing target x-cart product." });
        if ((previous.xcartProductId ?? null) !== expectedXcartProductId)
          throw new TRPCError({ code: "CONFLICT", message: "Project x-cart product changed. Review the current binding." });
        if (input.xcartProductId && config.projects.some(p => p.id !== input.id && p.xcartProductId === input.xcartProductId))
          throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Another project already uses this x-cart product." });
      }
      if (expectedRepo && (expectedRepo.remote !== previous.repo.remote ||
          !sameRepository(previous.repo, { ...expectedRepo, projectPath: "" }))) {
        throw new TRPCError({ code: "CONFLICT", message: "Project repository changed." });
      }
      const updated = mergeProject(previous, input);
      if (previous.repairConnection && previous.repo.remote !== updated.repo.remote) disconnectFirst();
      if (mode === "connect" && !isDeepStrictEqual(previous.repairConnection, verifiedConnection))
        throw new TRPCError({ code: "CONFLICT", message: "App Connect binding changed during preflight." });
      if (checked && (mode === "shared" || mode === "custom") &&
          !isDeepStrictEqual(checked.target, arbiterTarget(config, updated, mode)))
        throw new TRPCError({ code: "CONFLICT", message: "Execution target changed during compatibility check." });
      if (checked?.status.state === "ready") {
        if (selectedNodeId !== undefined && selectedNodeId !== checked.status.nodeId)
          throw new TRPCError({ code: "CONFLICT", message: "The selected x-arbiter node changed." });
        updated.arbiterNodeId = checked.status.nodeId;
      } else if (mode) delete updated.arbiterNodeId;
      if (verified) updated.repo.selectedRepository = verified;
      retireInheritedRules(previous, updated, input);
      const saved = normalizeProject(updated);
      config.projects[idx] = saved;
      return saved;
    });
  }),

  delete: t.procedure.input(namespaceScope.extend({
    id: z.string().min(1),
    // Compare the read snapshot without applying write defaults or stripping legacy fields.
    expectedProject: z.object({ id: z.string() }).passthrough().optional(),
  })).mutation(({ input }) =>
    updateConfig(configRoot(), (config) => {
      const index = config.projects.findIndex((p) => p.id === input.id);
      if (index === -1 || (input.namespaceId && (config.projects[index].namespaceId ?? "default") !== input.namespaceId)) {
        throw new TRPCError({ code: "NOT_FOUND", message: `Project "${input.id}" was not found.` });
      }
      if (input.expectedProject && !isDeepStrictEqual(config.projects[index], input.expectedProject))
        throw new TRPCError({ code: "CONFLICT", message: "Project changed since removal was opened." });
      if (config.projects[index].repairConnection) disconnectFirst();
      config.projects.splice(index, 1);
      return { ok: true };
    }),
  ),
});

const listFilters = namespaceScope.extend({
  limit: z.number().int().min(1).max(200).default(50),
  projectId: z.string().min(1).optional(),
});
const cursor = z.string().min(1).max(256).optional();
const searchable = listFilters.extend({ search: z.string().trim().max(256).optional() });
const repositoryFilters = searchable.extend({
  kind: z.enum(repositoryEventKinds).optional(),
  needsAttention: z.boolean().optional(),
});
const workFilters = searchable.extend({
  unbound: z.boolean().optional(),
  source: z.enum(workItemSources).optional(),
  status: z.enum(workItemStatuses).optional(),
});
async function workPage(input: z.infer<typeof workFilters> & { cursor?: string }) {
  if (input.unbound && input.namespaceId)
    throw new TRPCError({ code: "BAD_REQUEST", message: "Unbound tasks require all projects" });
  return listWorkItems({ ...input, ...(input.unbound ? { projectId: "", source: "xcart_task" as const } : {}), projectIds: await projectIds(input.namespaceId) });
}

const repairInput = z.object({
  id: z.string().uuid(),
  expected: z.object({ projectId: z.string().min(1), receipt: z.string().min(1).max(40) }).optional(),
});

export const eventsRouter = t.router({
  repair: t.procedure.input(repairInput.merge(namespaceScope)).query(async ({ input }) => {
    const allowed = await projectIds(input.namespaceId);
    if (allowed && input.expected && !allowed.includes(input.expected.projectId))
      throw new TRPCError({ code: "NOT_FOUND" });
    const item = await findRepair(input.id, input.expected);
    return item && allowed && !allowed.includes(item.projectId) ? null : item;
  }),
  createRepair: t.procedure.input(repairInput.merge(namespaceScope)).mutation(({ input }) =>
    createRepair(input.id, configRoot(), input.expected, input.namespaceId)),
  list: t.procedure.input(listFilters.optional()).query(async ({ input }) =>
    (await listEventsWithFixes(input?.limit, input?.projectId, undefined, { projectIds: await projectIds(input?.namespaceId) })).items),
  page: t.procedure.input(listFilters.extend({
    cursor,
    grouped: z.boolean().optional(),
    groupEventId: z.string().uuid().optional(),
    search: z.string().trim().max(256).optional(),
    repairStatus: z.enum(["pending", "applied", "verified", "failed", "rejected", "unrecorded"]).optional(),
  })).query(async ({ input }) => {
    const term = input.search?.toLowerCase();
    const namedProjects = term
      ? (await loadConfig(configRoot())).projects.filter(p => p.name.toLowerCase().includes(term)).map(p => p.id)
      : [];
    return listEventsWithFixes(input.limit, input.projectId, input.cursor, { ...input, namedProjects, projectIds: await projectIds(input.namespaceId) });
  }),
  get: t.procedure
    .input(namespaceScope.extend({ id: z.string().uuid() }))
    .query(async ({ input }) => getEvent(input.id, await projectIds(input.namespaceId))),
});

const workId = z.object({ id: z.string().uuid() });

const scopedWorkId = workId.merge(namespaceScope);
async function scopedWork(input: z.infer<typeof scopedWorkId>, config?: AppConfig) {
  const allowed = config && input.namespaceId
    ? namespaceProjects(config, input.namespaceId)
    : await projectIds(input.namespaceId);
  const item = await getWorkItem(input.id);
  if (!item || (allowed && !allowed.includes(item.projectId)))
    throw new TRPCError({ code: "NOT_FOUND", message: `Work item "${input.id}" was not found.` });
  return item;
}

const workDecision = scopedWorkId.extend({ version: z.string().regex(/^[0-9a-f]{64}$/).optional() });

function decideInScope({ id, version, namespaceId }: z.infer<typeof workDecision>, decision: "approved" | "rejected") {
  if (!namespaceId) return decideWorkItem(id, decision, version);
  return withConfigSnapshot(configRoot(), config =>
    decideWorkItem(id, decision, version, namespaceProjects(config, namespaceId)));
}

async function startWork(input: z.infer<typeof workDecision>, retry: boolean) {
  const { id, version, namespaceId } = input;
  // Admit a specific version before dispatch. Moving a project does not cancel accepted runs.
  const item = namespaceId
    ? await withConfigSnapshot(configRoot(), config => scopedWork(input, config))
    : await scopedWork(input);
  if (version !== undefined && version !== item.decisionVersion) {
    throw new TRPCError({ code: "CONFLICT", message: "Work item changed. Review the latest version before dispatching." });
  }
  if (item.source === "xcart_task" || (retry
    ? item.status !== "failed" || !item.dispatchRunId
    : item.status !== "approved")) {
    throw new TRPCError({ code: "CONFLICT", message: "Work item cannot be dispatched in this state." });
  }
  const env = process.env;
  const result = await dispatchWorkItem(id, { env, callbackUrl: dispatchCallbackUrl(env), expectedVersion: item.decisionVersion },
    retry ? item.dispatchRunId! : undefined);
  if (!result.dispatched) throw new TRPCError({ code: "CONFLICT", message: result.reason });
  return getWorkItem(id);
}

const runControl = namespaceScope.extend({
  id: z.string().min(1),
  expectedPhase: z.string().min(1).max(40).optional(),
});

function controlRun(input: z.infer<typeof runControl>, apply: () => Promise<boolean>) {
  const namespace = input.namespaceId;
  if (!namespace) return apply();
  // Resolve the attempt's actual owner, never a project supplied by the browser.
  return withConfigSnapshot(configRoot(), async config => {
    const [owner] = await getDb().select({ id: workItems.projectId })
      .from(workerRuns)
      .innerJoin(workItems, eq(workerRuns.itemId, workItems.id))
      .where(eq(workerRuns.id, input.id));
    if (!owner || !namespaceProjects(config, namespace).includes(owner.id))
      throw new TRPCError({ code: "NOT_FOUND" });
    return apply();
  });
}

export const appRouter = t.router({
  namespaces,
  workers:t.router({
    list:t.procedure.input(projectLookup.optional()).query(async ({ input }) => native.nodes(input ? await lookupProject(input) : undefined)),
    pending:t.procedure.query(()=>native.pendingPairs()),
    discard:t.procedure.input(credentials.idInput).mutation(({input})=>native.discardPair(input.id)),
    pair:t.procedure.input(z.object({name:z.string().trim().min(1).max(60)})).mutation(({input})=>native.pair(input.name)),
    revoke:t.procedure.input(credentials.idInput).mutation(({input})=>native.revokeNode(input.id)),
    history: t.procedure.input(scopedWorkId).query(async ({ input }) => {
      if (input.namespaceId) await scopedWork(input);
      return native.history(input.id);
    }),
    reconcile: t.procedure.input(runControl.extend({ confirmed: z.literal(true) })).mutation(({ input }) =>
      controlRun(input, () => native.reconcile(input.id, input.expectedPhase))),
    resume: t.procedure.input(runControl).mutation(({ input }) =>
      controlRun(input, () => native.resume(input.id, input.expectedPhase))),
    stop: t.procedure.input(runControl).mutation(({ input }) =>
      controlRun(input, () => native.stop(input.id, input.expectedPhase))),
  }),
  credentials: t.router({
    list: t.procedure.query(() => credentials.inventory()),
    repositories: t.procedure.input(credentials.browseInput).mutation(({input})=>credentials.repositories(input)),
    detect: t.procedure.mutation(() => credentials.detectGithub()),
    save: t.procedure.input(credentials.saveInput).mutation(({ input }) => credentials.save(input)),
    check: t.procedure.input(credentials.checkInput).mutation(({ input }) => credentials.check(input)),
    revoke: t.procedure.input(credentials.revokeInput).mutation(({ input }) => credentials.revoke(input)),
  }),
  appConfig: configRouter,
  retention: t.router({
    preview: t.procedure.query(() => retention(configRoot())),
    purge: t.procedure.input(z.object({
      cutoff: z.string().datetime(),
      confirm: z.literal(true),
      expected: z.object({
        days: z.number().int().min(1).max(36500),
        runtime: z.number().int().nonnegative(),
        repository: z.number().int().nonnegative(),
      }).optional(),
    })).mutation(({ input }) => retention(configRoot(), input.cutoff, input.expected)),
  }),
  projects: projectsRouter,
  events: eventsRouter,
  repositoryEvents: t.router({
    syncInfo: t.procedure.input(manual.syncTarget).query(({ input }) => manual.syncInfo(input)),
    syncPublicIssue: t.procedure.input(manual.publicInput).mutation(({ input }) => manual.syncPublicIssue(input)),
    sync: t.procedure.input(manual.syncInput).mutation(({ input }) => manual.sync(input)),
    get: t.procedure.input(namespaceScope.extend({ id: z.string().uuid() }))
      .query(async ({ input }) => getRepositoryEvent(input.id, await projectIds(input.namespaceId))),
    list: t.procedure.input(repositoryFilters).query(async ({ input }) => (await listRepositoryEvents({ ...input, projectIds: await projectIds(input.namespaceId) })).items),
    page: t.procedure.input(repositoryFilters.extend({ cursor })).query(async ({ input }) => listRepositoryEvents({ ...input, projectIds: await projectIds(input.namespaceId) })),
  }),
  work: t.router({
    cartTargets: t.procedure.input(namespaceScope).query(({input}) => cartTargets(configRoot(), input.namespaceId)),
    importCartTask: t.procedure.input(importTaskInput).mutation(({input}) => importCartTask(configRoot(), input)),
    historyPage: t.procedure.input(scopedWorkId.extend({
      cursor: z.number().int().positive().safe().optional(),
      limit: z.number().int().min(1).max(100).default(10),
    })).query(async ({ input }) => {
      if (input.namespaceId) await scopedWork(input);
      return historyPage(input);
    }),
    history: t.procedure.input(scopedWorkId).query(async ({ input }) => {
      if (input.namespaceId) await scopedWork(input);
      return listHistory(input.id);
    }),
    dispatch: t.procedure.input(workDecision).mutation(({ input }) => startWork(input, false)),
    retry: t.procedure.input(workDecision).mutation(({ input }) => startWork(input, true)),
    bind: t.procedure.input(workDecision.extend({ projectId: z.string().min(1).optional() })).mutation(async ({ input }) => {
      if (input.namespaceId) throw new TRPCError({ code: "BAD_REQUEST", message: "Bind unbound tasks from all projects" });
      const item = await getWorkItem(input.id);
      if (!item) throw new TRPCError({ code: "NOT_FOUND" });
      if (item.source !== "xcart_task" || item.projectId || (input.version && input.version !== item.decisionVersion))
        throw new TRPCError({ code: "CONFLICT", message: "Task changed. Review it again before binding." });
      const config = await loadConfig(configRoot());
      const matches = config.projects.filter((project) => input.projectId
        ? project.id === input.projectId
        : item.xcartProductId && project.xcartProductId === item.xcartProductId);
      if (matches.length !== 1) {
        throw new TRPCError({ code: "CONFLICT", message: "Choose one registered project explicitly." });
      }
      const updated = await bindXCartTask(item, matches[0].id);
      if (!updated) throw new TRPCError({ code: "CONFLICT" });
      return updated;
    }),
    list: t.procedure.input(workFilters).query(async ({ input }) => (await workPage(input)).items),
    page: t.procedure.input(workFilters.extend({ cursor })).query(({ input }) => workPage(input)),
    get: t.procedure.input(scopedWorkId).query(({ input }) => scopedWork(input)),
    // A fresh permission check on every disclosure. References never enter the queue or journal.
    references: t.procedure.input(scopedWorkId.extend({ invocationId: z.string().min(1).max(128) }))
      .mutation(async ({ input }) => {
        async function resolve() {
          const config = await loadConfig(configRoot());
          const item = await scopedWork(input, config);
          const run = item.connectRun;
          const project = findProject(config, item.projectId);
          const bound = project?.repairConnection;
          if (!project || !bound || !run || run.invocationId !== input.invocationId ||
              item.dispatchRunId !== input.invocationId || bound.connection !== run.connection ||
              bound.origin !== run.origin || bound.provider !== run.provider || bound.instance !== run.instance ||
              bound.namespaceId !== run.namespaceId || bound.resource !== run.resource || bound.remote !== run.remote)
            throw new TRPCError({ code: "NOT_FOUND" });
          return project;
        }
        try {
          const client = await repairConnection(await resolve(), process.env);
          const refs = await client.references(input.invocationId);
          await resolve();
          return refs;
        } catch {
          throw new TRPCError({ code: "NOT_FOUND", message: "References unavailable." });
        }
      }),
    approve: t.procedure.input(workDecision).mutation(async ({ input }) => {
      const result = await decideInScope(input, "approved");
      if (result.result === "missing") throw new TRPCError({ code: "NOT_FOUND", message: `Work item "${input.id}" was not found.` });
      if (result.result === "conflict") throw new TRPCError({ code: "CONFLICT", message: `Work item "${input.id}" is ${result.status} and cannot be approved.` });
      const item = result.item;
      // An x-cart task is a reference, not something this service can fix: approving it records the
      // decision and stops there. Only an Issue or a CI failure has a tree to change.
      if (item.source === "xcart_task") return item;
      // A person's approval dispatches only when the project and the service are
      // able to: otherwise the item stays `approved` with the reason.
      const env = process.env;
      const blocker = dispatchBlocker(
        dispatchProject(await loadConfig(configRoot()), item.projectId),
        env,
      );
      if (blocker !== null) {
        await recordDispatchBlocker(item, blocker);
        return (await getWorkItem(item.id)) ?? item;
      }
      await dispatchWorkItem(item.id, { env, callbackUrl: dispatchCallbackUrl(env), expectedVersion: item.decisionVersion });
      return (await getWorkItem(item.id)) ?? item;
    }),
    reject: t.procedure.input(workDecision).mutation(async ({ input }) => {
      const result = await decideInScope(input, "rejected");
      if (result.result === "missing") throw new TRPCError({ code: "NOT_FOUND", message: `Work item "${input.id}" was not found.` });
      if (result.result === "conflict") throw new TRPCError({ code: "CONFLICT", message: `Work item "${input.id}" is ${result.status} and cannot be rejected.` });
      return result.item;
    }),
  }),
});

export type AppRouter = typeof appRouter;
