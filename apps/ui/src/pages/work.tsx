import { CartImport } from "../components/cart-import";
import { useNamespace, useOpenAllProjects } from "../components/namespaces";
import { useWorkOrigin } from "../lib/work-origin";
import { ListSearch, useListSearch } from "../components/list-search";
import { PageFooter } from "../components/page-footer";
import { projectLabels } from "../lib/project-filter";
import * as Dialog from "@radix-ui/react-dialog";
import { useCanGoBack, useLocation, useRouter, useNavigate, useSearch, Link, useParams } from "@tanstack/react-router";
import { Loading, LoadError } from "../components/query-feedback";
import { workerPauseText } from "../lib/worker-status";
import {RunProgress} from "../components/workers";
import { statuses, decisionNotice, type WorkDecision } from "../lib/work-status";
import { useLocale } from "../i18n/locale";
import type { MessageKey } from "../i18n/messages";
import { useEffect, useRef, useState } from "react";
import { TRPCClientError } from "@trpc/client";
import { ArrowLeft, Copy, ArrowUpRight, ChevronDown, Layers, ListTodo, RefreshCw } from "lucide-react";
import type { WorkItemSource, WorkItemStatus } from "@xartifact/x-tinker-shared";
import { Button } from "../components/ui/button";
import { cn } from "../lib/utils";
import { parseQueueSearch, parseWorkSearch } from "../lib/queue-search";
import { WorkHistory } from "../components/work-history";
import { trpc } from "../trpc";

const sources: Record<WorkItemSource, MessageKey> = {
  runtime: "runtimeEvents",
  ci_run: "ciRun",
  issue: "issue",
  xcart_task: "xcartTask",
};
const statusColor: Record<WorkItemStatus, string> = {
  received: "bg-warning-soft text-warning",
  approved: "bg-success-soft text-success",
  running: "bg-accent text-accent-foreground",
  merged:"bg-success-soft text-success",pr_closed:"bg-muted text-muted-foreground",
  pr_open: "bg-success-soft text-success",
  failed: "bg-danger-soft text-destructive",
  rejected: "bg-muted text-muted-foreground",
  superseded: "bg-muted text-muted-foreground",
};
function RunReferences({ id, invocationId }: { id: string; invocationId: string }) {
  const { t } = useLocale();
  const namespaceId = useNamespace();
  const request = trpc.work.references.useMutation({ gcTime: 0, retry: false });
  const visible = request.isSuccess && request.variables.namespaceId === namespaceId;
  return (
    <div>
      <Button variant="outline" size="sm" disabled={request.isPending} aria-expanded={visible}
        onClick={() => visible ? request.reset() : request.mutate({ id, invocationId, namespaceId })}>
        {t(visible ? "hideReferences" : "viewReferences")}
      </Button>
      <div role="status" className="mt-1">
        {request.isPending && t("connectBusy")}
        {request.isError && t("referencesUnavailable")}
        {visible && (request.data.length ? <ul>{request.data.map(({ kind, id }) => (
          <li key={kind + id}>{t(kind === "trace" ? "traceRef" : kind === "session" ? "sessionRef" : "workspaceRef")} · <code>{id}</code></li>
        ))}</ul> : t("referencesEmpty"))}
      </div>
    </div>
  );
}

function connectWarning(error: string | null) {
  return error?.startsWith("App Connect outcome unknown.") || error?.startsWith("Cannot confirm App Connect execution.");
}

const connectPhases = {
  pending: "connectPending",
  accepted: "connectAccepted",
  running: "workRunning",
  failed: "workFailed",
  succeeded: "connectSucceeded",
} as const;
const filterClass = "min-h-11 w-full appearance-none truncate rounded-md border border-input bg-card pr-8 pl-3 text-sm focus-visible:outline-2 focus-visible:outline-ring md:min-h-9";

function PastRuns({ id, runs, currentIsWorker }: {
  id: string;
  runs: { runId: string; finishedAt: string; error: string | null }[];
  currentIsWorker: boolean;
}) {
  const { t, formatDate } = useLocale();
  const [expanded, setExpanded] = useState(false);
  return (
    <details className="my-2 text-xs" onToggle={(event) => setExpanded(event.currentTarget.open)}>
      <summary className="cursor-pointer">{t("pastRuns")}</summary>
      {runs.map((run) => (
        <p className="break-words" key={run.runId}>{formatDate(run.finishedAt)} · {run.runId} · {run.error}</p>
      ))}
      {expanded && !currentIsWorker && runs.some((run) => run.runId.startsWith("worker-")) && (
        <RunProgress id={id} />
      )}
    </details>
  );
}

