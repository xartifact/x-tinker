import { useNamespace } from "../components/namespaces";
import { Loading, LoadError } from "../components/query-feedback";
import { connectionSummary } from "../lib/connection-status";
import { statuses } from "../lib/work-status";
import { policyBlocked, policyText, workerPauseText } from "../lib/worker-status";
import { useLayoutEffect, useRef, useState } from "react";
import { useProjectFilter } from "../lib/project-filter";
import { Link, useLocation, useRouterState } from "@tanstack/react-router";
import { useQueryClient } from "@tanstack/react-query";
import {
  Activity,
  ArrowUpRight,
  Check,
  ChevronRight,
  CircleCheck,
  CircleDot,
  Copy,
  FolderGit2,
  GitBranch,
  GitPullRequest,
  ListTodo,
  Pencil,
  Plus,
  Plug,
  RefreshCw,
  Search,
  Settings2,
  Terminal,
  TriangleAlert,
  Workflow,
  X,
  type LucideIcon,
} from "lucide-react";
import type { ProjectConfig } from "@xartifact/x-tinker-shared";
import { useLocale } from "../i18n/locale";
import type { MessageKey } from "../i18n/messages";
import { ProjectConfigForm, executionMode, type Section } from "../components/project-config-form";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { cn } from "../lib/utils";
import { trpc } from "../trpc";

const metrics = [
  ["runtime", "/", "runtimeErrors", Activity, "bg-warning-soft text-warning"],
  ["repository", "/repository-events", "repositoryEvents", GitPullRequest, "bg-info-soft text-info"],
  ["work", "/work", "workItemsLabel", ListTodo, "bg-accent text-primary"],
] as const;

type CatalogReturn = { projectId: string; search: string; target: string };

