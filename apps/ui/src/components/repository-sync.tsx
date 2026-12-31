import { useEffect, useState } from "react";
import { Link } from "@tanstack/react-router";
import { ChevronDown, CloudDownload, LoaderCircle } from "lucide-react";
import { trpc } from "../trpc";
import { useLocale } from "../i18n/locale";
import { projectLabels } from "../lib/project-filter";
import { readRepository } from "../lib/project-draft";
import { Button } from "./ui/button";
import { LoadError, Loading } from "./query-feedback";

type Project = {
  id: string;
  name: string;
  namespaceId?: string;
  repo: { remote: string };
};
const control =
  "mt-1 block w-full min-w-0 truncate rounded-md border border-input bg-card px-2 text-sm min-h-11 focus-visible:outline-ring";
type Mode = "incremental" | "history" | "issue" | "change_request";

export function RepositorySync({
  projects,
  selected,
}: {
  projects: Project[];
  selected: string;
}) {
  const { locale } = useLocale();
  const zh = locale === "zh-CN";
  const [open, setOpen] = useState(false);
  const [choice, setChoice] = useState("");
  const current =
    projects.find((p) => p.id === (choice || selected)) ??
    (projects.length === 1 ? projects[0] : undefined);
  const names = projectLabels(projects, []);
  return (
    <section className="rounded-lg border bg-card text-sm">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex w-full items-center gap-3 rounded-lg p-4 text-left hover:bg-muted focus-visible:outline-ring"
      >
        <CloudDownload className="size-5 shrink-0 text-primary" aria-hidden />
        <span className="flex flex-1 flex-wrap items-center gap-x-4 gap-y-1">
          <strong>{zh ? "从仓库同步" : "Sync from repository"}</strong>
          <span className="text-xs text-muted-foreground">
            {zh
              ? "补充 Issue 和 PR / MR，更新关闭与合并状态"
              : "Import issues and pull requests, including closed and merged records"}
          </span>
        </span>
        <ChevronDown
          aria-hidden
          className={open ? "size-4 rotate-180" : "size-4"}
        />
      </button>
      {open && (
        <div className="space-y-4 border-t p-4">
          <label className="block">
            {zh ? "同步项目" : "Sync project"}
            <select
              className={control}
              value={current?.id ?? ""}
              onChange={(e) => setChoice(e.target.value)}
            >
              <option disabled value="">
                {zh ? "选择项目" : "Choose a project"}
              </option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {names.get(p.id) ?? p.name}
                </option>
              ))}
            </select>
          </label>
          {current && (
            <SyncPanel
              project={current}
              key={JSON.stringify([
                current.id,
                current.namespaceId,
                current.repo.remote,
              ])}
            />
          )}
        </div>
      )}
    </section>
  );
}