function SourceEvent({ id }: { id: string }) {
  const { t, formatDate } = useLocale();
  const query = trpc.events.get.useQuery({ id, namespaceId: useNamespace() });
  if (query.isLoading) return <Loading label={t("loadingEvents")} />;
  if (query.error || !query.data)
    return <LoadError label={t("loadEventsError")} retry={() => void query.refetch()} busy={query.isFetching} />;
  const event = query.data;
  return (
    <section className="min-w-0 space-y-3 border-t p-4 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold">{t("sourceEvent")}</h2>
        <time dateTime={event.timestamp} className="text-xs text-muted-foreground">{formatDate(event.timestamp)}</time>
      </div>
      <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{event.message}</p>
      <pre tabIndex={0} aria-label={t("stackTrace")} role="region"
        className="max-h-64 overflow-auto rounded-lg bg-muted p-3 text-xs leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]">
        {event.stackTrace}
      </pre>
    </section>
  );
}

function ShareWorkLink({ project }: { project: string }) {
  const address = new URL(window.location.pathname, window.location.origin);
  const encodedProject = new URL(window.location.href).searchParams.get("projectId");
  if (project && encodedProject) address.searchParams.set("projectId", encodedProject);
  const { t } = useLocale();
  const [mode, setMode] = useState<"idle" | "copied" | "manual">("idle");
  useEffect(() => {
    if (mode !== "copied") return;
    const timeout = setTimeout(() => setMode("idle"), 2200);
    return () => clearTimeout(timeout);
  }, [mode]);
  async function copy() {
    try {
      await navigator.clipboard.writeText(address.href);
      setMode("copied");
    } catch {
      setMode("manual");
    }
  }
  return mode === "manual" ? (
    <label className="grid min-w-0 grow gap-1 text-xs">
      {t("manualLink")}
      <input className="min-w-0 rounded-md border bg-card p-2 text-base" readOnly autoFocus
        value={address.href} onFocus={e => e.currentTarget.select()} />
    </label>
  ) : (
    <Button variant="outline" size="sm" onClick={copy}>
      <Copy aria-hidden /><span aria-live="polite">{t(mode === "copied" ? "linkCopied" : "copyWorkLink")}</span>
    </Button>
  );
}

