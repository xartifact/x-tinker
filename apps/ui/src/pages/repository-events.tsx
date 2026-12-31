import { RepositorySync } from "../components/repository-sync";
import { useNamespace } from "../components/namespaces";
import { useWorkOrigin } from "../lib/work-origin";
import { ListSearch, useListSearch } from "../components/list-search";
import { PageFooter } from "../components/page-footer";
import { projectLabels } from "../lib/project-filter";
import { useNavigate, useSearch, Link } from "@tanstack/react-router";
import { Loading, LoadError } from "../components/query-feedback";
import { useLocale } from "../i18n/locale";
import { formatRepositoryStatus, type MessageKey } from "../i18n/messages";
import { ArrowUpRight, ChevronDown, GitPullRequest, RefreshCw } from "lucide-react";
import { statuses } from "../lib/work-status";
import type { WorkItemStatus, RepositoryEventKind, RepositoryProvider } from "@xartifact/x-tinker-shared";
import { Button } from "../components/ui/button";
import { eventTag, groupRepositoryEvents, isReview, type RepositoryEventGroup } from "../lib/group-repository-events";
import { cn } from "../lib/utils";
import { parseRepositorySearch } from "../lib/queue-search";
import { trpc } from "../trpc";

const eventKinds: Record<RepositoryEventKind, MessageKey> = {
  change_request: "pullRequest",
  issue: "issue",
  ci_run: "ciRun",
  push: "push",
};
const providers: Record<RepositoryProvider, string> = {
  github: "GitHub",
  gitlab: "GitLab",
  gitea: "Gitea",
};
const filterClass = "min-h-11 w-full appearance-none truncate rounded-md border border-input bg-card pr-8 pl-3 text-sm focus-visible:outline-2 focus-visible:outline-ring md:min-h-9";
const eventLimit = 50;

type RepositoryEventRow = {
  id: string;
  provider: RepositoryProvider;
  projectId: string;
  kind: RepositoryEventKind;
  needsAttention: boolean;
  details: {
    repositoryId: string;
    manualSync?: boolean;
    repositoryName: string;
    nativeId: string;
    number?: number;
    action: string;
    title: string;
    url: string;
    branch?: string;
    tag?: string;
    commitSha?: string;
    conclusion?: string;
    headRepositoryId?: string | null;
    occurredAt?: string;
    attempt?: number;
  };
  workItem?: { id: string; status: WorkItemStatus } | null;
  receivedAt: string;
};

function RelatedWork({ event, stale }: { event: RepositoryEventRow; stale: boolean }) {
  const item = event.workItem;
  if (!item) return null;
  return <RelatedWorkLink event={event} item={item} stale={stale} />;
}

function RelatedWorkLink({ event, item, stale }: {
  event: RepositoryEventRow;
  item: NonNullable<RepositoryEventRow["workItem"]>;
  stale: boolean;
}) {
  const { t } = useLocale();
  const origin = useWorkOrigin("repository");
  return (
    <Link to="/work/$workId" state={origin(event.id)} data-event-id={event.id}
      params={{ workId: item.id }} search={{ projectId: event.projectId }}
      className="inline-flex min-h-11 items-center gap-1 rounded-sm text-xs font-medium text-primary hover:underline focus-visible:outline-2 focus-visible:outline-ring md:min-h-8">
      {t("viewWork")} · {t(stale ? "relatedWorkUnknown" : statuses[item.status])}
      <span className="sr-only"> · {event.details.title}</span>
      <ArrowUpRight aria-hidden className="size-3.5" />
    </Link>
  );
}