function SyncPanel({ project }: { project: Project }) {
  const { locale, formatDate } = useLocale();
  const zh = locale === "zh-CN";
  const target = {
    projectId: project.id,
    namespaceId: project.namespaceId ?? "default",
  };
  const info = trpc.repositoryEvents.syncInfo.useQuery(target, {
    retry: false,
  });
  const utils = trpc.useUtils();
  const sync = trpc.repositoryEvents.sync.useMutation({
    onError: () => {
      void info.refetch();
    },
    onSuccess: async () => {
      await Promise.all([
        utils.repositoryEvents.invalidate(),
        utils.work.invalidate(),
      ]);
    },
  });
  const supplement = trpc.repositoryEvents.syncPublicIssue.useMutation({
    onSuccess: async () => {
      await Promise.all([
        utils.repositoryEvents.invalidate(),
        utils.work.invalidate(),
      ]);
    },
  });
  const [credential, setCredential] = useState<string>();
  // Only preselect on initial load. A refetch must not silently switch accounts.
  useEffect(() => {
    if (info.data && credential === undefined) {
      const options = info.data.options;
      setCredential(options.length === 1 ? options[0].binding : "");
    }
  }, [info.data, credential]);
  const [mode, setMode] = useState<Mode>("incremental");
  const [minutes, setMinutes] = useState(0);
  const [reference, setReference] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const choices: Record<Mode, string> = zh
    ? {
        incremental: "增量同步",
        history: "按时间范围",
        issue: "指定 Issue",
        change_request: "指定 PR / MR",
      }
    : {
        incremental: "Incremental",
        history: "Date range",
        issue: "One issue",
        change_request: "One PR / MR",
      };
  if (info.isError)
    return (
      <LoadError
        label={zh ? "无法读取同步权限" : "Could not load sync permissions"}
        retry={() => void info.refetch()}
        busy={info.isFetching}
      />
    );
  if (!info.data)
    return (
      <Loading label={zh ? "正在检查仓库授权" : "Checking repository access"} />
    );
  const { options } = info.data;
  const manage = (
    <Button asChild variant="link" className="min-h-11 px-0">
      <Link
        to="/settings"
        search={{ section: "credentials", projectId: project.id }}
      >
        {zh ? "管理项目凭据" : "Manage credentials"}
      </Link>
    </Button>
  );
  const binding = info.data.publicIssue;
  if (binding)
    return (
      <form
        className="space-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (!supplement.isPending)
            supplement.mutate({
              ...target,
              binding,
              number: Number(reference),
            });
        }}
      >
        <p className="break-all">{binding.path}</p>
        <p className="text-muted-foreground">
          {zh
            ? "仅补录公开 GitHub Issue，不使用凭据。已有工作项不会被覆盖，新工作项需审批。"
            : "Import a public GitHub issue without credentials. Existing work stays unchanged. New work needs approval."}
        </p>
        <label className="block">
          {zh ? "Issue 编号" : "Issue number"}
          <input
            type="number"
            min="1"
            required
            className={control}
            disabled={supplement.isPending}
            value={reference}
            onChange={(e) => {
              supplement.reset();
              setReference(e.target.value);
            }}
          />
        </label>
        <Button disabled={!reference || supplement.isPending}>
          {supplement.isPending
            ? zh
              ? "正在补录…"
              : "Importing…"
            : zh
              ? "补录 Issue"
              : "Import issue"}
        </Button>
        <div role="status">
          {supplement.isSuccess &&
            (supplement.data === "skipped"
              ? zh
                ? "已记录，无需重复补录"
                : "Already recorded"
              : zh
                ? "已同步到收件箱"
                : "Synced to inbox")}
        </div>
        {manage}
        {supplement.isError && (
          <p role="alert">
            {zh
              ? "补录失败。请核对公开仓库和 Issue 编号，或稍后重试。"
              : "Check the public repository and issue number or retry later."}
          </p>
        )}
      </form>
    );
  if (!options.length)
    return (
      <div className="rounded-md bg-muted p-3 leading-relaxed">
        <p>
          {zh
            ? "此项目尚无通过仓库检测的凭据。请授权该仓库并运行权限检测。"
            : "Grant this repository access and run the permission check first."}
        </p>
        {manage}
      </div>
    );
  const grant = options.find((o) => o.binding === credential);
  const history = grant?.history ?? [];
  const since = grant?.since;
  const changed = !!credential && !grant;
  const single = mode === "issue" || mode === "change_request";
  const repo = readRepository(project.repo.remote);
  const value = reference.trim();
  const link = URL.parse(value);
  const segment =
    mode === "issue"
      ? ["issues", "-/issues"]
      : ["pull", "pulls", "-/merge_requests"];
  const raw =
    link &&
    repo &&
    link.origin === "https://" + repo.host &&
    !link.username &&
    !link.password &&
    segment.some(
      (s) =>
        link.pathname ===
        "/" + repo.path + "/" + s + "/" + link.pathname.split("/").at(-1),
    )
      ? link.pathname.split("/").at(-1)!
      : value.replace(/^[#!]/, "");
  const number =
    /^[1-9]\d*$/.test(raw) && Number.isSafeInteger(Number(raw))
      ? Number(raw)
      : undefined;
  const range = mode === "history";
  const valid =
    grant && (!single || number) && (!range || (from && to && from <= to));
  const stats = (row: { added: number; updated: number; skipped: number }) =>
    zh
      ? `新增 ${row.added} · 更新 ${row.updated} · 跳过 ${row.skipped}`
      : `${row.added} added · ${row.updated} updated · ${row.skipped} skipped`;
  return (
    <form
      className="space-y-3"
      onChange={() => {
        if (!sync.isPending) sync.reset();
      }}
      onSubmit={(event) => {
        event.preventDefault();
        if (!valid || !grant || sync.isPending) return;
        sync.mutate({
          ...target,
          id: grant.id,
          revision: grant.revision,
          binding: grant.binding,
          mode,
          windowMinutes:
            mode === "incremental" && minutes ? minutes : undefined,
          number: single ? number : undefined,
          from: range ? new Date(from + "T00:00:00").toISOString() : undefined,
          to: range ? new Date(to + "T23:59:59.999").toISOString() : undefined,
        });
      }}
    >
      {changed && (
        <p role="alert" className="rounded-md bg-muted p-3">
          {zh
            ? "原授权已变化，请重新选择凭据。"
            : "Access changed. Select a credential again."}
        </p>
      )}
      <fieldset
        disabled={sync.isPending}
        className="grid min-w-0 gap-3 sm:grid-cols-2"
      >
        {options.length === 1 && grant ? (
          <p className="min-w-0 self-center text-xs text-muted-foreground [overflow-wrap:anywhere]">
            {zh ? "使用凭据" : "Using credential"} · {options[0].name} ·{" "}
            {options[0].host}
          </p>
        ) : (
          <label className="min-w-0">
            {zh ? "仓库凭据" : "Credential"}
            <select
              className={control}
              value={grant?.binding ?? ""}
              onChange={(e) => setCredential(e.target.value)}
            >
              <option value="" disabled>
                {zh ? "选择凭据" : "Choose credential"}
              </option>
              {options.map((o) => (
                <option key={o.binding} value={o.binding}>
                  {o.name} · {o.host} · {o.id.slice(0, 8)}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="min-w-0">
          {zh ? "同步范围" : "Sync scope"}
          <select
            className={control}
            value={mode}
            onChange={(e) => {
              setMode(e.target.value as Mode);
              setReference("");
              setMinutes(0);
            }}
          >
            {Object.entries(choices).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
        </label>
        {mode === "incremental" &&
          (minutes > 0 || sync.error?.data?.code === "PAYLOAD_TOO_LARGE") && (
            <label className="min-w-0 sm:col-span-2">
              {zh ? "每次同步时长" : "Sync window"}
              <select
                className={control}
                value={minutes}
                onChange={(e) => setMinutes(Number(e.target.value))}
              >
                <option value={0}>
                  {zh ? "同步至当前时间" : "Through now"}
                </option>
                <option value={10080}>{zh ? "7 天" : "7 days"}</option>
                <option value={1440}>{zh ? "1 天" : "1 day"}</option>
                <option value={60}>{zh ? "1 小时" : "1 hour"}</option>
                <option value={1}>{zh ? "1 分钟" : "1 minute"}</option>
              </select>
            </label>
          )}
        {single && (
          <label className="min-w-0 sm:col-span-2">
            {zh ? "编号或本仓库链接" : "Number or repository link"}
            <input
              className={control}
              value={reference}
              onChange={(e) => setReference(e.target.value)}
              placeholder={mode === "issue" ? "#42" : "42"}
              aria-invalid={!!value && !number}
            />
            {value && !number && (
              <span role="alert" className="text-destructive">
                {zh
                  ? "请核对仓库、类型和编号"
                  : "Check the repository, type and number"}
              </span>
            )}
          </label>
        )}
        {range && (
          <>
            <label className="min-w-0">
              {zh ? "更新起始日期" : "Updated from"}
              <input
                className={control}
                type="date"
                value={from}
                max={to}
                onChange={(e) => setFrom(e.target.value)}
              />
            </label>
            <label className="min-w-0">
              {zh ? "更新结束日期" : "Updated through"}
              <input
                className={control}
                type="date"
                value={to}
                min={from}
                onChange={(e) => setTo(e.target.value)}
              />
            </label>
          </>
        )}
      </fieldset>
      <p className="text-xs leading-relaxed text-muted-foreground">
        {grant &&
          mode === "incremental" &&
          (since
            ? (zh ? "增量已同步至 " : "Synced through ") +
              formatDate(since) +
              " · "
            : zh
              ? "首次同步最近 30 天的更新。"
              : "Initial sync covers the last 30 days. ")}
        {zh
          ? "新导入的开放 Issue 进入待审批队列，不自动执行。"
          : "Imported open issues require approval. No automatic execution."}
      </p>
      <div className="flex flex-wrap items-center gap-3">
        <Button
          type="submit"
          className="min-h-11"
          disabled={!valid || sync.isPending}
        >
          {sync.isPending ? (
            <LoaderCircle aria-hidden className="motion-safe:animate-spin" />
          ) : (
            <CloudDownload aria-hidden />
          )}
          {sync.isPending
            ? zh
              ? "正在同步…"
              : "Syncing…"
            : sync.error && !changed
              ? zh
                ? "重试同步"
                : "Retry sync"
              : sync.data?.partial
                ? zh
                  ? "继续同步"
                  : "Continue sync"
                : zh
                  ? "立即同步"
                  : "Sync now"}
        </Button>
        <div role="status" className="text-success">
          {grant && sync.data && stats(sync.data)}
          {grant && sync.data?.partial && (
            <p className="text-foreground">
              {zh
                ? "本段已完成，仍有后续时间段。"
                : "Window complete. More records may remain."}
            </p>
          )}
        </div>
      </div>
      {sync.error && !changed && (
        <p
          role="alert"
          className="rounded-md bg-danger-soft p-3 text-destructive"
        >
          {sync.error.data?.code === "PAYLOAD_TOO_LARGE"
            ? mode === "incremental"
              ? zh
                ? "超过分页上限，请选择较短时长，从原进度继续。"
                : "Page limit reached. Choose a shorter window to continue."
              : zh
                ? "记录过多，请缩小时间范围。"
                : "Narrow the date range."
            : sync.error.data?.code === "TOO_MANY_REQUESTS"
              ? zh
                ? "平台已限流，请稍后重试。"
                : "Rate limited. Try again later."
              : zh
                ? "同步失败，请检查仓库权限、记录编号和平台连接后重试。"
                : "Check repository access, record number and connectivity, then retry."}
        </p>
      )}
      {!!history.length && (
        <details key={credential} className="border-t">
          <summary className="cursor-pointer py-3 font-medium [overflow-wrap:anywhere]">
            {zh ? "最近同步" : "Recent syncs"} · {grant?.name} ·{" "}
            {formatDate(history[0].at)}
          </summary>
          <ul className="divide-y">
            {history.map((row) => (
              <li
                key={row.at}
                className="flex flex-wrap justify-between gap-2 py-3 text-xs"
              >
                <span>
                  {formatDate(row.at)} · {choices[row.mode as Mode]}
                </span>
                <span>{stats(row)}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </form>
  );
}
