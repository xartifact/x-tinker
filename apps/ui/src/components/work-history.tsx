import { useNamespace } from "./namespaces";
import { LoadError } from "./query-feedback";
import { Button } from "./ui/button";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useLocale } from "../i18n/locale";
import { statuses } from "../lib/work-status";
import { trpc } from "../trpc";

const labels: Record<string, string> = {
  admin: "管理员",
  callback: "节点回调",
  system: "系统",
  webhook: "事件推送",
  created: "创建",
  approved: "批准",
  rejected: "拒绝",
  dispatch: "派发",
  retry: "重试",
  accepted: "接单",
  result: "运行结果",
  returned: "退回",
  edited: "编辑",
  task_changed: "任务内容变更",
  title: "标题",
  link: "链接",
  product: "产品",
  transition: "状态更新",
  bound: "绑定",
  blocked: "暂停",
  auto_approval: "自动批准",
  runtime: "运行时异常",
  ci_run: "CI 事件",
  issue: "议题",
  xcart_task: "x-cart 任务",
  manual_approval: "人工确认修复",
  manual_rejection: "人工拒绝处理",
  previous_failure: "前次运行失败",
  approved_work: "工作项已批准",
  run_failed: "运行失败",
  pull_request: "已创建 PR 或 MR",
  node_acknowledged: "节点已确认",
  dispatch_refused: "派发被拒绝",
  snapshot_restore: "从备份恢复后需要重新审批",
  project_match: "匹配项目",
  unknown_outcome: "节点响应不确定",
  missing_requirements: "缺少派发条件",
};

export function WorkHistory({ id, updatedAt, expanded = false }: { id: string; updatedAt: string; expanded?: boolean }) {
  const [open, setOpen] = useState(expanded);
  const { t, formatDate, locale } = useLocale();
  const query = trpc.work.historyPage.useInfiniteQuery({ id, namespaceId: useNamespace() }, {
    enabled: open,
    getNextPageParam: page => page.nextCursor ?? undefined,
  });
  const { data, error, refetch, isLoading, isFetching, isFetchingNextPage, isFetchNextPageError } = query;
  const entries = data?.pages.flatMap(page => page.items);
  const previous = useRef(updatedAt);
  const list = useRef<HTMLOListElement>(null);
  const pending = useRef<number | null>(null);
  useEffect(() => {
    if (open && previous.current !== updatedAt) void refetch();
    previous.current = updatedAt;
  }, [open, updatedAt, refetch]);
  useLayoutEffect(() => {
    if (pending.current === null || isFetchingNextPage) return;
    const target = list.current?.children[pending.current];
    pending.current = null;
    if (open && !error && target instanceof HTMLElement) target.focus();
  }, [data, open, error, isFetchingNextPage]);
  const unavailable = error && !isFetchNextPageError;
  const label = (code: string) => (locale === "zh-CN" ? (labels[code] ?? code) : code.replaceAll("_", " "));
  return (
    <details open={open} className="my-2 min-w-0 text-sm [overflow-wrap:anywhere]" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary className="cursor-pointer py-3 font-medium">{t("history")}</summary>
      {isLoading && <p role="status">{t("loadingHistory")}</p>}
      {unavailable && <LoadError label={t("historyError")} retry={() => void refetch()} busy={isFetching} />}
      {!error && entries?.length === 0 && <p>{t("noHistory")}</p>}
      {!unavailable && entries && entries.length > 1 && <p className="text-xs text-muted-foreground">{t("latestFirst")}</p>}
      <ol ref={list} className="mt-2 ml-1 space-y-4 border-l pl-4 empty:hidden">
        {!unavailable && entries?.map((entry) => (
          <li key={entry.id} tabIndex={-1} className="relative space-y-1 rounded-sm focus-visible:outline-2 focus-visible:outline-ring">
            <span aria-hidden className="absolute top-1.5 -left-[1.3rem] size-2 rounded-full bg-primary" />
            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
              <strong className="font-medium">{label(entry.action)}</strong>
              <time dateTime={entry.occurredAt} className="text-xs tabular-nums text-muted-foreground">{formatDate(entry.occurredAt)}</time>
            </div>
            {label(entry.actor)} · {label(entry.reason)}
            {!!entry.changedFields?.length && (
              <span>{" · "}{entry.changedFields.map(label).join(locale === "zh-CN" ? "、" : ", ")}</span>
            )}
            {entry.beforeStatus && entry.beforeStatus !== entry.afterStatus && (
              <div>{t(statuses[entry.beforeStatus])} → {t(statuses[entry.afterStatus])}</div>
            )}
            {entry.beforeProjectId != null && entry.afterProjectId != null && (
              <div className="[overflow-wrap:anywhere]">
                {t("project")} · <bdi>{entry.beforeProjectId || t("unboundProject")}</bdi>
                {" → "}<bdi>{entry.afterProjectId || t("unboundProject")}</bdi>
              </div>
            )}
          </li>
        ))}
      </ol>
      {isFetchNextPageError && <p role="alert" className="mt-3 text-destructive">{t("earlierFailed")}</p>}
      {!unavailable && query.hasNextPage && (
        <Button variant="outline" type="button" className="mt-3" aria-disabled={isFetching}
          onBlur={event => { if (event.relatedTarget) pending.current = null; }}
          onClick={() => {
            if (isFetching) return;
            pending.current = entries?.length ?? 0;
            void query.fetchNextPage();
          }}>
          {t(isFetchingNextPage ? "loadingMore" : isFetchNextPageError ? "retry" : "olderHistory")}
        </Button>
      )}
    </details>
  );
}