export function RepositoryEventGroupRow({
  group,
  stale = false,
  projectName,
}: {
  group: RepositoryEventGroup<RepositoryEventRow>;
  stale?: boolean;
  projectName: string;
}) {
  const { locale, t, formatDate } = useLocale();
  const { latest, earlier } = group;
  const { provider, kind, needsAttention, details, receivedAt } = latest;
  const tag = eventTag(latest);
  const status = details.conclusion ?? details.action;
  const mergeRequest = provider === "gitlab" && kind === "change_request";
  const prefix = mergeRequest ? "!" : "#";

  return (
    <li data-page-row tabIndex={-1} className="px-4 py-3 text-sm">
      <div className="grid min-w-0 gap-2.5 md:grid-cols-[minmax(0,1fr)_minmax(8rem,auto)] md:items-start">
        <div className="min-w-0">
          <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
            {providers[provider]} · {details.repositoryName} · {projectName}
            {details.manualSync && <span className="ml-2 text-primary">{locale === "zh-CN" ? "手动同步" : "Manual sync"}</span>}
          </p>
          <a
            href={details.url}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={t("openRepositoryEvent", { title: details.title, provider: providers[provider] })}
            className="group mt-1 flex min-h-9 w-fit max-w-full items-center gap-2 rounded-sm font-medium hover:text-primary focus-visible:outline-2 focus-visible:outline-ring"
          >
            <span className="line-clamp-2 [overflow-wrap:anywhere]">{details.title}</span>
            <ArrowUpRight aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground group-hover:text-primary" />
          </a>
          <p className="flex flex-wrap gap-x-2 gap-y-1 text-xs text-muted-foreground">
            <span>{t(mergeRequest ? "mergeRequest" : eventKinds[kind])}{details.number ? ` ${prefix}${details.number}` : ""}</span>
            {isReview(latest) && <span>{t("prReview")} #{details.nativeId}</span>}
            {details.headRepositoryId !== undefined && details.headRepositoryId !== details.repositoryId && (
              <span>{details.headRepositoryId === null
                ? t("unknownWorkflowSource")
                : t("externalWorkflowSource", { id: details.headRepositoryId })}</span>
            )}
            {tag && <span className="[overflow-wrap:anywhere]">{t("gitTag")} · {tag}</span>}
            {!tag && details.branch && <span className="[overflow-wrap:anywhere]">{details.branch}</span>}
            {details.commitSha && <code title={details.commitSha} className="font-mono">{details.commitSha.slice(0, 12)}</code>}
            {details.attempt !== undefined && <span>{t("attempt", { count: details.attempt })}</span>}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 md:flex-col md:items-end">
          <span className={cn(
            "rounded-full px-2.5 py-1 text-xs font-medium capitalize",
            needsAttention ? "bg-warning-soft text-warning" : "bg-muted text-muted-foreground",
          )}>
            {needsAttention && `${t("needsAttention")} · `}{formatRepositoryStatus(locale, status)}
          </span>
          <time dateTime={receivedAt} className="text-xs text-muted-foreground tabular-nums">
            {formatDate(receivedAt)}
          </time>
          <RelatedWork event={latest} stale={stale} />
        </div>
      </div>
      {earlier.length > 0 && (
        <details className="group mt-1">
          <summary className="flex min-h-11 w-fit cursor-pointer list-none items-center gap-1.5 rounded-sm text-xs font-medium text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring md:min-h-9 [&::-webkit-details-marker]:hidden">
            <ChevronDown aria-hidden="true" className="size-3.5 transition-transform group-open:rotate-180" />
            {t(earlier.length === 1 ? "earlierStateOne" : "earlierStatesOther", { count: earlier.length })}
          </summary>
          <ol className="mt-1 space-y-1 border-l pl-3">
            {earlier.map((event) => {
              const previous = event.details.conclusion ?? event.details.action;
              return (
                <li key={event.id} className="flex min-h-9 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                  <a
                    href={event.details.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="rounded-sm font-medium text-foreground hover:text-primary focus-visible:outline-2 focus-visible:outline-ring"
                  >
                    {formatRepositoryStatus(locale, previous)}
                  </a>
                  <time dateTime={event.receivedAt} className="tabular-nums">{formatDate(event.receivedAt)}</time>
                  <RelatedWork event={event} stale={stale} />
                  {event.details.commitSha && event.details.commitSha !== details.commitSha && (
                    <code title={event.details.commitSha} className="font-mono">{event.details.commitSha.slice(0, 12)}</code>
                  )}
                  {event.details.title !== details.title && (
                    <span className="min-w-0 truncate [overflow-wrap:anywhere]">{event.details.title}</span>
                  )}
                </li>
              );
            })}
          </ol>
        </details>
      )}
    </li>
  );
}

export function RepositoryEventsPage() {
  const { t } = useLocale();
  const navigate = useNavigate();
  const field = useListSearch("repository");
  const { query, searching } = field;
  const filters = parseRepositorySearch(useSearch({ strict: false }));
  const { projectId: project = "", kind = "", attention = "all" } = filters;
  function updateFilters(patch: Record<string, string>) {
    void navigate({ to: "/repository-events", search: parseRepositorySearch({ ...filters, ...patch }), replace: true });
  }
  function clearFilters() {
    field.clear();
    void navigate({ to: "/repository-events", search: {}, replace: true });
  }
  const namespaceId = useNamespace();
  const projects = trpc.projects.list.useQuery(namespaceId ? { namespaceId } : undefined);
  const events = trpc.repositoryEvents.page.useInfiniteQuery({
    namespaceId,
    search: query || undefined,
    limit: eventLimit,
    projectId: project || undefined,
    kind: kind || undefined,
    needsAttention: attention === "all" ? undefined : attention === "attention",
  }, {
    enabled: !searching,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    refetchInterval: query => query.state.data?.pages.some(page =>
      page.items.some(event => event.workItem?.status === "running")) ? 5000 : false,
  });
  const rows = searching ? [] : events.data?.pages.flatMap((page) => page.items) ?? [];
  const groups = groupRepositoryEvents(rows);
  const names = projectLabels(projects.error ? undefined : projects.data, [project, ...rows.map(item => item.projectId)]);
  const filtered = Boolean(field.search || project || kind || attention !== "all");

  function refresh() {
    void projects.refetch();
    void events.refetch();
  }

  return (
    <div className="space-y-6">
      <header className="flex items-start justify-between gap-4 sm:items-end">
        <div className="min-w-0">
          <h1 className="text-[32px] font-semibold leading-tight tracking-tight">{t("repositoryEvents")}</h1>
          <p className="mt-2 text-sm text-muted-foreground">{t("repositoryIntro")}</p>
        </div>
        <Button variant="outline" aria-label={t("refreshEvents")} className="size-11 shrink-0 bg-card p-0 sm:w-auto sm:px-4 md:h-9" onClick={refresh} disabled={searching || events.isFetching}>
          <RefreshCw aria-hidden="true" className={cn(events.isFetching && "motion-safe:animate-spin")} />
          <span className="hidden sm:inline">{t("refresh")}</span>
        </Button>
      </header>
      {!!projects.data?.length && !projects.error && <RepositorySync projects={projects.data} selected={project} key={JSON.stringify([namespaceId,project])} />}

      <section aria-label={t("repositoryEvents")} aria-busy={searching || events.isLoading} className="overflow-hidden rounded-lg border bg-card shadow-[var(--xa-shadow)]">
        <div className="grid grid-cols-2 items-center gap-2.5 border-b p-3 sm:p-4 xl:flex">
          <ListSearch field={field} label={t("searchRepository")} placeholder={t("searchRepositoryPlaceholder")} />
          <div className="col-span-2 flex min-w-0 items-center gap-2 xl:flex-1">
            <div className="relative min-w-0 flex-1">
              <select aria-label={t("filterProject")} className={filterClass} value={project} onChange={(e) => updateFilters({ projectId: e.target.value })}>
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
            <select aria-label={t("filterEventType")} className={filterClass} value={kind} onChange={(e) => updateFilters({ kind: e.target.value })}>
              <option value="">{t("allEventTypes")}</option>
              {Object.entries(eventKinds).map(([key, label]) => <option key={key} value={key}>{t(key === "change_request" ? "changeRequests" : label)}</option>)}
            </select>
            <ChevronDown aria-hidden="true" className="pointer-events-none absolute top-1/2 right-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
          </div>
          <div className="relative min-w-0 xl:w-40">
            <select aria-label={t("filterOutcome")} className={filterClass} value={attention} onChange={(e) => updateFilters({ attention: e.target.value })}>
              <option value="all">{t("allOutcomes")}</option>
              <option value="attention">{t("needsAttention")}</option>
              <option value="activity">{t("activity")}</option>
            </select>
            <ChevronDown aria-hidden="true" className="pointer-events-none absolute top-1/2 right-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
          </div>
        </div>

        {(searching || events.isLoading) && <Loading label={t("loadingRepositoryEvents")} />}
        {!searching && ((events.error && !events.isFetchNextPageError) || projects.error) && (
          <LoadError label={t(events.error && !events.isFetchNextPageError ? "loadRepositoryEventsError" : "loadConfiguredProjectsError")} retry={refresh} busy={events.isFetching || projects.isFetching} />
        )}

        {!searching && !events.isLoading && !events.error && !projects.error && rows.length === 0 && (
          <div className="flex min-h-64 flex-col items-center justify-center gap-3 px-5 py-10 text-center">
            <span className="grid size-11 place-items-center rounded-lg bg-accent text-accent-foreground">
              <GitPullRequest aria-hidden="true" className="size-5" />
            </span>
            <p className="font-semibold">{t(filtered ? "noMatchingRepositoryEvents" : "noRepositoryEvents")}</p>
            {!filtered && (
              <>
                <p className="text-sm text-muted-foreground">{t("repositoryEmpty")}</p>
                <Button asChild variant="outline"><Link to="/projects">{t("openProjectSettings")}</Link></Button>
              </>
            )}
          </div>
        )}

        {rows.length > 0 && (
          <>
            <ul className="divide-y">
              {groups.map((group) => (
                <RepositoryEventGroupRow
                  key={group.latest.id}
                  group={group}
                  stale={events.isRefetchError}
                  projectName={names.get(group.latest.projectId) ?? group.latest.projectId}
                />
              ))}
            </ul>
            <PageFooter filterInput={field.input} rowCount={groups.length} query={events}>
              {t(
                events.hasNextPage
                  ? groups.length === rows.length ? "latestMatchingEvents" : "repositoryGroupedCap"
                  : groups.length === rows.length
                    ? rows.length === 1 ? "repositoryCountOne" : "repositoryCountOther"
                    : groups.length === 1 ? "repositoryGroupedOne" : "repositoryGroupedOther",
                { count: events.hasNextPage ? rows.length : groups.length, groups: groups.length, deliveries: rows.length },
              )}
            </PageFooter>
          </>
        )}
      </section>
    </div>
  );
}