export function WorkPage() {
  const { t, formatDate } = useLocale();
  const router = useRouter();
  const origin = useLocation({ select: location => location.state.workOrigin });
  const canGoBack = useCanGoBack();
  const { workId } = useParams({ strict: false });
  const utils = trpc.useUtils();
  const navigate = useNavigate();
  const queueOrigin = useWorkOrigin("queue");
  const field = useListSearch("work");
  const { query, searching } = field;
  const filters = parseWorkSearch(useSearch({ strict: false }));
  const { projectId: project = "", source = "", status = "" } = filters;
  function updateFilters(patch: Record<string, string>) {
    void navigate({ to: "/work", search: parseQueueSearch({ ...filters, ...patch }), replace: true });
  }
  function clearFilters() {
    field.clear();
    void navigate({ to: "/work", search: {}, replace: true });
  }
  const [acting, setActing] = useState<string>();
  const scope = JSON.stringify([project, source, status, workId, field.search]);
  const [feedback, setFeedback] = useState<{
    scope: string; id: string; title: string; projectId: string;
    version?: string; notice?: MessageKey; error?: MessageKey;
  }>();
  useEffect(() => {
    if (feedback && feedback.scope !== scope) setFeedback(undefined);
  }, [scope, feedback]);
  const result = !acting && feedback?.scope === scope ? feedback : undefined;
  const resultPanel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!result) return;
    // Leave focus alone if the operator already moved to another control.
    const active = document.activeElement;
    if (active !== document.body && active?.id !== "content") return;
    resultPanel.current?.focus({ preventScroll: true });
    resultPanel.current?.scrollIntoView({ block: "nearest" });
  }, [result]);
  const namespaceId = useNamespace();
  const openAll = useOpenAllProjects();
  const outsideQueue = !workId && !!namespaceId && source === "unbound";
  const projects = trpc.projects.list.useQuery(namespaceId ? { namespaceId } : undefined);
  const detail = trpc.work.get.useQuery({ id: workId ?? "", namespaceId }, {
    enabled: !!workId,
    retry: false,
    refetchInterval: q => q.state.data?.status === "running" ? 5000 : false,
  });
  const queue = trpc.work.page.useInfiniteQuery({
    namespaceId,
    search: query || undefined,
    projectId: source === "unbound" ? undefined : project || undefined,
    unbound: source === "unbound",
    source: source === "unbound" ? "xcart_task" : source || undefined,
    status: status || undefined,
  }, {
    enabled: !workId && !searching && !outsideQueue,
    refetchInterval: q => q.state.data?.pages.some(p => p.items.some(i => i.status === "running")) ? 5000 : false,
    getNextPageParam: page => page.nextCursor ?? undefined,
  });
  const work = workId ? detail : queue;
  const approve = trpc.work.approve.useMutation();
  const reject = trpc.work.reject.useMutation();
  const dispatch = trpc.work.dispatch.useMutation();
  const retry = trpc.work.retry.useMutation();
  const bind = trpc.work.bind.useMutation();
  const unavailable = workId && (detail.error?.data?.code === "NOT_FOUND" || detail.error?.data?.code === "BAD_REQUEST"
    || (detail.data && project && detail.data.projectId !== project));
  const rows = workId
    ? detail.data && !unavailable ? [detail.data] : []
    : searching || outsideQueue ? [] : queue.data?.pages.flatMap(page => page.items) ?? [];
  const cancelButton = useRef<HTMLButtonElement>(null);
  const [target, setTarget] = useState<{
    item: typeof rows[number]; project: string; scope: string; opener: HTMLButtonElement;
  }>();
  const selected = target?.scope === scope ? target : undefined;
  const check = trpc.work.get.useQuery({ id: selected?.item.id ?? "", namespaceId }, {
    enabled: !!selected,
    retry: false,
    refetchInterval: selected ? 5000 : false,
  });
  const changed = selected && (
    check.error?.data?.code === "NOT_FOUND" ||
    rows.find(row => row.id === selected.item.id)?.decisionVersion !== selected.item.decisionVersion ||
    (check.data && check.data.decisionVersion !== selected.item.decisionVersion)
  );
  useEffect(() => {
    if (target && target.scope !== scope) setTarget(undefined);
  }, [target, scope]);
  const names = projectLabels(projects.error ? undefined : projects.data, [project, ...rows.map(item => item.projectId)]);
  const filtered = Boolean(field.search || project || source || status);
  const readOnly = work.isError || projects.isError;
  const busy = acting !== undefined || readOnly || projects.isLoading;

  function refresh() {
    setFeedback(undefined);
    void projects.refetch();
    void work.refetch();
  }

  async function decide(id: string, decision: WorkDecision, projectId?: string) {
    const item = rows.find(row => row.id === id);
    if (busy || !item) return;
    const context = { scope, id, title: item.title, projectId: item.projectId };
    setActing(id);
    setFeedback(undefined);
    try {
      const snapshot = { id, version: item.decisionVersion, namespaceId };
      const result = decision === "bind"
        ? await bind.mutateAsync({ ...snapshot, projectId })
        : await ({ approve, reject, retry, dispatch })[decision].mutateAsync(snapshot);
      const outcome = decisionNotice(decision, result);
      setFeedback(result && outcome !== "workUnconfirmed"
        ? { ...context, projectId: result.projectId, version: result.decisionVersion, notice: outcome }
        : { ...context, error: "workUnconfirmed" });
    } catch (failure) {
      const code = failure instanceof TRPCClientError ? failure.data?.code : undefined;
      const conflict = decision === "bind" ? "bindConflict"
        : decision === "dispatch" || decision === "retry" ? "dispatchConflict" : "workConflict";
      if (namespaceId && code === "NOT_FOUND") {
        setFeedback({ ...context, error: "workOutsideScope" });
        await Promise.all([utils.namespaces.list.invalidate(), utils.projects.list.invalidate()]);
      } else {
        setFeedback({ ...context, error: code === "NOT_FOUND" ? "workMissing" : code === "CONFLICT" ? conflict : "workUnconfirmed" });
      }
    } finally {
      await Promise.all([
        utils.work.page.invalidate(), utils.work.get.invalidate({ id }), utils.events.repair.invalidate(),
        utils.repositoryEvents.page.invalidate(), utils.repositoryEvents.get.invalidate(), utils.projects.overview.invalidate(),
      ]);
      setActing(undefined);
    }
  }

  const resultRow = result && rows.find(row => row.id === result.id);
  const notice = result?.version && resultRow && resultRow.decisionVersion !== result.version
    ? "workUpdated" : result?.notice;
  const resultMessage = result && (
    <div ref={resultPanel} tabIndex={-1} role={result.error ? "alert" : "status"}
      className={cn("flex min-w-0 flex-wrap items-center gap-2 px-4 py-3 text-sm focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
        resultRow && "col-span-full rounded-lg",
        result.error ? "bg-danger-soft text-destructive"
          : notice === "workApprovedBlocked" ? "bg-warning-soft text-warning"
          : notice === "workQueued" || notice === "workUpdated" ? "bg-info-soft text-info"
          : "bg-success-soft text-success")}>
      <div className="min-w-0 flex-1 basis-48 [overflow-wrap:anywhere]">
        {!resultRow && <p className="line-clamp-2 font-medium">{result.title}</p>}
        <span>{t(result.error ?? notice ?? "workUpdated")}</span>
      </div>
      {!resultRow && !workId && result.error !== "workMissing" && (
        <Link to="/work/$workId" params={{ workId: result.id }} state={queueOrigin(result.id)}
          search={{ ...filters, projectId: result.projectId || undefined }}
          className="inline-flex min-h-11 items-center gap-1 font-medium underline underline-offset-4 md:min-h-8">
          {t("viewWork")}<ArrowUpRight aria-hidden className="size-4" />
        </Link>
      )}
      {workId && result.error === "workOutsideScope" && openAll && (
        <Button variant="outline" className="text-foreground" onClick={openAll}>{t("openAllProjects")}</Button>
      )}
      {result.error && <Button variant="outline" size="sm" className="text-foreground" onClick={refresh}>{t("refresh")}</Button>}
    </div>
  );

  return (
    <div className="space-y-6">
      {workId && (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <Button asChild variant="link" className="min-h-11 px-0">
            {canGoBack && origin ? (
              <button type="button" onClick={() => router.history.back()}>
                <ArrowLeft aria-hidden />{t(origin.page === "runtime" ? "backToRuntime" : origin.page === "repository" ? "backToRepository" : "backToWork")}
              </button>
            ) : (
              <Link to="/work" search={filters}>
                <ArrowLeft aria-hidden />{t("backToWork")}
              </Link>
            )}
          </Button>
          {rows.length > 0 && <ShareWorkLink key={workId} project={project} />}
        </div>
      )}
      <header className="flex items-start justify-between gap-4 sm:items-end">
        <div className="min-w-0">
          <h1 className="text-[32px] font-semibold leading-tight tracking-tight">{t(workId ? "workDetail" : "workQueue")}</h1>
          {!workId && <p className="mt-2 text-sm text-muted-foreground">{t("workIntro")}</p>}
        </div>
        <Button variant="outline" aria-label={t("refreshWork")} className="size-11 shrink-0 bg-card p-0 sm:w-auto sm:px-4 md:h-9" onClick={refresh} disabled={outsideQueue || searching || work.isFetching}>
          <RefreshCw aria-hidden="true" className={cn(work.isFetching && "motion-safe:animate-spin")} />
          <span className="hidden sm:inline">{t("refresh")}</span>
        </Button>
      </header>

      {!workId && !outsideQueue && <CartImport key={JSON.stringify([namespaceId,project])} namespaceId={namespaceId} project={project} names={names} refresh={refresh}/>}
      <section aria-label={t("workQueue")} aria-busy={!outsideQueue && (searching || work.isLoading)} className="overflow-hidden rounded-lg border bg-card shadow-[var(--xa-shadow)]">
        {!workId && <div className="grid grid-cols-2 items-center gap-2.5 border-b p-3 sm:p-4 xl:flex">
          <ListSearch field={field} label={t("searchWork")} placeholder={t("searchWorkPlaceholder")} />
          <div className="col-span-2 flex min-w-0 items-center gap-2 xl:flex-1">
            <div className="relative min-w-0 flex-1">
              <select aria-label={t("filterProject")} className={filterClass} disabled={source === "unbound"} value={source === "unbound" ? "" : project} onChange={(event) => updateFilters({ projectId: event.target.value })}>
                <option value="">{t("allProjects")}</option>
                {Array.from(names, ([id, name]) => <option key={id} value={id}>{name}</option>)}
              </select>
              <ChevronDown aria-hidden="true" className="pointer-events-none absolute top-1/2 right-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
            </div>
            {filtered && (
              <Button variant="ghost" size="sm" className="px-2 text-primary" onClick={clearFilters}>
                {t("clearFilters")}
              </Button>
            )}
          </div>
          <div className="relative min-w-0 xl:w-40">
            <select aria-label={t("filterWorkSource")} className={filterClass} value={source} onChange={(event) => updateFilters({ source: event.target.value })}>
              <option value="">{t("allSources")}</option>
              <option value="unbound">{t("unboundTasks")}</option>
              {Object.entries(sources).map(([key, label]) => <option key={key} value={key}>{t(label)}</option>)}
            </select>
            <ChevronDown aria-hidden="true" className="pointer-events-none absolute top-1/2 right-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
          </div>
          <div className="relative min-w-0 xl:w-40">
            <select aria-label={t("filterWorkStatus")} className={filterClass} value={status} onChange={(event) => updateFilters({ status: event.target.value })}>
              <option value="">{t("allStatuses")}</option>
              {Object.entries(statuses).map(([key, label]) => <option key={key} value={key}>{t(label)}</option>)}
            </select>
            <ChevronDown aria-hidden="true" className="pointer-events-none absolute top-1/2 right-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
          </div>
        </div>}

        {!resultRow && resultMessage}

        {outsideQueue && (
          <div className="flex min-h-56 flex-col items-center justify-center gap-3 px-5 py-8 text-center">
            <Layers aria-hidden className="size-6 text-primary" />
            <p role="status" className="max-w-sm text-sm text-muted-foreground">{t("unboundScopeHint")}</p>
            <Button onClick={openAll}>{t("openAllProjects")}</Button>
          </div>
        )}
        {!outsideQueue && (searching || work.isLoading) && <Loading label={t("loadingWork")} />}
        {unavailable && result?.error !== "workOutsideScope" && (
          <div role="alert" className="flex flex-wrap items-center gap-3 bg-warning-soft p-5 text-sm text-warning">
            {t("unavailableWork")}
            {namespaceId && !project && openAll && detail.error?.data?.code === "NOT_FOUND" && (
              <Button variant="outline" className="text-foreground" onClick={openAll}>{t("retryAcrossProjects")}</Button>
            )}
          </div>
        )}
        {!searching && !unavailable && ((work.error && (workId || !queue.isFetchNextPageError)) || projects.error) && (
          <LoadError label={t(rows.length ? "workReadOnly" : work.error ? "loadWorkError" : "loadConfiguredProjectsError")} retry={refresh} busy={work.isFetching || projects.isFetching} />
        )}

        {!outsideQueue && !workId && !searching && !work.isLoading && !work.error && !projects.error && rows.length === 0 && (
          <div className="flex min-h-64 flex-col items-center justify-center gap-3 px-5 py-10 text-center">
            <span className="grid size-11 place-items-center rounded-lg bg-accent text-accent-foreground">
              <ListTodo aria-hidden="true" className="size-5" />
            </span>
            <p className="font-semibold">{t(filtered ? "noMatchingWork" : "noWork")}</p>
            {!filtered && (
              <>
                <p className="text-sm text-muted-foreground">{t("workEmpty")}</p>
                <Button asChild variant="outline"><Link to="/">{t("runtimeErrors")}</Link></Button>
              </>
            )}
          </div>
        )}

        {rows.length > 0 && (
          <>
            <ul className="divide-y">
              {rows.map((item) => (
                <li key={item.id} data-page-row tabIndex={-1} className="grid min-w-0 gap-3 px-4 py-3 text-sm md:grid-cols-[minmax(0,1fr)_auto] md:items-start">
                  {resultRow?.id === item.id && resultMessage}
                  <div className="min-w-0">
                    {acting === item.id && <p role="status" className="mb-2 font-medium text-primary">{t("processing")}</p>}
                    <div className="flex items-center gap-3">
                      <p className="min-w-0 text-xs text-muted-foreground [overflow-wrap:anywhere]">
                        {t(sources[item.source])} · {item.projectId ? names.get(item.projectId) : t("unboundTasks")} {item.xcartProductId}
                      </p>
                      {!workId && (
                        <Link to="/work/$workId" params={{ workId: item.id }} data-event-id={item.id}
                          state={queueOrigin(item.id)}
                          search={source === "unbound" ? { ...filters, projectId: undefined } : filters}
                          className="inline-flex min-h-10 shrink-0 items-center text-xs font-medium text-primary hover:underline md:min-h-7">
                          {t("viewWork")}<span className="sr-only"> · {item.title}</span>
                        </Link>
                      )}
                    </div>
                    <div className={workId ? "mb-3 text-lg font-semibold" : undefined}>
                      {item.url ? (
                        <a
                          href={item.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          aria-label={t("openWorkItem", { title: item.title })}
                          className="group mt-1 flex min-h-9 w-fit max-w-full items-center gap-2 rounded-sm font-medium hover:text-primary focus-visible:outline-2 focus-visible:outline-ring"
                        >
                          <span className={cn("[overflow-wrap:anywhere]", !workId && "line-clamp-2")}>{item.title}</span>
                          <ArrowUpRight aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground group-hover:text-primary" />
                        </a>
                      ) : (
                        <p className={cn("mt-1 font-medium [overflow-wrap:anywhere]", !workId && "line-clamp-2")}>{item.title}</p>
                      )}
                    </div>
                    {item.source === "issue" && item.body && (workId || item.status === "received" || item.status === "approved") && (
                      <p className="my-2 max-h-48 overflow-auto whitespace-pre-wrap text-sm [overflow-wrap:anywhere]">{item.body}</p>
                    )}
                    <p className="flex flex-wrap gap-x-2 gap-y-1 text-xs text-muted-foreground">
                      {item.branch && <span className="[overflow-wrap:anywhere]">{item.branch}</span>}
                      {item.commitSha && <code title={item.commitSha} className="font-mono [overflow-wrap:anywhere]">{workId ? item.commitSha : item.commitSha.slice(0, 12)}</code>}
                      {item.workflowName && <span>{item.workflowName}{item.runId && ` · #${item.runId}`}</span>}
                    </p>
                    {item.sourceEventId && <p className="text-xs text-muted-foreground">{t("sourceEvent")} · {item.sourceEventId}</p>}
                    {item.connectRun && workId && (
                      <section aria-label="App Connect" className="my-3 min-w-0 space-y-3 rounded-xl border bg-muted/30 p-3 text-sm [overflow-wrap:anywhere]">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <h2 className="font-semibold">App Connect</h2>
                          <span role="status" className="text-xs font-medium">
                            {t(connectPhases[item.connectRun.phase])} · {t("connectRevision", { revision: item.connectRun.revision })}
                          </span>
                        </div>
                        <p>{item.connectRun.provider} · {item.connectRun.resource} · {item.connectRun.harness}</p>
                        {item.status === "running" && (!item.connectRun.invocationId || connectWarning(item.error)) && (
                          <p className="rounded-lg bg-warning-soft p-3 text-sm leading-relaxed text-warning">
                            {t(item.connectRun.invocationId ? "connectUnconfirmed" : "connectUnknown")}
                          </p>
                        )}
                        <dl className="grid gap-3 text-xs sm:grid-cols-2">
                          {([
                            ["connectAttempt", item.connectRun.attemptId],
                            ["connectInvocation", item.connectRun.invocationId],
                            ["connectApproval", item.connectRun.approvalId],
                            ["connectBinding", item.connectRun.connection],
                          ] as const).map(([label, value]) => (
                            <div key={label} className="min-w-0 space-y-1">
                              <dt className="text-muted-foreground">{t(label)}</dt>
                              <dd className="select-all font-mono">{value ?? t("connectAwaitingId")}</dd>
                            </div>
                          ))}
                        </dl>
                        {item.connectRun.invocationId && <RunReferences key={item.id + item.connectRun.invocationId}
                          id={item.id} invocationId={item.connectRun.invocationId} />}
                      </section>
                    )}
                    {item.dispatchRunId?.startsWith("worker-") && (
                      <RunProgress key={item.status} id={item.id} currentRunId={item.dispatchRunId} currentPrUrl={item.prUrl}
                        activeRunId={item.status === "running" ? item.dispatchRunId : undefined} readOnly={readOnly} />
                    )}
                    {item.approvalRule && <p className="text-xs text-muted-foreground">GitHub · {item.approvalRule.authorId} · {item.approvalRule.label} · {item.approvalRule.agent}</p>}
                    {!workId && <WorkHistory id={item.id} updatedAt={item.updatedAt} />}
                    {item.status === "received" && item.previousRuns.at(-1)?.error === "issue_unverified" && (
                      <p role="alert" className="text-sm text-destructive">{t("issueUnverified")}</p>
                    )}
                    {item.previousRuns.length > 0 && (
                      <PastRuns id={item.id} runs={item.previousRuns} currentIsWorker={!!item.dispatchRunId?.startsWith("worker-")} />
                    )}
                    {item.source === "xcart_task" && !item.projectId && (
                      <form key={item.decisionVersion} className="mt-2 flex flex-wrap gap-2" onSubmit={(event) => {
                        event.preventDefault();
                        const selected = new FormData(event.currentTarget).get("project");
                        void decide(item.id, "bind", selected ? String(selected) : undefined);
                      }}>
                        <select disabled={busy} className={filterClass} name="project" aria-label={t("bindProject")}>
                          <option value="">{t("matchProduct")}</option>
                          {!projects.error && projects.data?.map((p) => <option key={p.id} value={p.id}>{names.get(p.id)}</option>)}
                        </select>
                        <Button disabled={busy} type="submit">{t("bindProject")}</Button>
                      </form>
                    )}
                    {item.prUrl && (
                      <a
                        href={item.prUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        title={t("openPullRequest")}
                        className="mt-1 inline-flex min-h-9 max-w-full items-center gap-1.5 rounded-sm text-xs font-medium text-primary hover:underline focus-visible:outline-2 focus-visible:outline-ring"
                      >
                        <span className="truncate [overflow-wrap:anywhere]">{item.prUrl}</span>
                        <ArrowUpRight aria-hidden="true" className="size-3.5 shrink-0" />
                      </a>
                    )}
                    {item.error && !(workId && item.connectRun && item.status === "running" && connectWarning(item.error)) && (
                      <div className="mt-2 rounded-lg bg-warning-soft p-3 text-sm leading-relaxed text-warning [overflow-wrap:anywhere]">
                        {connectWarning(item.error) ? t(item.connectRun?.invocationId ? "connectUnconfirmed" : "connectUnknown")
                          : item.error === "verify_changed" ? t("verifyChanged")
                          : item.error === "repository_unverified" ? t("repositoryUnverified")
                          : item.error === "review_unverified" ? t("reviewUnverified") : workerPauseText(item.error, t)}
                        {item.projectId && item.error.startsWith("Dispatch is off.") && (
                          <Link to="/projects" search={{ projectId: item.projectId }}
                            className="mt-1 block w-fit font-medium underline underline-offset-4">{t("openProjectSettings")}</Link>
                        )}
                      </div>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-2 md:flex-col md:items-end">
                    <span className={cn("rounded-full px-2.5 py-1 text-xs font-medium", statusColor[item.status])}>{t(statuses[item.status])}</span>
                    <time dateTime={item.updatedAt} className="text-xs text-muted-foreground tabular-nums">{formatDate(item.updatedAt)}</time>
                    {item.status === "received" && (
                      <p className="w-full text-xs leading-relaxed text-muted-foreground md:max-w-52 md:text-right">
                        {t(item.source === "xcart_task" ? "cartApprovalEffect" : "approvalEffect")}
                      </p>
                    )}
                    <div className="flex flex-wrap gap-2">
                      {item.source !== "xcart_task" && item.status === "approved" && (
                        <Button disabled={busy} onClick={() => void decide(item.id, "dispatch")}>{t("dispatchWork")}</Button>
                      )}
                      {item.source !== "xcart_task" && item.status === "failed" && item.dispatchRunId && (
                        <Button disabled={busy} onClick={() => void decide(item.id, "retry")}>{t("retry")}</Button>
                      )}
                      {item.status === "received" && (
                        <Button className="min-h-11 md:min-h-9" disabled={busy} onClick={() => void decide(item.id, "approve")}>{t("approveWork")}</Button>
                      )}
                      {(item.status === "received" || item.status === "approved") && (
                        <Button variant="outline" className="min-h-11 md:min-h-9" disabled={busy}
                          aria-haspopup="dialog" onClick={event => setTarget({
                            item, scope, opener: event.currentTarget,
                            project: names.get(item.projectId) ?? t("unboundTasks"),
                          })}>{t("rejectWork")}</Button>
                      )}
                    </div>
                  </div>
                </li>
              ))}
            </ul>
            {workId && rows[0].sourceEventId && <SourceEvent id={rows[0].sourceEventId} />}
            {workId && <section className="border-t px-4 py-1">
              <WorkHistory key={workId} id={workId} updatedAt={rows[0].updatedAt} expanded />
            </section>}
            {!workId && <PageFooter filterInput={field.input} rowCount={rows.length} query={queue} decisionsPaused>
              {t(rows.length === 1 ? "workCountOne" : "workCountOther", { count: rows.length })}
            </PageFooter>}
          </>
        )}
      </section>
      {selected && (
        <Dialog.Root open onOpenChange={open => {
          if (open) return;
          setTarget(undefined);
          if (changed || check.isError) refresh();
        }}>
          <Dialog.Portal>
            <Dialog.Overlay className="fixed inset-0 z-30 bg-[var(--xa-overlay)]" />
            <Dialog.Content
              onOpenAutoFocus={event => { event.preventDefault(); cancelButton.current?.focus(); }}
              onCloseAutoFocus={event => {
                event.preventDefault();
                const opener = selected.opener;
                (opener.isConnected && !opener.disabled ? opener : document.getElementById("content"))?.focus();
              }}
              className="fixed top-1/2 left-1/2 z-40 flex max-h-[90dvh] w-[min(29rem,94vw)] -translate-1/2 flex-col gap-4 overflow-y-auto rounded-2xl bg-card p-5 text-sm shadow-xl [overflow-wrap:anywhere]">
              <Dialog.Title className="text-lg font-semibold">{t("confirmReject")}</Dialog.Title>
              <div tabIndex={0} role="region" aria-label={t("decisionSnapshot")}
                className="min-h-20 space-y-2 overflow-auto rounded-xl border bg-muted/50 p-3 focus-visible:outline-2 focus-visible:outline-ring">
                <p className="text-xs text-muted-foreground">{t(sources[selected.item.source])} · {selected.project}</p>
                <p className="font-medium">{selected.item.title}</p>
                {selected.item.body && <p className="whitespace-pre-wrap">{selected.item.body}</p>}
                <p className="text-xs text-muted-foreground">{t(statuses[selected.item.status])} · {formatDate(selected.item.updatedAt)}</p>
                {selected.item.branch && <p className="text-xs">{selected.item.branch}</p>}
                {selected.item.commitSha && <p className="text-xs">{t("commit")} · <code>{selected.item.commitSha}</code></p>}
                <code className="block text-xs">{selected.item.id}</code>
              </div>
              <Dialog.Description>{t("rejectEffect")}</Dialog.Description>
              {changed ? <p role="alert" className="text-warning">{t("rejectChanged")}</p>
                : check.error || readOnly ? <LoadError label={t("rejectCheckFailed")} busy={check.isFetching}
                    retry={() => { refresh(); if (!workId) void check.refetch(); }} />
                : check.isLoading && <p role="status">{t("checkingWork")}</p>}
              <div className="flex flex-wrap justify-end gap-2">
                <Dialog.Close asChild><Button ref={cancelButton} variant="outline">{t(changed ? "reviewLatest" : "cancel")}</Button></Dialog.Close>
                {!changed && <Dialog.Close asChild>
                  <Button variant="destructive" disabled={busy || !check.data || check.isError || check.isFetching}
                    onClick={() => void decide(selected.item.id, "reject")}>
                    {t("rejectConfirm")}
                  </Button>
                </Dialog.Close>}
              </div>
            </Dialog.Content>
          </Dialog.Portal>
        </Dialog.Root>
      )}
    </div>
  );
}