function ProjectOverview({ project, edit, remember, restore }: {
  project: ProjectConfig;
  edit: (key: Section) => void;
  remember: (target: string) => void;
  restore?: string;
}) {
  const rendered = useRouterState({ select: r => r.resolvedLocation?.pathname === "/projects" });
  const metricsNav = useRef<HTMLElement>(null);
  const statusNav = useRef<HTMLElement>(null);
  const pending = useRef(restore);
  const { t } = useLocale();
  const [copied, setCopied] = useState(false);
  const [manual, setManual] = useState(false);
  const namespaceId = useNamespace();
  const utils = trpc.useUtils();
  const connection = trpc.projects.connect.useMutation({
    onSuccess: async () => { await utils.projects.list.invalidate(); },
  });
  const binding = project.repairConnection;
  const changeConnection = (action: "enable" | "disable" | "preflight") =>
    connection.mutate({ id: project.id, namespaceId: project.namespaceId ?? "default", action });
  const [refreshing, setRefreshing] = useState(false);
  const overview = trpc.projects.overview.useQuery({ id: project.id, namespaceId }, {
    retry: (attempt, error) => error.data?.code !== "NOT_FOUND" && attempt < 1,
    refetchInterval: query => query.state.error?.data?.code !== "NOT_FOUND" &&
      query.state.data?.workByStatus.some(group => group.status === "running") ? 15000 : false,
  });
  const outsideScope = !!namespaceId && overview.error?.data?.code === "NOT_FOUND";
  const counts = overview.error ? undefined : overview.data;
  const shortcuts = (["received", "failed", "approved", "running", "pr_open"] as const).flatMap(status => {
    const total = counts?.workByStatus.find(group => group.status === status)?.total;
    return total ? [{ status, total }] : [];
  });
  // Wait for refreshed counts. A decision in the queue can remove the original shortcut.
  useLayoutEffect(() => {
    const target = pending.current;
    if (!target || !rendered || (target.startsWith("status-") && overview.isFetching)) return;
    const frame = requestAnimationFrame(() => {
      pending.current = undefined;
      if (document.activeElement !== document.body && document.activeElement?.id !== "content") return;
      const selector = `[data-metric="${CSS.escape(target)}"]`;
      const link = statusNav.current?.querySelector<HTMLAnchorElement>(selector)
        ?? metricsNav.current?.querySelector<HTMLAnchorElement>(selector)
        ?? metricsNav.current?.querySelector<HTMLAnchorElement>('[data-metric="work"]');
      link?.focus({ preventScroll: true });
      link?.scrollIntoView({ block: "center" });
    });
    return () => cancelAnimationFrame(frame);
  }, [rendered, overview.isFetching]);
  const connections = trpc.projects.connections.useQuery();
  const linked = connections.error ? undefined : connections.data?.filter((c) => c.projectId === project.id);
  const summary = connectionSummary(linked ?? []);
  const verified = summary.status === "connectionVerified";
  const connectionLabel = connections.error ? t("connectionUnavailable") : !connections.data ? t("loadingConnections")
    : summary.total < 2 ? t(summary.status)
    : [t("verifiedCount", { verified: summary.verified, total: summary.total }), !verified && t(summary.status)].filter(Boolean).join(" · ");
  const mode = executionMode(project);
  const config = trpc.appConfig.get.useQuery(undefined, { enabled: mode === "shared" });
  const sharedLabel = config.error ? "loadSettingsError" : !config.data ? "loadingSettings"
    : config.data.server.execution ? "sharedExecution" : "noSharedExecution";
  const workers = trpc.workers.list.useQuery({ id: project.id, namespaceId }, { enabled: mode === "worker" && !outsideScope, refetchInterval: 10000 });
  const selected = project.worker;
  const node = workers.error ? undefined : workers.data?.find(n => n.id === selected?.id);
  const policyStatus = selected && node?.policy?.[selected.agent];
  const workerState = workers.error ? t("nodesError") : !workers.data ? t("loadingNodes")
    : !node || !selected ? t("workerMissing")
    : node.pauseReason ? workerPauseText(node.pauseReason, t)
    : !node.agents.includes(selected.agent) ? t("agentMissing")
    : policyBlocked(policyStatus) ? policyText(policyStatus, t)
    : t(node.online ? "nodeOnline" : "nodeOffline");
  const workerLabel = [workerState, node?.name, selected?.id.slice(0, 8), selected?.agent].filter(Boolean).join(" · ");
  const executor = mode === "worker" ? workers : mode === "shared" ? config : undefined;
  const needsAttention = mode === "connect" ? !binding?.publish : executor && (executor.error || (executor.data && (mode === "worker"
    ? policyBlocked(policyStatus) || !node?.online || !!node.pauseReason || !selected || !node.agents.includes(selected.agent)
    : !config.data?.server.execution)));
  const integrations = [
    project.xcartProductId && "x-cart",
    binding && "App Connect",
    (mode === "shared" || mode === "custom") && "x-arbiter",
  ].filter(Boolean);
  const policy = project.ciFix ?? "off";
  async function copy() {
    try {
      await navigator.clipboard.writeText(project.id);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // The LAN preview may be served over HTTP without Clipboard API support.
      setManual(true);
    }
  }

  function option(section: Section, label: MessageKey, value: string, Icon: LucideIcon, verified = false) {
    const warning = (section === "execution" && needsAttention) ||
      (label === "repositoryConnection" && (connections.error || (summary.total > 0 && !verified)));
    return (
      <button
        type="button"
        onClick={() => edit(section)}
        className="group flex min-h-15 w-full items-center gap-3 px-4 py-3 text-left text-sm transition-colors hover:bg-muted sm:px-5"
      >
        <Icon className="size-4 shrink-0 text-muted-foreground group-hover:text-primary" />
        <span className="flex min-w-0 flex-1 flex-col gap-1 sm:flex-row sm:items-center sm:justify-between sm:gap-5">
          <span className="shrink-0 font-medium">{t(label)}</span>
          <span
            className={cn(
              "flex min-w-0 items-center gap-2 text-xs sm:text-sm",
              warning ? "text-warning" : verified ? "text-success" : "text-muted-foreground",
            )}
          >
            {warning && <TriangleAlert aria-hidden className="size-4 shrink-0" />}
            {verified && <CircleCheck className="size-4 shrink-0" />}
            <span aria-live={section === "execution" ? "polite" : undefined} className={section === "execution" || section === "issues" || label === "repositoryConnection" ? "text-left [overflow-wrap:anywhere] sm:text-right" : "truncate"} title={value}>
              {value}
            </span>
          </span>
        </span>
        <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
      </button>
    );
  }

  if (outsideScope) {
    return (
      <section role="alert" className="space-y-3 rounded-xl border bg-card p-5 text-sm">
        <h2 className="break-all text-base font-semibold">{project.name || project.id}</h2>
        <p className="text-muted-foreground">{t("projectScopeChanged")}</p>
        <Button disabled={refreshing} onClick={async () => {
          setRefreshing(true);
          try {
            await Promise.all([utils.namespaces.list.invalidate(), utils.projects.list.invalidate(), overview.refetch()]);
          } finally { setRefreshing(false); }
        }}>
          <RefreshCw aria-hidden className={cn("size-4", refreshing && "motion-safe:animate-spin")} />
          {t("reloadProjectList")}
        </Button>
      </section>
    );
  }
  return (
    <div className="min-w-0 space-y-6">
      <section className="rounded-2xl border bg-card p-4 shadow-[var(--xa-shadow)] sm:p-6">
        <div className="flex min-w-0 items-center gap-2 sm:gap-4">
          <div aria-hidden className="hidden sm:grid size-14 shrink-0 place-items-center rounded-2xl bg-linear-to-br from-primary to-primary/75 text-2xl font-semibold text-primary-foreground shadow-sm">
            {Array.from(project.name || project.id)[0]?.toUpperCase()}
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1">
              <h2 className="min-w-0 wrap-anywhere text-lg leading-tight font-semibold tracking-tight sm:text-2xl">
                {project.name || project.id}
              </h2>
              <Button
                variant="ghost"
                size="icon"
                className="shrink-0 text-muted-foreground"
                aria-label={t("renameProject")}
                onClick={() => edit("name")}
              >
                <Pencil />
              </Button>
            </div>
            {manual ? (
              <input
                aria-label={t("projectId")}
                readOnly
                autoFocus
                onFocus={(e) => e.target.select()}
                onBlur={() => setManual(false)}
                className="w-full text-xs font-mono"
                value={project.id}
              />
            ) : (
              <button
                onClick={copy}
                title={t("copyId")}
                className="flex min-h-8 max-w-full items-center gap-2 text-xs text-muted-foreground hover:text-primary"
              >
                <code className="truncate">{project.id}</code>
                {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
              </button>
            )}
          </div>
          <Button variant="ghost" size="icon" className="size-11 shrink-0 md:size-9"
            aria-label={t("refreshOverview")} title={t("refreshOverview")}
            aria-disabled={overview.isFetching} onClick={() => { if (!overview.isFetching) void overview.refetch(); }}>
            <RefreshCw aria-hidden className={cn(overview.isFetching && "motion-safe:animate-spin")} />
          </Button>
        </div>
        <span role="status" className="sr-only">{overview.isFetching ? t("loadingOverview") : ""}</span>
        <nav ref={metricsNav} aria-label={t("projectEvents")} aria-busy={overview.isFetching} className="mt-5 grid gap-2 min-[440px]:grid-cols-3 sm:gap-3">
          {metrics.map(([key, to, label, Icon, color]) => (
            <Link
              key={key}
              to={to}
              data-metric={key}
              onClick={() => remember(key)}
              search={{ projectId: project.id }}
              className="group min-w-0 focus-visible:outline-2 focus-visible:outline-ring rounded-xl border p-2.5 max-[440px]:flex max-[440px]:items-center max-[440px]:gap-3 transition hover:border-primary/50 hover:shadow-sm sm:p-4"
            >
              <div className="flex items-center justify-between gap-1">
                <span className={cn("grid size-8 place-items-center rounded-lg", color)}>
                  <Icon className="size-4" />
                </span>
                <ArrowUpRight className="hidden size-4 text-muted-foreground transition-transform group-hover:translate-x-0.5 group-hover:-translate-y-0.5 sm:block" />
              </div>
              <div className="truncate text-xl font-semibold tabular-nums max-[440px]:order-last max-[440px]:ml-auto min-[440px]:mt-3 sm:text-2xl">
                {overview.isLoading
                  ? <span aria-hidden className="block h-6 w-9 rounded bg-muted motion-safe:animate-pulse" />
                  : counts?.[key].toLocaleString() ?? "—"}
              </div>
              <div className="text-sm text-muted-foreground min-[440px]:mt-1">{t(label)}</div>
            </Link>
          ))}
        </nav>
        {shortcuts.length > 0 && (
          <nav ref={statusNav} aria-label={t("projectWorkLinks")} className="mt-3 flex flex-wrap gap-2">
            {shortcuts.map(({ status, total }) => (
              <Link key={status} data-metric={`status-${status}`} onClick={() => remember(`status-${status}`)}
                to="/work" search={{ projectId: project.id, status }}
                className="inline-flex min-h-11 max-w-full items-center gap-2 rounded-lg border px-3 text-sm hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring md:min-h-9">
                <span aria-hidden className={cn("size-2 rounded-full", status === "failed" ? "bg-destructive"
                  : status === "received" ? "bg-warning" : "bg-primary")} />
                {t(statuses[status])}
                <strong className="tabular-nums">{total.toLocaleString()}</strong>
                <ChevronRight aria-hidden className="size-3.5 text-muted-foreground" />
              </Link>
            ))}
          </nav>
        )}
        {overview.error && (
          <LoadError label={t("loadOverviewError")} retry={() => void overview.refetch()} busy={overview.isFetching} />
        )}
      </section>
      <section>
        <h3 className="mb-2.5 text-sm font-semibold">{t("eventSources")}</h3>
        <div className="divide-y overflow-hidden rounded-xl border bg-card">
          {option("repo", "repositoryUrl", project.repo.remote || t("addRepo"), GitBranch)}
          {Boolean(linked?.length || project.repo.remote || connections.error) &&
            option(
              "repo",
              "repositoryConnection",
              connectionLabel,
              Workflow,
              verified,
            )}
        </div>
      </section>
      <section>
        <h3 className="mb-2.5 text-sm font-semibold">{t("repairSettings")}</h3>
        <div className="divide-y overflow-hidden rounded-xl border bg-card">
          {option(
            "issues",
            "issuePolicy",
            project.issueRule
              ? [t("trustedIssue"), "#" + project.issueRule.authorId, project.issueRule.label,
                  !project.repo.remote ? t("issueNeedsRepo") : mode !== "worker" || !project.worker ? t("issueNeedsWorker") : null,
                ].filter(Boolean).join(" · ")
              : t("manualApproval"),
            CircleDot,
          )}
          {option(
            "policy",
            "ciFix",
            t(policy === "off" ? "ciFixOff" : policy === "approve" ? "ciFixApprove" : "ciFixDraftPr"),
            Workflow,
          )}
          <div role="group" aria-label={t("executorActions")}
            className={cn(needsAttention && "bg-warning-soft")}>
            {option(
              "execution",
              "repairEnvironment",
              mode === "worker"
                ? workerLabel
                : mode === "connect" ? binding?.publish
                  ? ["App Connect", binding.provider, binding.resource, binding.harness].join(" · ")
                  : t("connectNoPublish")
                : t(mode === "shared" ? sharedLabel : mode === "custom" ? "customExecution" : "noExecution"),
              Settings2,
            )}
            {executor && (
              <div className="flex flex-wrap items-center justify-end gap-x-3 px-4 pb-2 sm:px-5">
                <Button variant="ghost" size="sm" className="min-h-11 px-1 md:min-h-9"
                  aria-disabled={executor.isFetching}
                  onClick={() => { if (!executor.isFetching) void executor.refetch(); }}>
                  <RefreshCw aria-hidden className={cn(executor.isFetching && "motion-safe:animate-spin")} />
                  {t(executor.isFetching ? "checkingExecutor" : "checkExecutor")}
                </Button>
                <Link to="/settings" search={{ projectId: project.id, section: mode === "worker" ? "workers" : "execution" }}
                  className="inline-flex min-h-11 items-center gap-1 rounded px-1 text-xs font-medium text-primary hover:underline focus-visible:outline-2 focus-visible:outline-ring md:min-h-9">
                  {t(mode === "worker" ? "workerSettingsLink" : "sharedSettingsLink")}
                  <ArrowUpRight aria-hidden className="size-4" />
                </Link>
              </div>
            )}
          </div>
          {option(
            "checkout",
            "checkoutSettings",
            mode === "connect" ? t("connectNodePolicy") : project.verifyCommand || (mode === "worker" ? t("nodeVerification") : mode === "off" ? t("workerLocationHint") : project.repo.projectPath || t("optionalSetting")),
            Terminal,
          )}
        </div>
      </section>
      <details className="group overflow-hidden rounded-xl border bg-card">
        <summary className="flex cursor-pointer list-none items-center gap-3 px-4 py-4 text-sm hover:bg-muted">
          <Plug className="size-4 text-muted-foreground" />
          <span className="font-medium">{t("optionalIntegrations")}</span>
          <span className="ml-auto text-xs text-muted-foreground">{integrations.join(" · ")}</span>
          <ChevronRight className="size-4 text-muted-foreground transition-transform group-open:rotate-90" />
        </summary>
        <div className="border-t">
          <h3 className="px-4 pt-4 text-xs font-medium text-muted-foreground">{t("artifactIntegrations")}</h3>
          <div className="divide-y">
            <section className="space-y-2 px-4 py-3 text-sm [overflow-wrap:anywhere]" aria-label="App Connect">
              <h4 className="font-medium">App Connect</h4>
              <p className="text-muted-foreground">{t("connectPreflightOnly")}</p>
              {binding && <>
                <p>{binding.provider} · {binding.resource} · {binding.harness} · v{binding.version}</p>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  {t(!binding.publish ? "connectNoPublish" : mode === "connect" ? "connectInUse" : "connectReady")}
                </p>
              </>}
              <div className="flex flex-wrap gap-2">
                <Button variant="outline" disabled={connection.isPending}
                  onClick={() => changeConnection(binding ? "preflight" : "enable")}>
                  {t(binding ? "connectVerify" : "connectEnable")}
                </Button>
                {binding && <Button variant="ghost" disabled={connection.isPending}
                  onClick={() => changeConnection("disable")}>{t(mode === "connect" ? "connectStop" : "connectDisable")}</Button>}
              </div>
              {connection.isError ? <p role="alert" className="text-destructive">{t("connectError")}</p> :
                <p role="status">{connection.isPending ? t("connectBusy") :
                  connection.isSuccess ? t(connection.data ? "connectVerified" : "connectDisabled") : null}</p>}
            </section>
            {option("cart", "xcartProduct", project.xcartProductId || t("bindProduct"), ListTodo)}
          </div>
        </div>
      </details>
      <div className="flex justify-end">
        <Button
          variant="ghost"
          size="sm"
          className="text-muted-foreground hover:text-destructive"
          onClick={() => edit("remove")}
        >
          {t("removeProject")}
        </Button>
      </div>
    </div>
  );
}

export function ProjectsPage() {
  const { t } = useLocale();
  const namespaceId = useNamespace();
  const projects = trpc.projects.list.useQuery(namespaceId ? { namespaceId } : undefined);
  const [selectedId, setSelectedId] = useProjectFilter();
  const [editing, setEditing] = useState<{ section: Section; project?: ProjectConfig }>();
  // Keep private catalog text out of URLs and history.state, scoped to this tab and entry.
  const client = useQueryClient();
  const entry = useLocation({ select: location => location.state.__TSR_key });
  const cacheKey = ["catalogReturn", namespaceId, entry];
  const [saved, setSaved] = useState(() => entry ? client.getQueryData<CatalogReturn>(cacheKey) : undefined);
  const [search, updateSearch] = useState(saved?.search ?? "");
  function setSearch(value: string) {
    // An edit supersedes the earlier return point, including when the search is cleared.
    if (entry) client.removeQueries({ queryKey: cacheKey, exact: true });
    setSaved(undefined);
    updateSearch(value);
  }
  const [notice, setNotice] = useState<MessageKey>();
  const items = (projects.data ?? []).toSorted((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  const query = search.trim().toLowerCase();
  const visible = items.filter((p) =>
    [p.name, p.id, p.repo.remote].some((value) => value.toLowerCase().includes(query)),
  );
  const missing = !!selectedId && !query && !items.some(p => p.id === selectedId);
  const labels = new Set<string>();
  const duplicates = new Set<string>();
  for (const item of items) {
    const label = item.name || item.id;
    if (labels.has(label)) duplicates.add(label);
    labels.add(label);
  }
  const currentId = selectedId || (items.some(p => p.id === saved?.projectId) ? saved?.projectId : items[0]?.id);
  const selected = visible.find(p => p.id === currentId);
  const searchInput = useRef<HTMLInputElement>(null);
  const currentButton = useRef<HTMLButtonElement>(null);
  const catalog = useRef<HTMLUListElement>(null);
  // Reveal deep links and keyboard selections without scrolling the entire page.
  useLayoutEffect(() => {
    const list = catalog.current;
    const button = currentButton.current;
    if (!list) return;
    if (!button) {
      list.scrollTo(0, 0);
      return;
    }
    const bounds = list.getBoundingClientRect();
    const row = button.getBoundingClientRect();
    list.scrollBy({
      left: Math.min(0, row.left - bounds.left) + Math.max(0, row.right - bounds.right),
      top: Math.min(0, row.top - bounds.top) + Math.max(0, row.bottom - bounds.bottom),
    });
  }, [selected?.id, query, projects.data, projects.isError]);
  function clearSearch() {
    setSearch("");
    searchInput.current?.focus();
  }
  function selectProject(id: string) {
    setSelectedId(id);
    setNotice(undefined);
    setSearch("");
  }
  function edit(section: Section) {
    setNotice(undefined);
    setEditing({ section, project: section === "create" ? undefined : selected });
  }
  return (
    <div className="space-y-6">
      <header className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <h1 className="text-[32px] font-semibold tracking-tight">{t("projects")}</h1>
          {projects.data && !projects.isError && (
            <span className="rounded-full border bg-card px-2.5 py-0.5 text-sm tabular-nums text-muted-foreground">
              {items.length}
            </span>
          )}
        </div>
        <Button size="lg" className="px-4" onClick={() => edit("create")} disabled={!projects.data || projects.isError}>
          <Plus />
          {t("newProject")}
        </Button>
      </header>
      {projects.isLoading && <Loading label={t("loadingProjects")} />}
      {projects.error && (
        <LoadError label={t("loadProjectsError")} retry={() => void projects.refetch()} busy={projects.isFetching} />
      )}
      {projects.data && !projects.isError && (
        <div className="grid min-w-0 items-start gap-5 lg:grid-cols-[minmax(14rem,1fr)_minmax(0,2.6fr)] lg:gap-8">
          <section aria-label={t("projectCatalog")} className="min-w-0 space-y-3">
            <div className="relative">
              <Search
                aria-hidden="true"
                className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground"
              />
              <Input
                ref={searchInput}
                type="search"
                className="h-10 border-border bg-card px-9 [&::-webkit-search-cancel-button]:hidden"
                onKeyDown={event => {
                  if (event.nativeEvent.isComposing) return;
                  if (event.key === "Escape") clearSearch();
                  if (event.key === "ArrowDown" && visible.length) {
                    event.preventDefault();
                    catalog.current?.querySelector("button")?.focus();
                  }
                  if (event.key === "Enter" && query && visible[0]) {
                    event.preventDefault();
                    selectProject(visible[0].id);
                  }
                }}
                aria-label={t("searchProjects")}
                placeholder={t("searchProjectsPlaceholder")}
                value={search}
                onChange={(e) => {
                  setSearch(e.target.value);
                  setNotice(undefined);
                }}
              />
              {search && (
                <Button type="button" size="icon" variant="ghost" className="absolute top-0.5 right-0.5"
                  aria-label={t("clearProjectSearch")} onClick={clearSearch}>
                  <X aria-hidden />
                </Button>
              )}
            </div>
            <p role="status" className="empty:hidden px-1 text-xs text-muted-foreground">
              {query && t("projectMatches", { count: visible.length })}
            </p>
            <ul
              ref={catalog}
              className="max-h-[min(32dvh,15rem)] space-y-1 overflow-y-auto rounded-xl border bg-card p-1 empty:hidden lg:max-h-[68vh]"
              onKeyDown={event => {
                if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
                const rows = Array.from(event.currentTarget.querySelectorAll("button"));
                const index = rows.findIndex(row => row === event.target);
                if (index < 0) return;
                if (event.key === "Escape") {
                  event.preventDefault();
                  searchInput.current?.focus();
                  return;
                }
                const next = event.key === "Home" ? 0 : event.key === "End" ? rows.length - 1
                  : event.key === "ArrowUp" ? index - 1 : event.key === "ArrowDown" ? index + 1 : undefined;
                if (next === undefined) return;
                event.preventDefault();
                if (next < 0) searchInput.current?.focus();
                else rows[next]?.focus();
              }}
            >
              {visible.map((p) => (
                <li key={p.id} className="min-w-0">
                  <button
                    aria-pressed={selected?.id === p.id}
                    type="button"
                    ref={selected?.id === p.id ? currentButton : undefined}
                    onClick={() => selectProject(p.id)}
                    className={cn(
                      "flex min-h-11 w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-sm hover:bg-muted",
                      selected?.id === p.id && "bg-accent font-semibold text-primary hover:bg-accent",
                    )}
                  >
                    <FolderGit2 className="size-4 shrink-0" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate" title={p.name || p.id}>{p.name || p.id}</span>
                      {((p.name && p.name !== p.id) || duplicates.has(p.name || p.id)) && (
                        <span className="block truncate font-mono text-xs font-normal text-foreground" title={p.id}>
                          {duplicates.has(p.name || p.id) ? "ID · " : ""}{p.id}
                        </span>
                      )}
                    </span>
                    {selected?.id === p.id && <Check aria-hidden className="size-4 shrink-0" />}
                  </button>
                </li>
              ))}
            </ul>
          </section>
          <div className="min-w-0">
            {notice === "reviewExistingProject" ? (
              <p role="status" className="mb-3 rounded-lg bg-muted px-3 py-2 text-sm">{t(notice)}</p>
            ) : notice && (
              <p role="status" className="mb-3 flex items-center gap-2 text-sm text-success">
                <CircleCheck className="size-4" />
                {t(notice)}
              </p>
            )}
            {selected ? (
              <ProjectOverview key={selected.id} project={selected} edit={edit}
                restore={saved?.projectId === selected.id ? saved.target : undefined}
                remember={target => {
                  if (entry) client.setQueryData<CatalogReturn>(cacheKey, { projectId: selected.id, search, target });
                }} />
            ) : (
              <div className="space-y-4 rounded-2xl border border-dashed p-12 text-center text-sm text-muted-foreground">
                <FolderGit2 className="mx-auto size-9 text-primary" />
                <p>{t(missing ? "projectUnavailable" : !query ? "projectEmpty"
                  : visible.length ? "selectProjectMatch" : "noMatchingProjects")}</p>
                <Button variant="outline" onClick={() => missing ? setSelectedId("") : query ? clearSearch() : edit("create")}>
                  {t(missing || query ? "clearFilters" : "newProject")}
                </Button>
              </div>
            )}
          </div>
        </div>
      )}
      {editing && (
        <ProjectConfigForm
          {...editing}
          projects={items}
          close={() => setEditing(undefined)}
          onSaved={(id, message) => {
            setSelectedId(id);
            setNotice(message);
            setEditing(undefined);
            setSearch("");
          }}
        />
      )}
    </div>
  );
}
