import { useNamespace, useOpenAllProjects } from "../components/namespaces";
import { PageFooter } from "../components/page-footer";
import { Loading, LoadError } from "../components/query-feedback";
import { useLocale } from "../i18n/locale";
import type { MessageKey } from "../i18n/messages";
import { useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { ListSearch, useListSearch } from "../components/list-search";
import { parseRuntimeSearch } from "../lib/queue-search";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import type { ErrorEvent, FixResult } from "@xartifact/x-tinker-shared";
import {
  AlertCircle, ArrowUpRight, CheckCircle2, ChevronDown, Clock3, Inbox, RefreshCw, X,
} from "lucide-react";
import { Button } from "../components/ui/button";
import { cn } from "../lib/utils";
import { projectLabels } from "../lib/project-filter";
import { EventRepair } from "../components/event-repair";
import { trpc } from "../trpc";

const eventLimit = 50;

const statuses = {
  unrecorded: { label: "repairUnrecorded", icon: Clock3, color: "bg-muted text-muted-foreground" },
  pending: { label: "repairPending", icon: Clock3, color: "bg-warning-soft text-warning" },
  applied: { label: "repairApplied", icon: CheckCircle2, color: "bg-info-soft text-info" },
  verified: { label: "repairVerified", icon: CheckCircle2, color: "bg-success-soft text-success" },
  failed: { label: "repairFailed", icon: AlertCircle, color: "bg-danger-soft text-destructive" },
  rejected: { label: "repairRejected", icon: AlertCircle, color: "bg-danger-soft text-destructive" },
} satisfies Record<FixResult["status"] | "unrecorded", { label: MessageKey; icon: typeof Clock3; color: string }>;

type InboxItem = { receipt: string; event: ErrorEvent; fix: FixResult | null };

function EventMessage({ message }: { message: string }) {
  const { t } = useLocale();
  const long = message.length > 160 || message.split(/\r\n?|\n/, 5).length > 4;
  if (!long) {
    return <Dialog.Description className="whitespace-pre-wrap text-sm leading-relaxed [overflow-wrap:anywhere]">{message}</Dialog.Description>;
  }
  const compact = message.replace(/\s+/g, " ").trim();
  const preview = Array.from(compact).slice(0, 120).join("");
  return (
    <details className="group/message text-sm leading-relaxed [overflow-wrap:anywhere]">
      <summary className="cursor-pointer list-none rounded-md focus-visible:outline-2 focus-visible:outline-primary">
        <Dialog.Description asChild>
          <span className="block group-open/message:sr-only">{preview}{preview !== compact && "…"}</span>
        </Dialog.Description>
        <span className="inline-flex min-h-11 items-center gap-1 font-medium text-primary">
          <ChevronDown aria-hidden className="size-4 group-open/message:rotate-180" />
          {t("fullEventMessage")}
        </span>
      </summary>
      <p className="whitespace-pre-wrap">{message}</p>
    </details>
  );
}

function sourceLabel(event: ErrorEvent, fallback: string) {
  const source = event.sourceContext;
  if (!source?.filePath || source.filePath === "unknown") return fallback;
  return source.line > 0 ? `${source.filePath}:${source.line}` : source.filePath;
}

function StatusBadge({ status }: { status?: FixResult["status"] }) {
  const { t } = useLocale();
  const { label, icon: Icon, color } = statuses[status ?? "unrecorded"] ?? statuses.unrecorded;
  return (
    <span className={cn("inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium", color)}>
      <Icon aria-hidden="true" className="size-3.5 shrink-0" />
      {t(label)}
    </span>
  );
}

function DetailBlock({ title, text }: { title: string; text?: string }) {
  if (!text) return null;

  return (
    <section className="min-w-0 space-y-2">
      <h3 className="text-sm font-semibold">{title}</h3>
      <pre tabIndex={0} role="region" aria-label={title} className="max-h-80 overflow-auto whitespace-pre-wrap rounded-md border bg-muted p-3 font-mono text-xs leading-relaxed [overflow-wrap:anywhere]">
        {text}
      </pre>
    </section>
  );
}

export function FixesPage() {
  const { t, formatDate } = useLocale();
  const unknownSource = t("unknownSource");
  const filters = parseRuntimeSearch(useSearch({ strict: false }));
  const { projectId: projectFilter = "", repairStatus: statusFilter = "", grouped = false, groupEventId } = filters;
  const navigate = useNavigate();
  const field = useListSearch("runtime");
  const { search, query, searching } = field;
  function updateFilters(patch: Record<string, unknown>) {
    void navigate({ to: ".", search: parseRuntimeSearch({ ...filters, ...patch }), replace: true });
  }
  function clearFilters() {
    field.clear();
    void navigate({ to: ".", search: {}, replace: true });
  }
  const filtered = Boolean(search || projectFilter || statusFilter || groupEventId);
  const [selected, setSelected] = useState<InboxItem | null>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const namespaceId = useNamespace();
  const openAll = useOpenAllProjects();
  const projects = trpc.projects.list.useQuery(namespaceId ? { namespaceId } : undefined);
  const events = trpc.events.page.useInfiniteQuery({
    namespaceId,
    grouped: grouped && !groupEventId,
    groupEventId,
    limit: eventLimit,
    projectId: projectFilter || undefined,
    search: query || undefined,
    repairStatus: statusFilter || undefined,
  }, {
    enabled: !searching,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });
  const unavailableGroup = groupEventId && events.data?.pages[0]?.groupUnavailable;
  const items = searching ? [] : events.data?.pages.flatMap(page => page.items) ?? [];
  const projectNames = projectLabels(projects.error ? undefined : projects.data, [projectFilter, ...items.map(({ event }) => event.projectId)]);
  const details = selected && (items.find(({ event, receipt }) => event.id === selected.event.id && receipt === selected.receipt) ?? selected);

  function refresh() {
    void events.refetch();
    void projects.refetch();
  }

  return (
    <div className="space-y-6">
      <header className="flex items-start justify-between gap-4 sm:items-end">
        <div className="min-w-0">
          <h1 className="text-[32px] font-semibold leading-tight tracking-tight">{t("runtimeErrors")}</h1>
          <p className="mt-2 text-sm text-muted-foreground">{t("runtimeIntro")}</p>
        </div>
        <Button
          variant="outline"
          aria-label={t("refreshEvents")}
          className="size-11 shrink-0 bg-card p-0 sm:w-auto sm:px-4 md:h-9"
          onClick={refresh}
          disabled={searching || events.isFetching}
        >
          <RefreshCw aria-hidden="true" className={cn(events.isFetching && "motion-safe:animate-spin")} />
          <span className="hidden sm:inline">{t("refresh")}</span>
        </Button>
      </header>

      <section aria-label={t("runtimeEvents")} aria-busy={searching || events.isLoading} className="overflow-hidden rounded-lg border bg-card shadow-[var(--xa-shadow)]">
        {!unavailableGroup && (
          <div className="flex flex-wrap items-center gap-2.5 border-b p-3 sm:p-4">
            <Button variant="outline" className="max-sm:order-last max-sm:w-full" onClick={() =>
              updateFilters(groupEventId ? { groupEventId: undefined } : { grouped: !grouped })
            }>{t(groupEventId ? "backToGroups" : grouped ? "rawEvents" : "groupErrors")}</Button>
            <div className="relative min-w-0 basis-full sm:min-w-48 sm:flex-1">
              <ListSearch field={field} label={t("searchEvents")} placeholder={t("searchEventsPlaceholder")} />
            </div>
            <div className="relative min-w-0 flex-1 sm:w-48 sm:flex-none">
              <select
                aria-label={t("filterProject")}
                value={projectFilter}
                onChange={(e) => updateFilters({ groupEventId: undefined, projectId: e.target.value })}
                className="h-11 w-full appearance-none truncate rounded-md border border-input bg-card pr-8 pl-3 text-sm focus-visible:outline-2 focus-visible:outline-ring md:h-9"
              >
                <option value="">{t("allProjects")}</option>
                {Array.from(projectNames, ([id, name]) => <option key={id} value={id}>{name}</option>)}
              </select>
              <ChevronDown aria-hidden="true" className="pointer-events-none absolute top-1/2 right-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
            </div>
            <div className="relative min-w-0 flex-1 sm:flex-none">
              <select
                aria-label={t("filterRepair")}
                value={statusFilter}
                onChange={(e) => updateFilters({ repairStatus: e.target.value })}
                className="h-11 w-full appearance-none rounded-md border border-input bg-card pr-8 pl-3 text-sm focus-visible:outline-2 focus-visible:outline-ring md:h-9"
              >
                <option value="">{t("allResults")}</option>
                {Object.entries(statuses).map(([status, { label }]) => <option key={status} value={status}>{t(label)}</option>)}
              </select>
              <ChevronDown aria-hidden="true" className="pointer-events-none absolute top-1/2 right-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
            </div>
            {filtered && <Button variant="ghost" className="max-sm:order-last max-sm:w-full" onClick={clearFilters}>
              <X aria-hidden />{t("clearFilters")}
            </Button>}
          </div>
        )}

        {(searching || events.isLoading) && <Loading label={t("loadingEvents")} />}
        {!searching && ((events.error && !events.isFetchNextPageError) || projects.error) && (
          <LoadError label={t(events.error && !events.isFetchNextPageError ? "loadEventsError" : "loadConfiguredProjectsError")} retry={refresh} busy={events.isFetching || projects.isFetching} />
        )}

        {!searching && !events.isLoading && !events.error && !projects.error && items.length === 0 && (
          <div className="flex min-h-64 flex-col items-center justify-center gap-3 px-5 py-10 text-center">
            <span className="grid size-11 place-items-center rounded-lg bg-accent text-accent-foreground">
              <Inbox aria-hidden="true" className="size-5" />
            </span>
            {unavailableGroup ? <>
              <p role="status" className="max-w-sm text-sm text-muted-foreground">{t(namespaceId && !projectFilter ? "groupOutside" : "groupGone")}</p>
              <div className="flex flex-wrap justify-center gap-2">
                {namespaceId && !projectFilter && openAll && <Button onClick={openAll}>{t("retryAcrossProjects")}</Button>}
                <Button variant="outline" onClick={() => updateFilters({ groupEventId: undefined })}>{t("backToGroups")}</Button>
              </div>
            </> : <p className="font-semibold">{t(filtered ? "noMatchingEvents" : "noEvents")}</p>}
            {!filtered && (
              <>
                <p className="text-sm text-muted-foreground">{t("runtimeEmpty")}</p>
                <Button asChild variant="outline"><Link to="/projects">{t("openProjectSettings")}</Link></Button>
              </>
            )}
          </div>
        )}

        {items.length > 0 && (
          <>
            <table className="w-full table-fixed text-left text-sm">
              <thead className="bg-muted text-xs font-medium text-muted-foreground">
                <tr>
                  <th scope="col" className="py-2.5 pr-2 pl-4 font-medium">{t("event")}</th>
                  <th scope="col" className="hidden w-[18%] px-2 font-medium lg:table-cell">{t("project")}</th>
                  <th scope="col" className="hidden w-[11rem] px-2 font-medium sm:table-cell">{t("repairResult")}</th>
                  <th scope="col" className="hidden w-44 px-2 font-medium xl:table-cell">{t("occurred")}</th>
                </tr>
              </thead>
              <tbody>
                {items.map((item) => {
                  const { event, fix } = item;
                  const projectName = projectNames.get(event.projectId);
                  return (
                    <tr key={event.id} className="border-t transition-colors hover:bg-muted/70">
                      <td className="min-w-0 py-2 pl-3 pr-1 sm:px-3">
                        <button
                          type="button"
                          data-event-id={event.id}
                          data-page-row
                          aria-haspopup="dialog"
                          onClick={(e) => { opener.current = e.currentTarget; setSelected(item); }}
                          className="group flex min-h-11 w-full items-center gap-2 rounded-md px-1 text-left focus-visible:outline-2 focus-visible:outline-ring"
                        >
                          <span className="min-w-0 flex-1">
                            <span className="line-clamp-2 font-medium group-hover:text-primary sm:line-clamp-none sm:truncate">{event.message}</span>
                            <span className="mt-0.5 block truncate text-xs text-muted-foreground">
                              {event.errorType}<span aria-hidden="true"> · </span>{sourceLabel(event, unknownSource)}
                            </span>
                            <span className="mt-0.5 block text-xs text-muted-foreground sm:truncate xl:hidden">
                              <span className="lg:hidden">{projectName}<span aria-hidden="true"> · </span></span>
                              {formatDate(event.timestamp)}
                            </span>
                          </span>
                          <ArrowUpRight aria-hidden="true" className="hidden size-3.5 shrink-0 text-muted-foreground group-hover:text-primary sm:block" />
                        </button>
                        <div className="mt-1 px-1 sm:hidden">
                          <span className="sr-only">{t("repairResult")} </span><StatusBadge status={fix?.status} />
                        </div>
                        {item.group && (
                          <button className="min-h-11 rounded px-1 text-left text-xs font-medium text-primary hover:underline focus-visible:outline-2 focus-visible:outline-ring" onClick={() => {
                            updateFilters({ groupEventId: event.id });
                          }}>
                            {t("occurrences", { count: item.group.count })} · {formatDate(item.group.first)} – {formatDate(item.group.last)}
                          </button>
                        )}
                      </td>
                      <td className="hidden truncate px-2 text-muted-foreground lg:table-cell" title={projectName}>{projectName}</td>
                      <td className="hidden px-2 py-2 sm:table-cell"><StatusBadge status={fix?.status} /></td>
                      <td className="hidden px-2 text-xs text-muted-foreground tabular-nums xl:table-cell">
                        {formatDate(event.timestamp)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <PageFooter filterInput={field.input} rowCount={items.length} query={events}>
              {t(grouped && !groupEventId
                ? events.hasNextPage ? "runtimeGroupsMore" : "runtimeGroupsCount"
                : events.hasNextPage ? "runtimeMore" : "runtimeCount", { count: items.length })}
            </PageFooter>
          </>
        )}
      </section>

      <Dialog.Root open={details !== null} onOpenChange={(open) => { if (!open) setSelected(null); }}>
        {details && (
          <Dialog.Portal>
            <Dialog.Overlay className="fixed inset-0 z-30 bg-[var(--xa-overlay)]" />
            <Dialog.Content
              className="fixed inset-y-0 right-0 z-40 flex w-full max-w-xl flex-col border-l bg-card shadow-[var(--xa-shadow-raised)]"
              onCloseAutoFocus={(e) => { e.preventDefault(); opener.current?.focus(); }}
            >
              <div className="flex items-start justify-between gap-4 border-b p-4 sm:p-6">
                <div className="min-w-0">
                  <Dialog.Title className="line-clamp-2 text-xl font-semibold tracking-tight [overflow-wrap:anywhere]">{details.event.errorType}</Dialog.Title>
                </div>
                <Dialog.Close asChild>
                  <Button variant="ghost" size="icon" className="size-11 shrink-0 md:size-9" aria-label={t("closeEvent")}><X /></Button>
                </Dialog.Close>
              </div>
              <div className="min-h-0 space-y-5 overflow-y-auto p-4 sm:p-6">
                <EventMessage message={details.event.message} />
                <dl className="grid gap-3 rounded-md border p-3 text-sm sm:grid-cols-2">
                  <div>
                    <dt className="text-xs text-muted-foreground">{t("project")}</dt>
                    <dd className="mt-1 [overflow-wrap:anywhere]">{projectNames.get(details.event.projectId) ?? details.event.projectId}</dd>
                  </div>
                  <div>
                    <dt className="text-xs text-muted-foreground">{t("occurred")}</dt>
                    <dd className="mt-1 tabular-nums">{formatDate(details.event.timestamp)}</dd>
                  </div>
                  <div>
                    <dt className="text-xs text-muted-foreground">{t("source")}</dt>
                    <dd className="mt-1 font-mono text-xs [overflow-wrap:anywhere]">{sourceLabel(details.event, unknownSource)}</dd>
                  </div>
                  <div>
                    <dt className="text-xs text-muted-foreground">{t("repairResult")}</dt>
                    <dd className="mt-1"><StatusBadge status={details.fix?.status} /></dd>
                  </div>
                </dl>
                <EventRepair key={details.event.id + details.receipt} id={details.event.id}
                  projectId={details.event.projectId} receipt={details.receipt}
                  refreshSource={() => { setSelected(null); refresh(); }} />
                <DetailBlock title={t("repairError")} text={details.fix?.error} />
                <DetailBlock title={t("repairSummary")} text={details.fix?.patch.summary} />
                <DetailBlock title={t("verifyOutput")} text={details.fix?.verificationOutput} />
                <DetailBlock title={t("commit")} text={details.fix?.commitSha} />
                <DetailBlock title={t("changedFiles")} text={details.fix?.patch.files.join("\n")} />
                <DetailBlock title={t("diff")} text={details.fix?.patch.diff} />
                <DetailBlock title={t("stackTrace")} text={details.event.stackTrace} />
              </div>
            </Dialog.Content>
          </Dialog.Portal>
        )}
      </Dialog.Root>
    </div>
  );
}
