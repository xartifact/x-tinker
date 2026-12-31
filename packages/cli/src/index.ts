#!/usr/bin/env bun
import { constants } from "node:fs";
import { copyFile, mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { parseArgs } from "node:util";

const ciFixPolicies = ["off", "approve", "draft_pr"] as const;
const harnessKinds = ["omp", "pi", "codex", "grok"] as const;
const workSources = ["ci_run", "issue", "xcart_task", "runtime"] as const;
const workStatuses = ["received", "approved", "running", "pr_open", "merged", "pr_closed", "failed", "rejected", "superseded"] as const;

const usage = `Usage
  x-tinker worker list [--project <id> [--namespace <id>]] [--url <management-url>]
  x-tinker worker pair <name>                  Prints a secret one-time code
  x-tinker worker pending                      List unused pairings without codes
  x-tinker worker discard <pairing-id> --confirm
  x-tinker worker revoke <worker-id> --confirm
  x-tinker worker recovery                    Inspect local recovery records without sending requests
  x-tinker worker add-policy <draft.json> [--apply]  Preview or append one non-publishing project
  x-tinker worker locate <project-id>          Show local policy status, bare cache and linked worktrees
  x-tinker worker workspaces [days]            List local checkouts by directory modification time
  x-tinker worker register <url> | probe | check-policy <project-id> | verify-agent <codex|pi|omp|grok> | start [--once] | prune [days] [--apply]
    Register reads a hidden prompt on a terminal, or a pairing code from stdin.
  x-tinker retention preview
  x-tinker retention apply --preview-file <saved-preview.json> --confirm
  x-tinker retention apply --cutoff <preview-iso-time> --confirm  (legacy, no count check)
  x-tinker health
  x-tinker namespace list
  x-tinker project list [--namespace <id>]
  x-tinker project show <id>
  x-tinker project create <id> [--name <name>] [--remote <url>] [--path <checkout>] [--verify-command <command>] [--ci-fix <off|approve|draft_pr>] [--arbiter-url <url>] [--run-root <path>] [--harness <omp|pi|codex|grok>] [--xcart-product <id>]
  x-tinker project update <id> [--name <name>] [--remote <url>] [--path <checkout>] [--verify-command <command>] [--ci-fix <off|approve|draft_pr>] [--arbiter-url <url>] [--run-root <path>] [--harness <omp|pi|codex|grok>] [--xcart-product <id>]
  x-tinker project update <id> --execution worker --worker-id <uuid> --agent <codex|pi|omp|grok>
  x-tinker project update <id> --execution <off|shared|custom>
  Add --if-xcart-product <previous-id> to a product update. Use "" for an unbound project.
  x-tinker project delete <id> [--namespace <id>]
  x-tinker connection list [--project <id>]
  x-tinker connection check-gitlab <host/group/project> [--project <id>]
  x-tinker connection check-github <owner/repository> [--project <id>]
  x-tinker event list <runtime|repository> [--project <id>] [--limit <1-200>]
    Runtime grouping: [--grouped] or [--group-event <event-id>]
    Repository filters: [--kind <change_request|issue|ci_run|push>] [--needs-attention]
  x-tinker event repair <event-id>
  x-tinker event result <event-id>
  x-tinker event show <runtime|repository> <id>
  x-tinker work list [--unbound | --project <id>] [--source <ci_run|issue|xcart_task|runtime>] [--status <received|approved|running|pr_open|merged|pr_closed|failed|rejected|superseded>] [--limit <1-200>]
  x-tinker work history <id> [--page] [--limit 1..100] [--cursor <id>]
  Run controls accept --if-phase <phase> from the reviewed attempt.
  x-tinker work attempts <id> [--namespace <id>]
  x-tinker work resume <attempt-id> [--namespace <id>] --confirm   Approve draft PR publication
  x-tinker work stop <attempt-id> [--namespace <id>]               Request cancellation
  x-tinker work reconcile <attempt-id> [--namespace <id>] --confirm   Confirm process stopped and remote checked
  x-tinker work show <id>
  x-tinker work approve <id> [--namespace <id>] [--if-version <decisionVersion>]
  x-tinker work reject <id> [--namespace <id>] [--if-version <decisionVersion>]
  x-tinker work dispatch <id> [--namespace <id>] [--if-version <decisionVersion>]
  x-tinker work retry <id> [--namespace <id>] [--if-version <decisionVersion>]
  x-tinker work bind <id> [--project <id>] [--if-version <decisionVersion>]
  x-tinker skill install [--dir <skills-directory>]

Management commands require X_TINKER_ADMIN_TOKEN.
Use --search <text> with event list or work list to search before pagination.
Use --namespace <id> for project create/update/delete, project/event/work list and show, event repair/result, work history and work decisions.
Add --page to event list, work list or work history for {items,nextCursor}. Continue with --cursor <nextCursor>.
Service commands accept --url <base-url>, overriding X_TINKER_URL
(default http://127.0.0.1:3200). Results and errors are JSON.
`;

type RpcResponse = {
  result?: { data: unknown };
  error?: { message: string; data?: { code: string } };
};

class CommandError extends Error {
  constructor(message: string, readonly code: string) {
    super(message);
  }
}

async function installSkill(directory: string) {
  const target = resolve(directory, "x-tinker");
  const source = new URL("../skills/x-tinker/SKILL.md", import.meta.url);
  const path = resolve(target, "SKILL.md");
  await mkdir(target, { recursive: true });
  try {
    await copyFile(source, path, constants.COPYFILE_EXCL);
    return { path, installed: true };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    if ((await readFile(source)).equals(await readFile(path))) return { path, installed: false };
    throw new CommandError(`A different skill already exists at ${path}. Choose another --dir.`, "CONFLICT");
  }
}

async function run(args: string[]): Promise<unknown> {
  if (!args.length || args.includes("--help") || args[0] === "-h") {
    process.stdout.write(usage);
    return;
  }

  const commandLength = args[0] === "health" ? 1 : 2;
  const action = args.slice(0, commandLength).join(" ");
  const { values, positionals } = parseArgs({
    args: args.slice(commandLength),
    allowPositionals: true,
    options: {
      url: { type: "string" },
      unbound: { type: "boolean" },
      project: { type: "string" },
      namespace: { type: "string" },
      grouped: { type: "boolean" },
      "group-event": { type: "string" },
      page: { type: "boolean" },
      cutoff: { type: "string" },
      "preview-file": { type: "string" },
      confirm: { type: "boolean" },
      search: { type: "string" },
      cursor: { type: "string" },
      "if-version": { type: "string" },
      "if-phase": { type: "string" },
      limit: { type: "string" },
      kind: { type: "string" },
      "needs-attention": { type: "boolean" },
      name: { type: "string" },
      remote: { type: "string" },
      path: { type: "string" },
      "verify-command": { type: "string" },
      "ci-fix": { type: "string" },
      "arbiter-url": { type: "string" },
      "run-root": { type: "string" },
      harness: { type: "string" },
      execution: { type: "string" },
      "worker-id": { type: "string" },
      agent: { type: "string" },
      "xcart-product": { type: "string" },
      "if-xcart-product": { type: "string" },
      source: { type: "string" },
      status: { type: "string" },
      dir: { type: "string" },
    },
  });

  function oneOf<T extends string>(flag: string, value: string | undefined, allowed: readonly T[]): T | undefined {
    if (value === undefined) return undefined;
    if ((allowed as readonly string[]).includes(value)) return value as T;
    throw new CommandError(`--${flag} must be one of: ${allowed.join(", ")}.`, "USAGE");
  }

  function check(count: number, flags: (keyof typeof values)[] = []) {
    if (positionals.length !== count || positionals.some((value) => !value.trim())) {
      throw new CommandError(`Expected ${count} positional arguments for "${action}". See x-tinker --help.`, "USAGE");
    }
    for (const flag of Object.keys(values) as (keyof typeof values)[]) {
      if ((flag !== "url" || action === "skill install") && !flags.includes(flag)) {
        throw new CommandError(`--${flag} is not supported by "${action}".`, "USAGE");
      }
    }
  }

  async function request(path: string, input?: object, method: "GET" | "POST" = "GET") {
    const base = new URL(values.url ?? process.env.X_TINKER_URL ?? "http://127.0.0.1:3200");
    if (!["http:", "https:"].includes(base.protocol) || base.username || base.password || base.search || base.hash) {
      throw new CommandError("Use an HTTP or HTTPS service URL without credentials, a query, or a fragment.", "USAGE");
    }
    base.pathname = `${base.pathname.replace(/\/+$/, "")}/${path}`;
    if (input && method === "GET") base.searchParams.set("input", JSON.stringify(input));
    const headers = new Headers();
    if (method === "POST") headers.set("content-type", "application/json");
    if (path !== "health") {
      const token = process.env.X_TINKER_ADMIN_TOKEN?.trim();
      if (!token) throw new CommandError("Set X_TINKER_ADMIN_TOKEN for management commands.", "UNAUTHORIZED");
      headers.set("authorization", "Bearer " + token);
    }
    const response = await fetch(base, {
      method,
      headers,
      body: method === "POST" ? JSON.stringify(input) : undefined,
      signal: AbortSignal.timeout(15_000),
      redirect: "error",
    });
    const data = await response.json().catch(() => null) as RpcResponse | null;
    if (!response.ok) {
      throw new CommandError(data?.error?.message ?? `x-tinker returned HTTP ${response.status}.`, data?.error?.data?.code ?? "HTTP_ERROR");
    }
    if (path === "health" && (data as { status?: string } | null)?.status === "healthy") return data;
    if (data?.result && "data" in data.result) return data.result.data;
    throw new CommandError("Unexpected response from x-tinker. Check the service URL.", "INVALID_RESPONSE");
  }

  function rpc(procedure: string, input?: object, method?: "GET" | "POST") {
    return request(`trpc/${procedure}`, input, method);
  }

  const [first, second] = positionals;
  switch (action) {
    case "health":
      check(0);
      return request("health");
    case "worker pair":
      check(1);
      return rpc("workers.pair", { name: first }, "POST");
    case "worker pending":
      check(0);
      return rpc("workers.pending");
    case "worker discard":
    case "worker revoke": {
      check(1, ["confirm"]);
      if (!values.confirm) throw new CommandError("Use --confirm after checking the selected ID.", "USAGE");
      const operation = action.slice(7);
      if (await rpc(`workers.${operation}`, { id: first }, "POST") !== true)
        throw new CommandError("State changed. Refresh worker pending and worker list.", "CONFLICT");
      return { id: first, operation, accepted: true };
    }
    case "worker list":
      check(0, ["project", "namespace"]);
      if ((values.namespace !== undefined || values.project !== undefined) && !values.project?.trim())
        throw new CommandError("Specify --project <id> to check project policies.", "USAGE");
      return rpc("workers.list", values.project ? { id: values.project, namespaceId: values.namespace } : undefined);
    case "namespace list":
      check(0);
      return rpc("namespaces.list");
    case "project list":
      check(0, ["namespace"]);
      return rpc("projects.list", values.namespace === undefined ? undefined : { namespaceId: values.namespace });
    case "project show":
      check(1, ["namespace"]);
      return rpc("projects.get", { id: first, namespaceId: values.namespace });
    case "project create":
    case "project update": {
      check(1, ["namespace", "name", "remote", "path", "verify-command", "ci-fix", "arbiter-url", "run-root", "harness", "xcart-product", "if-xcart-product", "execution", "worker-id", "agent"]);
      const creating = action === "project create";
      const executionMode = oneOf("execution", values.execution, ["worker", "off", "shared", "custom"] as const);
      const agent = oneOf("agent", values.agent, harnessKinds);
      const workerId = values["worker-id"]?.trim();
      if (creating && executionMode !== undefined)
        throw new CommandError("Select an execution environment with project update after creation.", "USAGE");
      if (executionMode !== "worker" && (values["worker-id"] !== undefined || agent !== undefined))
        throw new CommandError("--worker-id and --agent require --execution worker.", "USAGE");
      if (executionMode === "worker" && (!workerId || !agent ||
          values.harness !== undefined || values["arbiter-url"] !== undefined || values["run-root"] !== undefined))
        throw new CommandError("Use --execution worker --worker-id <uuid> --agent <name> without x-arbiter options.", "USAGE");
      const expected = values["if-xcart-product"];
      if (expected !== undefined && (creating || values["xcart-product"] === undefined))
        throw new CommandError("Use --if-xcart-product with project update --xcart-product.", "USAGE");
      const name = values.name?.trim();
      const fields = Object.keys(values).filter((flag) => flag !== "url" && flag !== "namespace");
      if (name === "" || (!creating && fields.length === 0)) {
        throw new CommandError("Provide a nonempty project name or another field to update.", "USAGE");
      }
      if (executionMode === "worker") {
        const nodes = await rpc("workers.list", { id: first, namespaceId: values.namespace }) as {
          id: string; agents: string[]; policy?: Record<string, string>;
        }[];
        const node = nodes.find(n => n.id === workerId && n.agents.includes(agent!));
        if (!node) throw new CommandError("Worker or agent unavailable. Check worker list.", "CONFLICT");
        // The snapshot only describes the current remote and verification command.
        const policy = node.policy?.[agent!];
        if (values.remote === undefined && values["verify-command"] === undefined && (policy === "invalid" || policy === "mismatch"))
          throw new CommandError("Local policy does not match. Run worker check-policy on the node.", "CONFLICT");
      }
      return rpc(creating ? "projects.create" : "projects.update", {
        executionMode,
        namespaceId: values.namespace,
        worker: executionMode === "worker" ? { id: workerId, agent } : undefined,
        id: first,
        name: creating ? name ?? first : name,
        repo: {
          remote: creating ? values.remote ?? "" : values.remote,
          projectPath: creating ? values.path ?? "" : values.path,
        },
        verifyCommand: values["verify-command"],
        ciFix: oneOf("ci-fix", values["ci-fix"], ciFixPolicies),
        // An empty value clears the field on update; on create the field is
        // simply absent, which is what "not configured" means.
        arbiterUrl: values["arbiter-url"],
        runRoot: values["run-root"],
        harness: oneOf("harness", values.harness, harnessKinds),
        xcartProductId: values["xcart-product"],
        expectedXcartProductId: expected === "" ? null : expected,
      }, "POST");
    }
    case "project delete":
      check(1, ["namespace"]);
      return rpc("projects.delete", { id: first, namespaceId: values.namespace }, "POST");
    case "connection check-gitlab": {
      check(1, ["project"]);
      if (values.project !== undefined && !values.project.trim())
        throw new CommandError("Provide a project ID.", "USAGE");
      const { checkGitLab } = await import("./gitlab-connection");
      const receivers = values.project ? await rpc("projects.connections") as Parameters<typeof checkGitLab>[2] : [];
      return checkGitLab(first, values.project, receivers);
    }
    case "connection check-github": {
      check(1, ["project"]);
      const { checkGitHub } = await import("./github-connection");
      const connections = await rpc("projects.connections") as Parameters<typeof checkGitHub>[2];
      const projects = await rpc("projects.list") as Parameters<typeof checkGitHub>[3];
      return checkGitHub(first, values.project, connections, projects);
    }
    case "connection list": {
      check(0, ["project"]);
      const connections = await rpc("projects.connections") as { projectId: string }[];
      return values.project === undefined ? connections : connections.filter(({ projectId }) => projectId === values.project);
    }
    case "retention preview":
      check(0);
      return rpc("retention.preview");
    case "retention apply":
      check(0, ["cutoff", "preview-file", "confirm"]);
      if (values["preview-file"] !== undefined) {
        if (!values.confirm || values.cutoff !== undefined)
          throw new CommandError("Use --preview-file with --confirm and without --cutoff.", "USAGE");
        try {
          const { days, cutoff, runtime, repository } = JSON.parse(await readFile(values["preview-file"], "utf8"));
          if (typeof cutoff !== "string" || !Number.isFinite(Date.parse(cutoff)) ||
              ![days, runtime, repository].every(n => Number.isSafeInteger(n) && n >= 0) || days < 1 || days > 36500)
            throw new Error();
          return rpc("retention.purge", { cutoff, confirm: true, expected: { days, runtime, repository } }, "POST");
        } catch {
          throw new CommandError("Use a saved preview from an enabled retention policy.", "USAGE");
        }
      }
      if (!values.confirm || !values.cutoff) throw new CommandError("Supply --cutoff from preview and --confirm.", "USAGE");
      return rpc("retention.purge", { cutoff: values.cutoff, confirm: true }, "POST");
    case "event repair":
    case "event result":
      check(1, ["namespace"]);
      return action === "event repair" ? rpc("events.createRepair", { id: first, namespaceId: values.namespace }, "POST") : rpc("events.repair", { id: first, namespaceId: values.namespace });
    case "event list":
    case "event show": {
      const list = action === "event list";
      const repository = first === "repository";
      check(list ? 1 : 2, list ? (repository ? ["namespace", "project", "search", "limit", "kind", "needs-attention", "page", "cursor"] : ["namespace", "project", "search", "limit", "page", "cursor", "grouped", "group-event"]) : ["namespace"]);
      if (!repository && first !== "runtime") {
        throw new CommandError("Choose event source runtime or repository.", "USAGE");
      }
      const procedure = repository ? "repositoryEvents" : "events";
      if (!list) {
        const event = await rpc(`${procedure}.get`, { id: second, namespaceId: values.namespace });
        if (event === null) throw new CommandError(`Event "${second}" was not found.`, "NOT_FOUND");
        return event;
      }
      const limit = Number(values.limit ?? 50);
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
        throw new CommandError("--limit must be an integer from 1 to 200.", "USAGE");
      }
      const paged = values.grouped || values["group-event"] || values.page || values.cursor;
      const result = await rpc(`${procedure}.${paged || values.search ? "page" : "list"}`, {
        search: values.search,
        grouped: values.grouped,
        groupEventId: values["group-event"],
        cursor: values.cursor,
        limit,
        projectId: values.project,
        namespaceId: values.namespace,
        kind: values.kind,
        needsAttention: values["needs-attention"],
      }, values.search ? "POST" : "GET");
      return values.search && !paged ? (result as { items: unknown[] }).items : result;
    }
    case "work resume":
    case "work stop":
    case "work reconcile": {
      const operation = action.slice(5);
      check(1, operation === "stop" ? ["namespace", "if-phase"] : ["namespace", "if-phase", "confirm"]);
      const expectedPhase = oneOf("if-phase", values["if-phase"],
        ["queued", "preparing", "editing", "verifying", "waiting", "resuming", "publishing"]);
      if (!first.startsWith("worker-") || first.length === 7)
        throw new CommandError("Use the attempt ID from work attempts.", "USAGE");
      if (operation !== "stop" && !values.confirm)
        throw new CommandError(operation === "resume"
          ? "Use --confirm to approve publishing a draft PR."
          : "Check that the process stopped and no remote publication is pending before using --confirm.", "USAGE");
      const input = { id: first, namespaceId: values.namespace, expectedPhase, confirmed: operation === "reconcile" ? true : undefined };
      if (await rpc(`workers.${operation}`, input, "POST") !== true)
        throw new CommandError("Operation declined. Refresh work attempts and check the current state.", "CONFLICT");
      return { id: first, operation, accepted: true };
    }
    case "work attempts":
      check(1, ["namespace"]);
      return rpc("workers.history", { id: first, namespaceId: values.namespace });
    case "work history": {
      check(1, ["namespace", "page", "limit", "cursor"]);
      if (!values.page && values.limit === undefined && values.cursor === undefined)
        return rpc("work.history", { id: first, namespaceId: values.namespace });
      const limit = Number(values.limit ?? 10);
      if (!Number.isInteger(limit) || limit < 1 || limit > 100)
        throw new CommandError("--limit must be an integer from 1 to 100.", "USAGE");
      const cursor = values.cursor === undefined ? undefined : Number(values.cursor);
      if (cursor !== undefined && (!Number.isSafeInteger(cursor) || cursor <= 0 || String(cursor) !== values.cursor))
        throw new CommandError("--cursor must be a positive history ID.", "USAGE");
      return rpc("work.historyPage", { id: first, limit, cursor, namespaceId: values.namespace });
    }
    case "work bind":
      check(1, ["project", "if-version"]);
      return rpc("work.bind", { id: first, projectId: values.project, version: values["if-version"] }, "POST");
    case "work dispatch":
    case "work retry":
    case "work list":
    case "work show":
    case "work approve":
    case "work reject": {
      const listing = action === "work list";
      const decision = ["work approve", "work reject", "work retry", "work dispatch"].includes(action);
      check(listing ? 0 : 1, listing ? ["namespace", "project", "search", "source", "status", "limit", "unbound", "page", "cursor"] : decision ? ["if-version", "namespace"] : ["namespace"]);
      if (!listing) {
        const procedure = action === "work show" ? "get" : action.slice(5);
        return rpc(`work.${procedure}`, { id: first, namespaceId: values.namespace, version: values["if-version"] }, action === "work show" ? "GET" : "POST");
      }
      const limit = Number(values.limit ?? 50);
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
        throw new CommandError("--limit must be an integer from 1 to 200.", "USAGE");
      }
      if (values.unbound && (values.namespace !== undefined || values.project || (values.source && values.source !== "xcart_task"))) {
        throw new CommandError("--unbound requires all projects. Omit --namespace and --project and use only the xcart_task source.", "USAGE");
      }
      return rpc(values.page || values.cursor ? "work.page" : "work.list", {
        cursor: values.cursor,
        search: values.search,
        unbound: values.unbound,
        limit,
        projectId: values.project,
        namespaceId: values.namespace,
        source: oneOf("source", values.source, workSources),
        status: oneOf("status", values.status, workStatuses),
      }, values.search ? "POST" : "GET");
    }
    case "skill install":
      check(0, ["dir"]);
      return installSkill(values.dir ?? resolve(homedir(), ".agents/skills"));
    default:
      throw new CommandError(`Unknown command "${action}". See x-tinker --help.`, "USAGE");
  }
}

try {
  const args = process.argv.slice(2);
  const localWorker = args[0] === "worker" && !["list", "pending", "pair", "discard", "revoke"].includes(args[1]) && !args.includes("--help");
  const result = localWorker ? await (await import("./native-worker")).worker(args.slice(1)) : await run(args);
  if (result !== undefined) console.log(JSON.stringify(result, null, 2));
} catch (error) {
  const code = error instanceof CommandError ? error.code
    : (error as NodeJS.ErrnoException).code ?? "FAILED";
  console.error(JSON.stringify({ error: error instanceof Error ? error.message : String(error), code }));
  process.exitCode = 1;
}
