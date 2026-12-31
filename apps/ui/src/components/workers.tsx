import * as Dialog from "@radix-ui/react-dialog";
import { useNamespace } from "./namespaces";
import { RefreshCw } from "lucide-react";
import { Endpoint } from "./repository-connections";
import { connectionSummary, connectionStatus } from "../lib/connection-status";
import { projectLabels } from "../lib/project-filter";
import { LoadError } from "./query-feedback";
import { workerPauseText } from "../lib/worker-status";
import { useEffect, useRef, useState } from "react";
import { trpc } from "../trpc";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { useLocale } from "../i18n/locale";
import { Link } from "@tanstack/react-router";

export function Nodes({ enabled }: { enabled: boolean }) {
  const { t, locale, formatDate } = useLocale();
  const zh = locale === "zh-CN";
  const list = trpc.workers.list.useQuery(undefined, { enabled, refetchInterval: enabled ? 10000 : false });
  const pending = trpc.workers.pending.useQuery(undefined, { enabled, refetchInterval: enabled ? 10000 : false });
  const pair = trpc.workers.pair.useMutation({ gcTime: 0, onSuccess: async () => {
    setName("");
    await pending.refetch();
  } });
  const refresh = () => Promise.all([pending.refetch(), list.refetch()]);
  const discard = trpc.workers.discard.useMutation({ onSettled: refresh });
  const revoke = trpc.workers.revoke.useMutation({ onSettled: refresh });
  const [name, setName] = useState("");
  const [revealed, setRevealed] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  const [copyState, setCopyState] = useState<"idle" | "copied" | "manual">("idle");
  const code = pair.data;
  useEffect(() => {
    if (!enabled) {
      setRevealed(false);
      setCopyState("idle");
    }
  }, [enabled]);
  async function copyCode() {
    if (!code) return;
    try {
      await navigator.clipboard.writeText(code.code);
      setCopyState("copied");
    } catch {
      setRevealed(true);
      setCopyState("manual");
      requestAnimationFrame(() => {
        field.current?.focus();
        field.current?.select();
      });
    }
  }
  const paired = code && !list.error && list.data?.some(w => w.id === code.id);
  const active = code && pending.data?.find(w => w.id === code.id);
  const expires = active && Date.parse(active.expiresAt);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!enabled || !expires || paired) return;
    setNow(Date.now());
    const interval = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(interval);
  }, [enabled, expires, paired]);
  const seconds = expires ? Math.max(0, Math.ceil((expires - Math.max(now, Date.now())) / 1000)) : 0;
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(window.location.hostname);
  const secure = window.location.protocol === "https:";
  const origin = secure || loopback ? window.location.origin : "http://127.0.0.1" + (window.location.port ? ":" + window.location.port : "");
  const syncing = list.isFetching || pending.isFetching;
  return (
    <div className="space-y-4 text-sm">
      <form
        className="flex flex-col gap-2 sm:flex-row sm:items-end"
        onSubmit={(event) => {
          event.preventDefault();
          if (!name.trim() || pair.isPending) return;
          setCopyState("idle");
          setRevealed(false);
          pair.mutate({ name: name.trim() });
        }}
      >
        <label className="min-w-0 flex-1 space-y-2">
          <span className="block font-medium">{zh ? "节点名称" : "Worker name"}</span>
          <Input
            required
            maxLength={60}
            placeholder={zh ? "例如开发机" : "e.g. dev-machine"}
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        </label>
        <Button disabled={pair.isPending || !name.trim()}>
          {pair.isPending ? t("processing") : zh ? "生成配对码" : "Generate pairing code"}
        </Button>
      </form>
      {enabled && code && (
        <div className="space-y-3 rounded-lg border bg-muted p-3 [overflow-wrap:anywhere]">
          {paired ? (
            <p role="status" className="text-success">
              {zh ? "配对成功。在节点启动 Worker 以持续接收任务。" : "Paired. Start the Worker on the node to receive tasks."}
              <code className="mt-2 block select-all text-foreground">x-tinker worker start</code>
            </p>
          ) : pending.error || list.error ? (
            <p role="status">{zh ? "暂时无法确认配对状态，请刷新。" : "Pairing status unknown. Refresh to check."}</p>
          ) : active && seconds > 0 ? (
            <>
              <p className="font-medium">{active.name} · {zh ? "等待配对" : "Waiting for pairing"}</p>
              <p>{zh ? "1. 在 Worker 主机运行注册命令。" : "1. Run this command on the Worker host."}</p>
              {!secure && <p className="text-xs text-muted-foreground">
                {zh ? "回环地址仅适用于与服务同机且端口已映射的节点。跨主机请改用服务的 HTTPS 地址。"
                  : "Loopback requires a local server with a mapped port. For another host, use the server’s HTTPS address."}
              </p>}
              <code className="block select-all rounded-md bg-card p-2 text-xs">x-tinker worker register {origin}</code>
              <p>{zh ? "2. 出现提示后粘贴一次性配对码，按回车。" : "2. Paste the one-time code at the prompt and press Enter."}</p>
              <div className="flex min-w-0 gap-2">
                <Input ref={field} readOnly type={revealed ? "text" : "password"} autoComplete="off"
                  className="min-w-0 flex-1 bg-card font-mono" value={code.code}
                  onFocus={e => e.currentTarget.select()} onClick={e => e.currentTarget.select()}
                  aria-label={zh ? "配对码" : "Pairing code"} />
              </div>
              <div className="flex flex-wrap gap-2">
                <Button size="sm" onClick={copyCode}>
                  {zh ? "复制配对码" : "Copy code"}
                </Button>
                <Button size="sm" variant="outline" onClick={() => {
                  setCopyState("idle");
                  setRevealed(!revealed);
                }}>
                  {revealed ? zh ? "隐藏" : "Hide" : zh ? "显示" : "Show"}
                </Button>
              </div>
              {copyState !== "idle" && <p role="status" className="text-xs">
                {copyState === "copied" ? zh ? "已复制配对码" : "Pairing code copied"
                  : zh ? "已选中配对码，请手动复制。" : "Code selected. Copy it manually."}
              </p>}
              <p className="text-xs text-muted-foreground tabular-nums">
                {zh ? "剩余时间" : "Time left"} {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}
                {" · "}{zh ? "关闭后无法再次查看" : "Cannot be viewed after closing"}
              </p>
            </>
          ) : (
            <p role="status">{zh ? "配对码已失效或已使用，请核对节点列表。" : "Code expired, discarded or used. Check the worker list."}</p>
          )}
          <Button variant="outline" size="sm" onClick={() => pair.reset()}>{zh ? "关闭" : "Close"}</Button>
        </div>
      )}
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-semibold">{zh ? "节点与待配对请求" : "Workers and pending requests"}</h3>
        <Button variant="outline" size="sm" disabled={syncing} onClick={() => void refresh()}>
          {t("refresh")}
        </Button>
      </div>
      {!list.error && !pending.error && list.data?.length === 0 && pending.data?.length === 0 &&
        <p className="rounded-lg border border-dashed p-4 text-center text-muted-foreground">
          {zh ? "暂无节点。输入节点名称即可开始配对。" : "No Workers yet. Enter a name to start pairing."}
        </p>}
      {!pending.error && pending.data?.map((entry) => (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3 [overflow-wrap:anywhere]" key={entry.id}>
          <div>
            <b>{entry.name}</b> · {zh ? "待配对" : "Pending"}
            <p className="text-xs text-muted-foreground">
              {zh ? "过期时间" : "Expires"} {formatDate(entry.expiresAt)} · <code>{entry.id}</code>
            </p>
          </div>
          <Button variant="outline" size="sm" disabled={discard.isPending}
            onClick={() => {
              if (confirm(`${entry.name} · ${entry.id}\n` + (zh ? "作废此未使用的配对码？" : "Discard this unused pairing code?")))
                discard.mutate({ id: entry.id });
            }}>
            {zh ? "作废配对码" : "Discard code"}
          </Button>
        </div>
      ))}
      {(discard.data === false || revoke.data === false) && (
        <p role="alert">{zh ? "操作未生效，请核对最新节点状态。" : "No change. Check the current worker status."}</p>
      )}
      {(list.isLoading || pending.isLoading) && <p role="status">{zh ? "正在加载节点…" : "Loading workers…"}</p>}
      {(list.error || pending.error) && <LoadError label={zh ? "无法加载节点或配对请求。" : "Couldn’t load workers or pairing requests."}
        retry={() => void refresh()} busy={list.isFetching || pending.isFetching} />}
      {(pair.error || revoke.error || discard.error) && (
        <p role="alert">{zh ? "操作失败" : "Operation failed"}</p>
      )}
      {!list.error && list.data?.map((n) => (
        <div className="flex flex-wrap justify-between gap-2 border-t pt-3 [overflow-wrap:anywhere]" key={n.id}>
          <div>
            <b>{n.name}</b> <code className="text-xs text-muted-foreground" title={n.id}>{n.id.slice(0, 8)}</code> ·{" "}
            {n.online ? (zh ? "在线" : "Online") : zh ? "离线" : "Offline"}
            <p className="text-xs text-muted-foreground">
              {n.pauseReason
                ? <span className="text-warning">{workerPauseText(n.pauseReason, t)}</span>
                : n.agents.join(", ") || (zh ? "没有检测到 Agent" : "No agents detected")} · {formatDate(n.seen)}
            </p>
          </div>
          <Button
            variant="outline"
            size="sm"
            aria-label={`${zh ? "撤销" : "Revoke"} ${n.name} · ${n.id.slice(0, 8)}`}
            disabled={revoke.isPending}
            onClick={() => {
              if (
                confirm(
                  `${n.name} · ${n.id}\n` + (zh
                    ? "撤销节点？正在执行的任务需人工核查。"
                    : "Revoke this worker? Inspect active runs manually."),
                )
              )
                revoke.mutate({ id: n.id });
            }}
          >
            {zh ? "撤销" : "Revoke"}
          </Button>
        </div>
      ))}
    </div>
  );
}
export function Instance({ projects }: { projects: { name: string; id: string }[] }) {
  const { locale, formatDate, t } = useLocale();
  const zh = locale === "zh-CN";
  const list = trpc.projects.connections.useQuery();
  const [search, setSearch] = useState("");
  const [attention, setAttention] = useState(false);
  const names = projectLabels(projects, []);
  const input = useRef<HTMLInputElement>(null);
  const rows = list.data ?? [];
  const summary = connectionSummary(rows);
  const visible = rows.filter(c =>
    (!attention || connectionStatus(c) !== "connectionVerified") &&
    [names.get(c.projectId), c.projectId, c.connectionId, c.repositoryId, c.provider, c.origin, c.lastDeliveryId]
      .some(value => value?.toLowerCase().includes(search.trim().toLowerCase())));
  return (
    <div className="min-w-0 space-y-3 text-sm [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span role="status">{list.isLoading ? t("loadingSettings") : !list.error && t("verifiedCount", summary)}</span>
        <Button variant="outline" size="sm" aria-disabled={list.isFetching} onClick={() => {
          if (!list.isFetching) void list.refetch();
        }}><RefreshCw aria-hidden className={list.isFetching ? "motion-safe:animate-spin" : ""} />{t("refreshConnections")}</Button>
      </div>
      {list.isError && <LoadError label={zh ? "无法加载 Webhook 连接。" : "Could not load webhook connections."}
        retry={() => void list.refetch()} busy={list.isFetching} />}
      {!list.error && list.data?.length === 0 && (
        <p>{zh ? "此实例没有配置 Webhook。请核对回调地址与接收服务。" : "No webhooks configured on this instance."}</p>
      )}
      {rows.length > 0 && <>
        <Input ref={input} type="search" aria-label={zh ? "筛选 Webhook 连接" : "Filter webhook connections"}
          value={search} onChange={e => setSearch(e.target.value)}
          placeholder={zh ? "项目、主机、连接或投递 ID" : "Project, host, connection or delivery ID"} />
        <label className="flex min-h-10 items-center gap-2">
          <input type="checkbox" checked={attention} onChange={e => setAttention(e.target.checked)} />
          {zh ? "仅显示待处理" : "Needs attention only"}
        </label>
        {!visible.length && !list.error && <div role="status" className="rounded-lg border border-dashed p-4 text-center">
          <p>{zh ? "没有匹配的连接。" : "No matching connections."}</p>
          <Button variant="link" onClick={() => { setSearch(""); setAttention(false); input.current?.focus(); }}>{t("clearFilters")}</Button>
        </div>}
      </>}
      {!list.error && visible.map(c => {
        const binding = c.connectionId + " · " + c.repositoryId;
        const status = connectionStatus(c);
        return (
          <article key={binding} className="space-y-2 rounded-xl border p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <b>{names.get(c.projectId) ?? c.projectId}</b>
              <span className={status === "connectionVerified" ? "text-success" : "text-warning"}>{t(status)}</span>
            </div>
            <p className="text-xs text-muted-foreground">{new URL(c.origin).host} · {binding}</p>
            {c.verifiedAt && <p className="text-xs">{t("lastVerified", { date: formatDate(c.verifiedAt) })} · {c.lastEvent}</p>}
            {c.lastDeliveryId && <p className="text-xs">{t("lastDelivery")} · <code>{c.lastDeliveryId}</code></p>}
            {c.endpoint && <Endpoint key={c.endpoint} endpoint={c.endpoint} binding={binding} />}
            <div className="flex flex-wrap gap-x-4 text-primary">
              <Link className="inline-flex min-h-11 items-center" to="/projects" search={{ projectId: c.projectId }}>{t("projectSettings")}</Link>
              <Link className="inline-flex min-h-11 items-center" to="/repository-events" search={{ projectId: c.projectId }}>{t("repositoryEvents")}</Link>
              <Link className="inline-flex min-h-11 items-center" to="/work" search={{ projectId: c.projectId }}>{t("workQueue")}</Link>
            </div>
          </article>
        );
      })}
    </div>
  );
}
export function RunProgress({ id, currentRunId, activeRunId, currentPrUrl, readOnly }: {
  currentRunId?: string;
  readOnly?: boolean;
  id: string;
  activeRunId?: string;
  currentPrUrl?: string | null;
}) {
  const { locale, formatDate } = useLocale();
  const zh = locale === "zh-CN";
  const utils = trpc.useUtils();
  const namespaceId = useNamespace();
  const query = trpc.workers.history.useQuery({ id, namespaceId }, {
    retry: (count, error) => error.data?.code !== "NOT_FOUND" && count < 1,
    refetchInterval: state => activeRunId && state.state.error?.data?.code !== "NOT_FOUND" ? 4000 : false,
  });
  const outsideScope = !!namespaceId && query.error?.data?.code === "NOT_FOUND";
  const [review, setReview] = useState<{
    action: "resume" | "stop" | "reconcile"; run: NonNullable<typeof query.data>[number]; opener: HTMLButtonElement;
  }>();
  const cancel = useRef<HTMLButtonElement>(null);
  const [declined, setDeclined] = useState<string>();
  const refreshRuns = () => Promise.all([
    query.refetch(), utils.work.get.invalidate({ id }), utils.work.page.invalidate(),
    utils.work.history.invalidate({ id }), utils.work.historyPage.invalidate({ id }), utils.projects.overview.invalidate(),
    namespaceId && utils.namespaces.list.invalidate(),
  ]);
  const controls = {
    onMutate: () => setDeclined(undefined),
    onSettled: (accepted: boolean | undefined, _error: unknown, input: { id: string }) => {
      if (!accepted) setDeclined(input.id);
      return refreshRuns().then(() => undefined);
    },
  };
  const reconcile = trpc.workers.reconcile.useMutation(controls);
  const resume = trpc.workers.resume.useMutation(controls);
  const stop = trpc.workers.stop.useMutation(controls);
  const controlsDisabled = readOnly || resume.isPending || stop.isPending || reconcile.isPending;
  const failureLabels: Record<string, string> = {
    admin_stopped: zh ? "管理员已确认停止" : "Stop confirmed by administrator",
    worker_revoked: zh ? "领取前节点已撤销" : "Worker revoked before pickup",
    cancelled: zh ? "已取消" : "Cancelled",
    repository_unverified: "Repository verification failed", issue_unverified: "Issue verification failed",
    review_unverified: "Review verification failed", verify_changed: "Code changed during verification",
    checkout: "Checkout failed", agent: "Agent failed", verify: "Verification failed",
    publish: "Publication failed", configuration: "Configuration mismatch", timeout: "Timed out", interrupted: "Interrupted",
    ...(zh && {
      repository_unverified: "仓库核验失败", issue_unverified: "Issue 核验失败",
      review_unverified: "评审核验失败", verify_changed: "验证期间代码发生变化",
      checkout: "检出失败", agent: "Agent 执行失败", verify: "验证失败",
      publish: "发布失败", configuration: "配置不匹配", timeout: "执行超时", interrupted: "执行中断",
    }),
  };
  const queueLabels: Record<string, string> = {
    worker_offline: zh ? "等待节点重新上线" : "Waiting for the worker to reconnect",
    worker_busy: zh ? "节点正在处理其他任务" : "Worker is handling another task",
    agent_unavailable: zh ? "等待节点上的 Agent 恢复可用" : "Waiting for the agent to become available",
    worker_recovery_pending: zh ? "节点正在恢复任务，请核对恢复记录和远端草稿" : "Worker recovering. Check recovery records and the remote draft.",
    worker_storage_low: zh ? "节点磁盘空间不足，释放空间后将自动恢复领取" : "Pickup resumes when disk space is available",
    worker_storage_unknown: zh ? "节点无法检查磁盘空间" : "Worker cannot check disk space",
    worker_invalid_limit: zh ? "节点资源限制配置无效" : "Invalid worker resource limits",
  };
  const adminEvents: Record<string, string> = {
    "admin confirmed publication": "管理员已确认继续发布",
    "admin requested stop": "管理员已请求停止",
    "admin confirmed stopped": "管理员已确认停止",
  };
  const phases: Record<string, string> = zh ? {
    queued: "排队中",
    preparing: "准备代码",
    editing: "开发中",
    verifying: "验证中",
    publishing: "发布中",
    resuming: "继续执行中",
    waiting: "等待输入",
    failed: "失败",
    pr_open: "已创建 PR",
  } : {
    queued: "Queued", preparing: "Preparing source", editing: "Editing", verifying: "Verifying",
    publishing: "Publishing", resuming: "Resuming", waiting: "Waiting for input",
    failed: "Failed", pr_open: "PR created",
  };
  const actions = {
    stop: {
      label: zh ? "终止" : "Stop",
      confirm: zh ? "确认终止" : "Confirm stop",
      description: review?.run.phase === "queued"
        ? (zh ? "将从队列中取消这次运行，工作项会标记为失败。" : "Cancel this queued run and mark its work item as failed.")
        : (zh ? "将向节点发送停止请求。已推送的提交和已创建的 PR 会保留，请核对远端结果。" : "Request a stop. Check the remote repository for any commits or pull requests already published."),
    },
    resume: {
      label: zh ? "继续发布" : "Resume publishing",
      confirm: zh ? "确认继续发布" : "Confirm publication",
      description: zh ? "确认节点已获发布授权。继续后，节点可以推送分支并创建草稿 PR。" : "Check that the worker is authorized to push a branch and open a draft PR.",
    },
    reconcile: {
      label: zh ? "核查后结束" : "Resolve offline run",
      confirm: zh ? "标记为失败" : "Mark as failed",
      description: zh ? "请先确认旧进程已停止，并核对远端分支和 PR。此操作将运行标记为失败，不会自动重试。" : "Verify that the process stopped and check remote branches and PRs. This marks the run as failed without retrying.",
    },
  };
  const current = query.data?.find(r => r.id === review?.run.id);
  const changed = review && (!current || current.id !== activeRunId || current.phase !== review.run.phase ||
    current.revoked !== review.run.revoked || current.cancel !== review.run.cancel ||
    (review.action === "reconcile" && !current.revoked && !current.progressStale));
  function submitControl() {
    if (!review || changed || controlsDisabled || query.isError || query.isFetching) return;
    const input = { id: review.run.id, namespaceId, expectedPhase: review.run.phase };
    if (review.action === "reconcile") reconcile.mutate({ ...input, confirmed: true });
    else if (review.action === "resume") resume.mutate(input);
    else stop.mutate(input);
    setReview(undefined);
  }
  const missing = currentRunId && !query.data?.some(run => run.id === currentRunId);
  return (
    <>
      {query.isLoading && <p role="status">{zh ? "加载运行记录中…" : "Loading runs…"}</p>}
      {query.error ? (
        <LoadError label={outsideScope
          ? (zh ? "当前空间已找不到此工作项，请刷新核对归属。" : "Work item unavailable in this namespace. Refresh to check its project.")
          : zh ? "无法加载运行记录。" : "Could not load runs."}
          retry={() => void refreshRuns()} busy={query.isFetching} />
      ) : query.data && (missing || !query.data.length) && (
        <div className="my-2 space-y-2 rounded-lg border p-3 text-sm [overflow-wrap:anywhere]">
          <p role="status">{missing
            ? (zh ? "尚未找到当前运行，请刷新核对。" : "Current run not found. Refresh to check again.")
            : (zh ? "暂无 Worker 运行记录。" : "No worker runs yet.")}</p>
          {missing && <code className="block text-xs">{currentRunId}</code>}
          <Button size="sm" variant="outline" disabled={query.isFetching} onClick={() => void refreshRuns()}>
            {zh ? "刷新运行记录" : "Refresh runs"}
          </Button>
        </div>
      )}
      {!query.error && query.data?.map((r) => (
        <div key={r.id} className="my-2 space-y-2 rounded-lg bg-muted p-3 text-xs [overflow-wrap:anywhere]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <strong>{r.name} · {r.agent}</strong>
            <span className="rounded-md border bg-card px-2 py-1 font-medium">{phases[r.phase] ?? r.phase}</span>
          </div>
          <p className="text-muted-foreground">
            {r.id === currentRunId && (zh ? "当前运行 · " : "Current run · ")}
            {formatDate(r.updated)}
          </p>
          {r.base && <p>{zh ? "基线" : "Base"} · <code>{r.base.slice(0, 12)}</code></p>}
          {r.resultSha && <p>{zh ? "产出提交" : "Result"} · <code>{r.resultSha.slice(0, 12)}</code></p>}
          {r.phase === "queued" && r.queueReason && (
            <p role="status" className="text-warning">{queueLabels[r.queueReason] ?? r.queueReason}</p>
          )}
          {r.claimPending && !r.cancel && !r.revoked && (
            <p role="status" className="text-warning">
              {zh ? "等待节点确认领取" : "Waiting for claim confirmation"}
              {r.claimBlocker && <> · {queueLabels[r.claimBlocker] ?? r.claimBlocker}</>}
            </p>
          )}
          {r.prUrl && r.prUrl !== currentPrUrl && r.prUrl.startsWith("https://") && (
            <a className="ml-2 text-primary underline [overflow-wrap:anywhere]" href={r.prUrl}
              target="_blank" rel="noopener noreferrer">
              {r.prUrl}
            </a>
          )}
          {declined === r.id && (
            <p role="alert">{zh ? "未确认操作成功，请核对最新运行状态。" : "Action unconfirmed. Check the latest run status."}</p>
          )}
          {r.failureReason && <p className="font-medium text-destructive">{failureLabels[r.failureReason] ?? r.failureReason}</p>}
          {activeRunId === r.id && !["failed", "pr_open"].includes(r.phase) && (
            <>
              <div className="flex flex-wrap gap-2">
                {r.phase === "waiting" && !r.revoked && (
                  <Button size="sm" aria-haspopup="dialog" disabled={controlsDisabled || r.cancel}
                    onClick={e => setReview({ action: "resume", run: r, opener: e.currentTarget })}>
                    {actions.resume.label}
                  </Button>
                )}
                {r.phase !== "queued" && (r.revoked || r.progressStale) && (
                  <Button size="sm" variant="outline" aria-haspopup="dialog" disabled={controlsDisabled}
                    onClick={e => setReview({ action: "reconcile", run: r, opener: e.currentTarget })}>
                    {actions.reconcile.label}
                  </Button>
                )}
                {!r.revoked && (
                  <Button size="sm" variant="outline" aria-haspopup="dialog" disabled={controlsDisabled || r.cancel}
                    onClick={e => setReview({ action: "stop", run: r, opener: e.currentTarget })}>
                    {r.cancel ? (zh ? "等待停止" : "Stopping") : actions.stop.label}
                  </Button>
                )}
              </div>
              {(resume.isPending || stop.isPending || reconcile.isPending) && (
                <p role="status">{zh ? "正在提交操作…" : "Submitting request…"}</p>
              )}
              {r.revoked ? (
                <p role="alert">
                  {zh
                    ? "节点授权已撤销，无法发送终止指令。请核查旧进程和远端发布结果后再结束。"
                    : "Worker access was revoked. Check the old process and remote publication before resolving this run."}
                </p>
              ) : r.progressStale && (
                <p role="alert">
                  {r.workerOnline
                    ? (zh ? "节点在线，但本次执行已超过一分钟没有进度。请核查进程。" : "Worker online, but no run progress for a minute. Inspect the process.")
                    : (zh ? "节点失联，请核查进程后再处理。" : "Worker unreachable. Inspect the process.")}
                </p>
              )}
            </>
          )}
          <details className="border-t">
            <summary className="min-h-11 cursor-pointer py-3 font-medium text-primary focus-visible:outline-2 focus-visible:outline-ring">
              {zh ? "运行详情与日志" : "Run details and log"}
            </summary>
            <dl className="grid gap-2">
              {[
                [zh ? "运行 ID" : "Run ID", r.id],
                [zh ? "节点 ID" : "Worker ID", r.workerId],
                [zh ? "基线提交" : "Base commit", r.base],
                [zh ? "产出提交" : "Result commit", r.resultSha],
                [zh ? "失败代码" : "Failure code", r.failureReason],
              ].map(([label, value]) => value && (
                <div key={label}>
                  <dt className="text-muted-foreground">{label}</dt>
                  <dd><code className="select-all">{value}</code></dd>
                </div>
              ))}
            </dl>
            {r.log.length ? (
              <pre tabIndex={0} role="region" aria-label={(zh ? "运行日志 " : "Run log ") + r.id}
                className="mt-3 max-h-64 overflow-auto whitespace-pre-wrap rounded-md border bg-card p-3 leading-relaxed focus-visible:outline-2 focus-visible:outline-ring">
                {r.log.map(line => {
                  const split = line.indexOf(" ");
                  const event = line.slice(split + 1);
                  return zh && Object.hasOwn(adminEvents, event) ? line.slice(0, split + 1) + adminEvents[event] : line;
                }).join("\n")}
              </pre>
            ) : <p className="mt-3 text-muted-foreground">{zh ? "暂无运行日志。" : "No log entries yet."}</p>}
          </details>
        </div>
      ))}
      {review && (
        <Dialog.Root open onOpenChange={open => { if (!open) setReview(undefined); }}>
          <Dialog.Portal>
            <Dialog.Overlay className="fixed inset-0 z-30 bg-[var(--xa-overlay)]" />
            <Dialog.Content
              onOpenAutoFocus={e => { e.preventDefault(); cancel.current?.focus(); }}
              onCloseAutoFocus={e => {
                e.preventDefault();
                const opener = review.opener;
                (opener.isConnected && !opener.disabled ? opener : document.getElementById("content"))?.focus();
              }}
              className="fixed left-1/2 top-1/2 z-40 max-h-[90dvh] w-[min(28rem,94vw)] -translate-1/2 space-y-4 overflow-auto rounded-2xl border bg-card p-5 text-sm shadow-xl [overflow-wrap:anywhere]">
              <Dialog.Title className="text-lg font-semibold">{actions[review.action].label}</Dialog.Title>
              <div className="space-y-1 rounded-lg bg-muted p-3">
                <p className="font-medium">{review.run.name} · {review.run.agent}</p>
                <p>{phases[review.run.phase] ?? review.run.phase}</p>
                <code className="block text-xs">{review.run.id}</code>
              </div>
              <Dialog.Description className="leading-relaxed">{actions[review.action].description}</Dialog.Description>
              {(changed || query.isError || readOnly) && <p role="alert" className="text-warning">
                {zh ? "运行状态已变化或无法核对，请关闭后刷新。" : "Run changed or could not be verified. Close and refresh."}
              </p>}
              <div className="flex flex-wrap justify-end gap-2">
                <Dialog.Close asChild><Button variant="outline" ref={cancel}>{zh ? "取消" : "Cancel"}</Button></Dialog.Close>
                <Button variant={review.action === "resume" ? "default" : "destructive"}
                  disabled={controlsDisabled || !!changed || query.isError || query.isFetching}
                  onClick={submitControl}>{actions[review.action].confirm}</Button>
              </div>
            </Dialog.Content>
          </Dialog.Portal>
        </Dialog.Root>
      )}
    </>
  );
}
