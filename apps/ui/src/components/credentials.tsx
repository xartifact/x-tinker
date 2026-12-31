import { LoadError } from "./query-feedback";
import { TRPCClientError } from "@trpc/client";
import { Link } from "@tanstack/react-router";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { CircleCheck, History, Plus, RotateCw, Terminal } from "lucide-react";
import { credentialExpiry } from "../lib/credential-expiry";
import { useLocale } from "../i18n/locale";
import { trpc } from "../trpc";
import { Button } from "./ui/button";
import { Input } from "./ui/input";

function useText() {
  const { locale } = useLocale();
  return (zh: string, en: string) => (locale === "zh-CN" ? zh : en);
}

function useInventory() {
  return trpc.credentials.list.useQuery(undefined, {
    refetchOnWindowFocus: "always",
    refetchInterval: ({ state }) => {
      const delay = state.data?.nextExpiryCheckMs;
      if (delay == null) return false;
      if (state.status === "error") return 30_000;
      return Math.min(delay, 86_400_000);
    },
  });
}
type Inventory = NonNullable<ReturnType<typeof useInventory>["data"]>;
type Entry = Inventory["entries"][number];

function statusLabel(status: string, t: ReturnType<typeof useText>) {
  const labels: Record<string, string> = {
    restore_pending: t("备份已恢复，凭据待确认", "Restored credential awaiting review"),
    restore_confirmed: t("已重新确认授权", "Restored access confirmed"),
    browsed: t("已浏览仓库", "Browsed repositories"),
    created: t("已添加", "Added"),
    updated: t("已更新", "Updated"),
    revoked: t("已撤销", "Revoked"),
    rotated: t("已轮换", "Rotated"),
    connected: t("账号验证通过", "Authenticated"),
    missing: t("凭据不可用", "Credential unavailable"),
    repository_changed: t(
      "仓库 ID 已变更。请核对项目绑定和仓库身份后再授权。",
      "Repository ID changed. Verify the project binding and repository before authorizing access again.",
    ),
    blocked: t("授权范围不匹配", "Out of scope"),
    unavailable: t("无法验证服务", "Service unavailable"),
    expired: t("已过期", "Expired"),
    invalid: t("认证失败", "Authentication failed"),
    denied: t("无权访问或仓库不存在", "Access denied or repository missing"),
    push: t("平台报告可推送", "Push permission reported"),
    pull: t("平台报告可拉取", "Pull permission reported"),
    gitlab_guest: "GitLab · Guest",
    gitlab_planner: "GitLab · Planner",
    gitlab_reporter: "GitLab · Reporter",
    gitlab_developer: "GitLab · Developer",
    gitlab_maintainer: "GitLab · Maintainer",
    gitlab_owner: "GitLab · Owner",
    gitlab_admin: "GitLab · Admin",
    visible: t("仓库可见，写权限未知", "Visible, write access unknown"),
  };
  return labels[status] ?? t("尚未检测", "Not checked");
}

// Matches saveInput.projects. Keep the selection independent of the filtered rows.
const grantLimit = 200;
function GrantPicker({ projects, selected, change, stale }: {
  projects: Inventory["hosts"][number]["projects"];
  selected: Set<string>;
  change: (value: Set<string>) => void;
  stale: Entry["projects"];
}) {
  const t = useText();
  const [search, setSearch] = useState("");
  const [review, setReview] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const query = search.trim().toLowerCase();
  const rows = projects.filter(p => (!review || selected.has(p.projectId)) &&
    [p.name, p.projectId, p.path, p.repositoryId].some(value => value?.toLowerCase().includes(query)));
  function clear() {
    setSearch("");
    setReview(false);
    field.current?.focus();
  }
  return (
    <fieldset className="min-w-0 space-y-2 sm:col-span-2">
      <legend className="font-medium">{t("允许使用的项目", "Authorized projects")}</legend>
      {stale.length > 0 && (
        <details className="rounded-lg bg-warning-soft p-3 text-xs text-warning">
          <summary className="cursor-pointer leading-5">
            {t(`${stale.length} 项旧授权已失效，保存时将移除。查看范围`,
              `${stale.length} outdated grants will be removed on save. Review scope`)}
          </summary>
          <ul className="mt-2 space-y-1 break-all">
            {stale.map(p => <li key={p.projectId}>{p.projectId} · {p.path}{p.repositoryId && ` · ID ${p.repositoryId}`}</li>)}
          </ul>
        </details>
      )}
      {!projects.length ? (
        <p className="text-xs text-muted-foreground">
          {t("此实例暂无可授权的项目。可先保存凭据，关联仓库后再授权。",
            "No projects on this host yet. Save the credential and grant access after linking a repository.")}
        </p>
      ) : (
        <>
          <Input ref={field} type="search" autoComplete="off" value={search} className="h-11 md:h-9"
            aria-label={t("搜索授权项目", "Search project grants")}
            placeholder={t("项目名称、ID 或仓库路径", "Project name, ID or repository path")}
            onChange={event => setSearch(event.target.value)}
            onKeyDown={event => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === "Enter") event.preventDefault();
              if (event.key === "Escape") { event.preventDefault(); clear(); }
            }} />
          <div className="flex flex-wrap items-center justify-between gap-1">
            <span role="status" className="text-xs text-muted-foreground">
              {t(`已选 ${selected.size} · 显示 ${rows.length}/${projects.length}`,
                `${selected.size} selected · Showing ${rows.length}/${projects.length}`)}
            </span>
            <Button ref={toggle} type="button" variant="outline" size="sm" aria-pressed={review}
              className="min-h-11 aria-pressed:border-primary aria-pressed:bg-accent md:min-h-9"
              onClick={() => { setReview(!review); setSearch(""); }}>
              {t("只看已选", "Selected only")}
            </Button>
          </div>
          {rows.length ? (
            <div key={JSON.stringify([review, query])} className="max-h-56 divide-y overflow-y-auto rounded-lg border bg-card">
              {rows.map(p => (
                <label className="flex min-h-11 cursor-pointer items-center gap-3 p-3 hover:bg-muted has-checked:bg-accent has-focus-visible:outline-2 has-focus-visible:-outline-offset-2 has-focus-visible:outline-ring"
                  key={p.projectId}>
                  <input type="checkbox" name="projects" value={p.projectId} className="size-4 shrink-0 accent-primary"
                    checked={selected.has(p.projectId)} disabled={selected.size >= grantLimit && !selected.has(p.projectId)}
                    onChange={event => {
                      const next = new Set(selected);
                      if (event.target.checked) next.add(p.projectId);
                      else {
                        next.delete(p.projectId);
                        if (review) toggle.current?.focus();
                      }
                      change(next);
                    }} />
                  <span className="min-w-0 [overflow-wrap:anywhere]">
                    <span className="block font-medium">{p.name}{p.name !== p.projectId && ` · ${p.projectId}`}</span>
                    <span className="block text-xs text-secondary-foreground">{p.path}{p.repositoryId && ` · ID ${p.repositoryId}`}</span>
                  </span>
                </label>
              ))}
            </div>
          ) : (
            <div className="rounded-lg border border-dashed p-3 text-center text-sm">
              <p>{review && !selected.size ? t("尚未选择项目", "No projects selected") : t("没有匹配的项目", "No matching projects")}</p>
              <Button variant="link" type="button" onClick={clear}>{t("显示全部项目", "Show all projects")}</Button>
            </div>
          )}
          <p className="text-xs text-muted-foreground">
            {selected.size >= grantLimit
              ? t("已达到 200 个项目的上限，请先取消部分授权。", "Limit of 200 projects reached. Deselect a project to add another.")
              : selected.size ? t("保存时包含筛选隐藏的已选项目。", "Saving includes selected projects hidden by filters.")
                : t("未勾选时不授予项目权限。", "No project access until you select a project.")}
          </p>
        </>
      )}
    </fieldset>
  );
}

type EditSnapshot = { data: Inventory; entry?: Entry; generation: number };

function GitLabCheck({ domain }: { domain: string }) {
  const t = useText();
  const [path, setPath] = useState("");
  const [feedback, setFeedback] = useState<"copied" | "manual">();
  const field = useRef<HTMLTextAreaElement>(null);
  const parts = path.trim().replace(/\.git$/, "").split("/");
  if (!/^[a-z0-9][a-z0-9.-]*(?::[0-9]{1,5})?$/i.test(domain)) return null;
  const valid = parts.length >= 2 && parts.every(part => /^[a-z0-9_][a-z0-9._-]*$/i.test(part));
  const command = "x-tinker connection check-gitlab " + domain + "/" + parts.join("/");
  return (
    <details className="min-w-0 rounded-lg border bg-muted/40 px-3 text-sm sm:col-span-2">
      <summary className="cursor-pointer py-3 font-medium">{t("用本机 glab 检查 GitLab", "Check GitLab with local glab")}</summary>
      <div className="space-y-3 pb-3">
        <p className="text-xs leading-relaxed text-muted-foreground">{t(
          "先在终端登录，再检查项目和 Webhook 读取权限。此检查不会给服务器授权。",
          "Sign in locally, then check project and webhook read access. This does not grant server access.",
        )}</p>
        <code className="block select-all text-xs [overflow-wrap:anywhere]">glab auth login --hostname {domain}</code>
        <label className="block">
          {t("GitLab 项目路径", "GitLab project path")}
          <Input value={path} autoComplete="off" placeholder="team/subgroup/project" maxLength={255}
            onKeyDown={event => { if (event.key === "Enter") event.preventDefault(); }}
            onChange={event => { setPath(event.target.value); setFeedback(undefined); }}
            aria-invalid={!!path && !valid} aria-describedby={path && !valid ? "glab-path-error" : undefined} />
        </label>
        {path && !valid && <p id="glab-path-error" className="text-xs text-destructive">
          {t("只填命名空间和项目名，例如 team/project。", "Enter the namespace and project only, e.g. team/project.")}
        </p>}
        {valid && <>
          <textarea readOnly ref={field} value={command} rows={5} aria-label={t("只读检查命令", "Read-only check command")}
            onFocus={e => e.currentTarget.select()} className="block max-h-48 min-h-20 w-full rounded-md border bg-card p-2 font-mono text-xs [field-sizing:content] [overflow-wrap:anywhere]" />
          <Button type="button" variant="outline" className="min-h-11" onClick={async () => {
            try {
              await navigator.clipboard.writeText(command);
              if (field.current?.value === command) setFeedback("copied");
            } catch {
              if (field.current?.value !== command) return;
              field.current.select();
              setFeedback("manual");
            }
          }}><Terminal aria-hidden />{t("复制检查命令", "Copy check command")}</Button>
          <p role="status" className="text-xs">{feedback === "copied" ? t("命令已复制。", "Command copied.")
            : feedback === "manual" ? t("已选中命令，请手动复制。", "Command selected. Copy it manually.") : null}</p>
        </>}
      </div>
    </details>
  );
}

function Editor({ snapshot, current, unavailable, close, reload }: {
  snapshot: EditSnapshot;
  current: Inventory;
  unavailable: boolean;
  close: () => void;
  reload: () => Promise<void>;
}) {
  const t = useText();
  // Keep labels, checked boxes and submitted paths on the same inventory snapshot.
  const { data, entry, generation } = snapshot;
  const heading = useRef<HTMLHeadingElement>(null);
  const warning = useRef<HTMLDivElement>(null);
  const [conflict, setConflict] = useState(false);
  const [loading, setLoading] = useState(false);
  const [retry, setRetry] = useState(false);
  const latest = entry && current.entries.find(e => e.id === entry.id);
  const removed = !!entry && !latest;
  const [busy, setBusy] = useState(false);
  // An acknowledged save refreshes the parent list before this editor closes.
  const stale = conflict || (!busy && (removed || latest?.revision !== entry?.revision || latest?.restoreId !== entry?.restoreId));
  useEffect(() => {
    heading.current?.focus({ preventScroll: true });
    heading.current?.scrollIntoView({ block: "center" });
  }, []);
  useEffect(() => {
    if (conflict || retry || removed) warning.current?.focus();
  }, [conflict, retry, removed]);
  async function resetDraft() {
    setLoading(true);
    setRetry(false);
    try {
      await reload();
    } catch {
      setRetry(true);
    } finally {
      setLoading(false);
    }
  }
  const utils = trpc.useUtils();
  const [error, setError] = useState<string>();
  const [domain, setDomain] = useState(entry?.host ?? "github.com");
  const [checked, setChecked] = useState(() => new Set(entry?.projects.filter(g => g.valid).map(g => g.projectId)));
  const host = data.hosts.find((h) => h.host === domain);
  const managed = data.managed && window.isSecureContext;
  const sources = [
    ...(domain === "github.com" ? [{ id: "gh", label: "GitHub CLI · Server" }] : []),
    ...data.references
      .filter((r) => r.host === domain)
      .map((r) => ({
        id: r.kind + ":" + r.alias,
        label: (r.kind === "file" ? "Secret" : "Env") + " · " + r.alias,
      })),
    ...(managed || entry?.source.kind === "managed"
      ? [{ id: "managed", label: t("加密托管令牌", "Encrypted access token") }]
      : []),
  ];
  const [selected, setSelected] = useState(
    entry ? entry.source.kind + ("alias" in entry.source ? ":" + entry.source.alias : "") : "",
  );
  const source = sources.find((s) => s.id === selected)?.id ?? (entry ? undefined : sources[0]?.id);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!source || busy || unavailable || stale || loading) return;
    const form = new FormData(event.currentTarget);
    const [kind, alias] = source.split(":");
    const expires = String(form.get("expires") || "");
    setBusy(true);
    setError(undefined);
    try {
      await utils.client.credentials.save.mutate({
        id: entry?.id,
        revision: entry?.revision,
        confirmRestore: form.has("confirmRestore") ? entry?.restoreId : undefined,
        host: domain,
        name: String(form.get("name") || domain),
        namespace: String(form.get("namespace") || "").trim() || undefined,
        projects: (host?.projects ?? [])
          .filter((p) => checked.has(p.projectId))
          .map(({ projectId, path, repositoryId }) => ({ projectId, path, repositoryId })),
        expiresAt: credentialExpiry(expires, entry?.expiresAt),
        source:
          kind === "gh"
            ? { kind }
            : kind === "managed"
              ? { kind, token: String(form.get("token") || "") || undefined }
              : { kind: kind === "env" ? "env" : "file", alias },
      });
      await utils.credentials.list.invalidate();
      close();
    } catch (failure) {
      if (failure instanceof TRPCClientError && failure.data?.code === "CONFLICT") {
        setConflict(true);
        await utils.credentials.list.invalidate();
      } else setError(t("保存失败，请检查凭据来源和项目授权。", "Save failed. Check source and scope."));
    } finally {
      setBusy(false);
    }
  }
  const select = "mt-1 h-10 w-full rounded-lg border bg-card px-3";
  return (
    <form onSubmit={submit} className="space-y-4 rounded-xl border bg-muted/30 p-4 text-sm">
      <h3 ref={heading} tabIndex={-1} className="scroll-mt-5 break-all rounded font-semibold focus-visible:outline-2 focus-visible:outline-ring">
        {entry ? t("管理凭据", "Manage credential") : t("添加凭据", "Add credential")}
        {entry && <span className="ml-2 text-xs font-normal text-muted-foreground">{entry.name} · v{entry.revision}</span>}
      </h3>
      {generation > 0 && !stale && <p role="status" className="text-xs text-muted-foreground">
        {t("已加载最新配置。请核对来源和项目授权后再保存。", "Latest settings loaded. Review the source and grants before saving.")}
      </p>}
      <fieldset disabled={busy || stale || loading} className="grid min-w-0 grid-cols-1 gap-4 sm:grid-cols-2">
        <label>
          {t("代码托管实例", "Git host")}
          <select
            className={select}
            disabled={!!entry}
            value={domain}
            onChange={(e) => {
              setChecked(new Set());
              setDomain(e.target.value);
              setSelected("");
            }}
          >
            {data.hosts.map((h) => (
              <option key={h.host} value={h.host}>
                {h.host}
              </option>
            ))}
          </select>
        </label>
        <label>
          {t("授权来源", "Credential source")}
          <select className={select} value={source ?? ""} onChange={(e) => setSelected(e.target.value)}>
            {!source && (
              <option value="" disabled>
                {t("没有可用来源", "No source available")}
              </option>
            )}
            {sources.map((s) => (
              <option key={s.id} value={s.id}>
                {s.label}
              </option>
            ))}
          </select>
        </label>
        {host?.provider === "gitlab" && <GitLabCheck key={"glab-" + domain} domain={domain} />}
        {source === "managed" && managed && (
          <label className="sm:col-span-2">
            {entry?.source.kind === "managed"
              ? t("替换令牌，留空保留原值", "Replacement token, blank keeps current value")
              : t("访问令牌", "Access token")}
            <Input
              key={domain}
              name="token"
              type="password"
              autoComplete="new-password"
              required={entry?.source.kind !== "managed"}
              maxLength={8192}
            />
          </label>
        )}
        {!managed && !data.managedKeyMismatch && (
          <p className="text-xs text-muted-foreground sm:col-span-2">
            {!data.managed
              ? t(
                  "请配置有效的 X_TINKER_CREDENTIAL_KEY 或 X_TINKER_CREDENTIAL_KEY_FILE，二选一。",
                  "Set either X_TINKER_CREDENTIAL_KEY or X_TINKER_CREDENTIAL_KEY_FILE to enable managed tokens.",
                )
              : t("请通过 HTTPS 或 localhost 输入令牌。", "Use HTTPS or localhost for token entry.")}{" "}
            {t("外部密钥由部署环境提供。", "External secrets come from the deployment.")}
          </p>
        )}
        <label>
          {t("显示名称", "Display name")}
          <Input name="name" maxLength={80} defaultValue={entry?.name} placeholder={domain} />
        </label>
        <label>
          {t("到期日期（可选，UTC）", "Expiry (optional, UTC)")}
          <Input name="expires" type="date" defaultValue={entry?.expiresAt?.slice(0, 10)} />
        </label>
        {host && host.provider !== "github" && (
          <label key={"browse-" + domain} className="sm:col-span-2">
            {t("可浏览的命名空间（可选）", "Browsable namespace (optional)")}
            <Input
              name="namespace"
              maxLength={255}
              placeholder={host.provider === "gitlab" ? "team/subgroup" : "team"}
              defaultValue={entry?.namespace}
            />
            <span className="text-xs text-muted-foreground">
              {t(
                "填写后可在新建项目时选择此范围的仓库。留空关闭。",
                "Enable repository selection in this namespace. Leave blank to disable.",
              )}
            </span>
          </label>
        )}
        <GrantPicker key={domain} projects={host?.projects ?? []} selected={checked} change={setChecked}
          stale={entry?.projects.filter(g => !g.valid) ?? []} />
      </fieldset>
      {entry?.restoreId && (
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" name="confirmRestore" required disabled={busy || stale || loading} />
          {t("我已核对备份后的授权变更，确认重新启用此凭据。", "I reviewed access changes since the backup and confirm reactivating this credential.")}
        </label>
      )}
      {stale ? (
        <div ref={warning} tabIndex={-1} className="space-y-2 rounded-lg bg-warning-soft p-3 text-sm text-warning focus-visible:outline-2 focus-visible:outline-ring">
          <p role="alert">
            {removed ? t("此凭据已撤销，无法保存。请关闭编辑器。", "Credential revoked. Close the editor. Changes cannot be saved.")
              : retry ? t("读取失败，草稿已保留。请重试。", "Reload failed. Your draft is intact. Try again.")
              : t("凭据或仓库已变更，已暂停保存。请重新加载并核对授权。",
                "Credential or repository changed. Reload and review access before saving.")}
            {!removed && !retry && source === "managed" && managed &&
              t("未保存的令牌需要重新输入。", " Re-enter any unsaved token after reloading.")}
          </p>
          {!removed && <Button type="button" variant="outline" size="sm"
            className="h-auto min-h-11 max-w-full whitespace-normal text-foreground md:min-h-9"
            disabled={busy || loading} onClick={() => void resetDraft()}>
            <RotateCw aria-hidden className={loading ? "motion-safe:animate-spin" : ""} />
            {loading ? t("正在加载…", "Loading…") : t("放弃草稿并重新加载", "Discard draft and reload")}
          </Button>}
        </div>
      ) : error && <p role="alert" className="text-destructive">{error}</p>}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" onClick={close} disabled={busy || loading}>
          {t("取消", "Cancel")}
        </Button>
        <Button disabled={!source || busy || unavailable || stale || loading}>{t("保存凭据", "Save credential")}</Button>
      </div>
    </form>
  );
}

export function CredentialCenter() {
  const t = useText();
  const { formatDate } = useLocale();
  const query = useInventory();
  const data = query.data;
  const [editing, setEditing] = useState<EditSnapshot>();
  const opener = useRef<HTMLButtonElement>(null);
  function openEditor(button: HTMLButtonElement, entry?: Entry) {
    if (!data) return;
    opener.current = button;
    setEditing({ entry, data, generation: 0 });
  }
  function closeEditor() {
    setEditing(undefined);
    requestAnimationFrame(() => {
      if (opener.current?.isConnected) opener.current.focus();
      else addButton.current?.focus();
    });
  }
  const addButton = useRef<HTMLButtonElement>(null);
  async function reloadEditor() {
    if (!editing) return;
    const fresh = await query.refetch({ throwOnError: true });
    if (!fresh.data) throw new Error("Missing inventory");
    const entry = fresh.data.entries.find(e => e.id === editing.entry?.id);
    // Leave the original identity pinned when revoked. Never fall back to creation.
    if (editing.entry && !entry) return;
    setEditing({ data: fresh.data, entry, generation: editing.generation + 1 });
  }
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const detect = trpc.credentials.detect.useMutation();
  const checking = trpc.credentials.check.useMutation();
  const client = trpc.useUtils().client.credentials;
  async function run(action: () => Promise<unknown>) {
    if (busy) return;
    setBusy(true);
    setError(false);
    try {
      await action();
      await query.refetch();
    } catch {
      setError(true);
      await query.refetch();
    } finally {
      setBusy(false);
    }
  }
  if (!data)
    return (
      query.error ? <LoadError label={t("无法加载凭据", "Cannot load credentials")} retry={() => void query.refetch()} busy={query.isFetching} />
        : <p role="status">{t("加载中…", "Loading…")}</p>
    );
  return (
    <div className="space-y-4 text-sm">
      {!query.isError && <div className="flex flex-wrap items-center justify-between gap-3">
        <Button type="button" variant="outline" size="sm" disabled={busy || query.isFetching}
          onClick={() => void query.refetch()}>
          <RotateCw aria-hidden className={query.isFetching ? "motion-safe:animate-spin" : ""} />
          {t("刷新凭据", "Refresh credentials")}
        </Button>
        <Button variant="outline" size="sm" disabled={busy} onClick={() => run(() => detect.mutateAsync())}>
          <Terminal />
          {t("检测服务器上的 gh", "Detect gh on server")}
        </Button>
        <Button size="sm" disabled={busy || editing !== undefined} ref={addButton} onClick={event => openEditor(event.currentTarget)}>
          <Plus />
          {t("添加凭据", "Add credential")}
        </Button>
      </div>}
      {query.isError && (
        <LoadError label={t("无法更新凭据列表，已暂停保存和权限检测。", "Cannot refresh credentials. Saving and access checks are paused.")}
          retry={() => void query.refetch()} busy={query.isFetching} />
      )}
      {!query.isError && data.managedKeyMismatch && (
        <p role="alert" className="text-destructive">
          {t(
            "部分托管凭据无法解密，已暂停新增和替换令牌。请核对主密钥与凭据文件，恢复原密钥后重启服务。",
            "Some managed credentials cannot be decrypted. Adding or replacing tokens is disabled. Check the credential file and restore the original master key before restarting.",
          )}
        </p>
      )}
      {!query.isError && detect.data && (
        <p role="status">
          {detect.data.available
            ? t(
                "服务器上的 GitHub CLI 已授权，可选择此来源。",
                "Server GitHub CLI is authenticated and available.",
              )
            : t("未检测到可用的 GitHub CLI 登录。", "No active GitHub CLI login detected.")}
        </p>
      )}
      {editing !== undefined && (
        <Editor key={editing.generation} snapshot={editing} current={data} unavailable={query.isError}
          close={closeEditor} reload={reloadEditor} />
      )}
      {busy && <p role="status">{t("处理中…", "Working…")}</p>}
      {error && (
        <p role="alert" className="text-destructive">
          {t("操作失败，请核对最新凭据后重试。", "Operation failed. Check the latest credential and retry.")}
        </p>
      )}
      {!query.isError && !data.entries.length && editing === undefined && (
        <p className="rounded-xl border border-dashed p-5 text-center text-muted-foreground">
          {t(
            "尚未添加凭据。可复用 GitHub CLI 登录或引用外部密钥。",
            "No credentials yet. Reuse GitHub CLI or reference an external secret.",
          )}
        </p>
      )}
      {!query.isError && data.entries.map((e) => {
        const state = e.expiry;
        const current = checking.variables?.id === e.id && checking.variables.revision === e.revision
          ? checking.variables : undefined;
        const status = e.restoreId ? "restore_pending" : state === "expired" ? state : (e.accountCheck?.status ?? "");
        const accountPending = current && !current.projectId && checking.isPending;
        const accountFailed = current && !current.projectId && checking.isError;
        const good = !accountPending && !accountFailed && status === "connected";
        return (
          <article key={e.id} className="space-y-3 rounded-xl border p-4">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0">
                <h3 className="break-all font-semibold">{e.name}</h3>
                <p className="mt-1 break-all text-xs text-muted-foreground">
                  {e.host} ·{" "}
                  {e.source.kind === "gh"
                    ? "GitHub CLI"
                    : e.source.kind === "managed"
                      ? t("加密托管", "Encrypted")
                      : e.source.kind + " · " + e.source.alias}
                </p>
              </div>
              <span
                role="status"
                className={
                  "flex items-center gap-1 text-xs " +
                  (good ? "text-success" : status ? "text-destructive" : "text-muted-foreground")
                }
              >
                {good && <CircleCheck className="size-4" />}
                {accountPending ? t("正在检测…", "Checking…") : accountFailed
                  ? t("未能确认结果", "Check unconfirmed") : status === "denied"
                    ? t("账号访问被拒绝", "Account access denied") : statusLabel(status, t)}
              </span>
            </div>
            {e.expiresAt && (
              <p className={state ? "text-destructive" : "text-muted-foreground"}>
                {state === "soon" ? t("即将到期", "Expiring soon") : t("到期", "Expires")} ·{" "}
                <time dateTime={e.expiresAt}>{e.expiresAt.replace("T", " ").replace(/Z$/, " UTC")}</time>
              </p>
            )}
            {e.accountCheck && !e.restoreId && state !== "expired" && (
              <p className="text-xs text-muted-foreground">
                {t("账号检测", "Account check")} · <time dateTime={e.accountCheck.time}>{formatDate(e.accountCheck.time)}</time>
              </p>
            )}
            {e.projects.map((p) => (
              <div
                key={p.projectId}
                className="flex flex-wrap items-center justify-between gap-1 border-t pt-2"
              >
                <div className="min-w-0 flex-1 basis-48 space-y-1 break-all text-xs">
                  <p>{p.projectId} · {p.path}{p.repositoryId && ` · ID ${p.repositoryId}`}</p>
                  {p.valid && !e.restoreId && state !== "expired" && (
                    <AccessResult entry={e} projectId={p.projectId}
                      pending={current?.projectId === p.projectId && checking.isPending}
                      failed={current?.projectId === p.projectId && checking.isError} />
                  )}
                </div>
                {p.valid ? (
                  <Button
                    variant="outline"
                    size="sm"
                    aria-label={t("检测仓库权限", "Check repository") + " · " + p.projectId + " · " + e.name}
                    disabled={busy || !!e.restoreId || state === "expired"}
                    onClick={() =>
                      run(() =>
                        checking.mutateAsync({
                          revision: e.revision,
                          id: e.id,
                          projectId: p.projectId,
                        }),
                      )
                    }
                  >
                    {t("检测仓库权限", "Check repository")}
                  </Button>
                ) : (
                  <span className="text-destructive">{t("请重新授权", "Reauthorize")}</span>
                )}
              </div>
            ))}
            <div className="flex flex-wrap gap-1">
              <Button
                variant="secondary"
                size="sm"
                disabled={busy || !!e.restoreId || state === "expired"}
                onClick={() => run(() => checking.mutateAsync({ revision: e.revision, id: e.id }))}
              >
                {t("验证账号", "Check account")}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                disabled={busy || editing !== undefined}
                onClick={event => openEditor(event.currentTarget, e)}
              >
                {t("管理", "Manage")}
              </Button>
              <Button
                variant="ghost"
                className="text-destructive"
                size="sm"
                disabled={busy || editing !== undefined}
                onClick={() => {
                  if (
                    confirm(
                      t(
                        "撤销本系统中的引用？上游令牌仍需在原平台撤销。",
                        "Remove access here? Revoke the upstream token separately.",
                      ),
                    )
                  )
                    void run(() => client.revoke.mutate({ id: e.id, revision: e.revision }));
                }}
              >
                {t("撤销", "Revoke")}
              </Button>
            </div>
          </article>
        );
      })}
      {!query.isError && !!data.audit.length && <AuditLog records={data.audit} />}
    </div>
  );
}

function AuditLog({ records }: { records: Inventory["audit"] }) {
  const t = useText();
  const { formatDate } = useLocale();
  const [filter, setFilter] = useState("");
  const search = useRef<HTMLInputElement>(null);
  const terms = filter.toLowerCase().trim().split(/\s+/);
  const rows = records.map(a => ({
    ...a,
    label: statusLabel(a.action, t),
    version: a.revision === undefined ? "" : "v" + a.revision,
  })).filter(a => {
    const text = [a.name, a.projectId, a.repositoryId, a.label, a.action, a.version].join(" ").toLowerCase();
    return terms.every(term => text.includes(term));
  });
  return (
    <details className="rounded-xl border px-3">
      <summary className="flex cursor-pointer items-center gap-2 py-3 font-medium">
        <History aria-hidden className="size-4" />
        {t("操作记录", "Audit log")} · {records.length}
      </summary>
      <Input ref={search} type="search" value={filter} onChange={event => setFilter(event.target.value)}
        aria-label={t("搜索凭据操作记录", "Search credential history")}
        placeholder={t("凭据、项目、仓库 ID 或操作", "Credential, project, repository ID or action")} />
      <div className="flex min-h-11 items-center justify-between text-xs text-muted-foreground">
        <span role="status">{rows.length
          ? t(`匹配 ${rows.length} 条`, `${rows.length} matches`)
          : t("没有匹配的操作", "No matching activity")}</span>
        {filter && <Button type="button" variant="ghost" size="sm" onClick={() => {
          search.current?.focus();
          setFilter("");
        }}>{t("清除搜索", "Clear search")}</Button>}
      </div>
      {!!rows.length && <ol tabIndex={0} aria-label={t("操作记录", "Audit log")} className="max-h-60 overflow-y-auto">
        {rows.map((a, i) => (
          <li key={i} className="space-y-1 break-all border-t py-3 text-xs">
            <div className="flex flex-wrap justify-between gap-2 text-sm font-medium">
              <span>{a.name} {a.version}</span>
              <span className="text-primary">{a.label}</span>
            </div>
            <p className="text-muted-foreground">
              {formatDate(a.time)} {a.projectId && ` · ${a.projectId}`}
              {a.repositoryId && ` · ID ${a.repositoryId}`}
            </p>
          </li>
        ))}
      </ol>}
    </details>
  );
}

export function CredentialSummary() {
  const { data, isError } = useInventory();
  const t = useText();
  if (isError) return t("凭据列表暂不可用", "Credentials temporarily unavailable");
  const count = data?.entries.filter((e) => e.expiry).length;
  return (
    <>
      {count
        ? t(`${count} 项已过期或即将到期`, `${count} expired or expiring soon`)
        : t("管理 Git 授权与项目访问范围", "Manage Git credentials and project access")}
    </>
  );
}

// The server checks the saved binding again at use time, even when this view is stale.
function AccessResult({ entry, projectId, pending, failed }: {
  entry: Entry; projectId: string; pending?: boolean; failed?: boolean;
}) {
  const t = useText();
  const { formatDate } = useLocale();
  const grant = entry.projects.find(p => p.projectId === projectId && p.valid);
  const result = grant?.lastCheck;
  const blocker = entry.restoreId ? "restore_pending" : entry.expiry === "expired" ? "expired" : undefined;
  const recheck = !blocker && !result && grant?.recheck;
  const status = blocker ?? result?.status ?? "";
  const good = status.startsWith("gitlab_") || ["push", "pull", "visible"].includes(status);
  return (
    <p role="status" className="w-full text-xs [overflow-wrap:anywhere]">
      {pending ? t("正在检测…", "Checking…") : failed ? t("未能确认结果", "Check unconfirmed") : recheck ? (
        <span className="break-normal text-warning">
          {recheck === "identity"
            ? t("账号身份已变化或尚未核对，请重新检测仓库权限。", "Account changed or was unverified. Recheck repository access.")
            : t("此前账号验证失败，请重新检测仓库权限。", "Previous account check failed. Recheck repository access.")}
        </span>
      ) : (
        <>
          <span className={good ? "text-success" : status ? "text-warning" : "text-muted-foreground"}>
            {statusLabel(status, t)}
          </span>
          {!blocker && result && <time className="ml-2 text-muted-foreground" dateTime={result.time}>{formatDate(result.time)}</time>}
        </>
      )}
    </p>
  );
}

export function RepositoryAccess({ projectId }: { projectId: string }) {
  const t = useText();
  const inventory = useInventory();
  const utils = trpc.useUtils();
  const check = trpc.credentials.check.useMutation({
    onSettled: () => utils.credentials.list.invalidate(),
  });
  const entries =
    inventory.data?.entries.filter((e) => e.projects.some((g) => g.projectId === projectId && g.valid)) ?? [];
  return (
    <section className="mb-4 space-y-2 border-b pb-4 text-sm">
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-medium">{t("已保存仓库的访问权限", "Saved repository access")}</h3>
        <Link className="text-xs text-primary hover:underline" to="/settings" search={{ section: "credentials", projectId }}>
          {t("凭据管理", "Credentials")}
        </Link>
      </div>
      {inventory.isLoading && <p role="status">{t("正在加载凭据…", "Loading credentials…")}</p>}
      {inventory.error ? (
        <LoadError label={t("无法加载凭据", "Cannot load credentials")} retry={() => void inventory.refetch()} busy={inventory.isFetching} />
      ) : (
        inventory.data &&
        !entries.length && (
          <p className="text-xs text-muted-foreground">
            {t("没有为此仓库授权的凭据。", "No credentials granted for this repository.")}
          </p>
        )
      )}
      {!inventory.isError && entries.map((e) => (
        <div key={e.id} className="flex flex-wrap items-center justify-between gap-1">
          <span className="break-all">{e.name}</span>
          <Button
            size="sm"
            variant="outline"
            aria-label={t("检测仓库权限", "Check repository") + " · " + e.name}
            disabled={check.isPending || !!e.restoreId || e.expiry === "expired"}
            onClick={() => check.mutate({ revision: e.revision, id: e.id, projectId })}
          >
            {t("检测仓库权限", "Check repository")}
          </Button>
          <AccessResult entry={e} projectId={projectId}
            pending={check.isPending && check.variables.id === e.id}
            failed={check.isError && check.variables.id === e.id} />
        </div>
      ))}
      {check.isError && (
        <p role="alert">
          {check.error.data?.code === "CONFLICT"
            ? t("凭据已变更，请核对授权后重试。", "Credential changed. Review access and retry.")
            : t("检测失败", "Check failed")}
        </p>
      )}
    </section>
  );
}

export type RepositorySelection = { id: string; revision: number; page: number; repositoryId: string };

export function RepositoryPicker({ choose, accessShown, editVersion, checkingSelection: choosing, setCheckingSelection }: {
  accessShown?: boolean;
  editVersion: { current: number };
  checkingSelection: boolean;
  setCheckingSelection: (value: boolean) => void;
  choose: (remote: string, selection: RepositorySelection) => void;
}) {
  const t = useText();
  const inventory = useInventory();
  const sources = inventory.data?.entries.filter((e) => e.namespace && !e.restoreId && e.expiry !== "expired") ?? [];
  const browse = trpc.credentials.repositories.useMutation({
    onError: () => inventory.refetch(),
  });
  const heading = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (!browse.isSuccess && !browse.isError) return;
    // The dialog takes focus when its pagination or retry button is removed.
    const active = document.activeElement;
    if (active === document.body || active === heading.current?.closest('[role="dialog"]') ||
        active?.closest("[data-picker-navigation]")) heading.current?.focus();
  }, [browse.isSuccess, browse.isError]);
  const [changed, setChanged] = useState(false);
  const page = browse.variables?.page ?? 1;
  const source = sources.find(
    (s) => s.id === browse.variables?.id && s.revision === browse.variables.revision,
  );
  function load(entry: Entry, page: number) {
    setChanged(false);
    browse.mutate({ id: entry.id, revision: entry.revision, page });
  }
  async function select(entry: Entry, remote: string, repositoryId: string) {
    const version = editVersion.current;
    setCheckingSelection(true);
    try {
      const latest = await inventory.refetch();
      if (version !== editVersion.current) return;
      if (
        latest.isError ||
        !latest.data?.entries.some(
          (e) => e.id === entry.id && e.revision === entry.revision && !e.restoreId && e.expiry !== "expired",
        )
      ) {
        setChanged(true);
        return;
      }
      choose(remote, { id: entry.id, revision: entry.revision, page, repositoryId });
    } finally {
      if (version === editVersion.current) {
        setCheckingSelection(false);
        browse.reset();
      }
    }
  }
  if (inventory.isError) return accessShown ? null : (
    <LoadError label={t("无法读取授权仓库，仍可手动输入。", "Cannot load authorized repositories. You can still enter a URL.")}
      retry={() => void inventory.refetch()} busy={inventory.isFetching} />
  );
  if (!sources.length && !browse.variables && !changed) return null;
  const result = browse.data;
  const conflict = changed || (browse.variables && !source) || browse.error?.data?.code === "CONFLICT";
  return (
    <section aria-label={t("从授权仓库选择", "Choose an authorized repository")} className="min-w-0 space-y-2 text-sm">
      <p className="text-xs font-medium text-muted-foreground">{t("从授权仓库选择", "Choose an authorized repository")}</p>
      <div className="grid max-h-48 min-w-0 gap-2 overflow-y-auto p-1">
        {sources.map(s => (
          <button key={s.id} type="button" data-picker-navigation
            aria-pressed={source?.id === s.id} disabled={browse.isPending || choosing}
            className="min-w-0 rounded-lg border px-3 py-2 text-left [overflow-wrap:anywhere] hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring aria-pressed:border-primary aria-pressed:bg-accent"
            onClick={() => load(s, 1)}>
            <span className="block font-medium">{s.name} · {s.namespace}</span>
            <span className="block text-xs text-secondary-foreground">{s.host} · {s.id.slice(0, 8)}</span>
          </button>
        ))}
      </div>
      {choosing && <p role="status">{t("正在核对授权…", "Checking access…")}</p>}
      {browse.isPending && <p role="status">{t("正在读取仓库…", "Loading repositories…")}</p>}
      {conflict ? (
        <p role="alert">{t("凭据已变更或无法核实，请重新选择仓库。", "Credential changed or unavailable. Select a repository again.")}</p>
      ) : source && (result || browse.isError) && (
        <div className="min-w-0 space-y-2 rounded-lg border p-2">
          <p ref={heading} tabIndex={-1} role="status" className="rounded text-xs font-medium focus-visible:outline-2 focus-visible:outline-ring">
            {t(`第 ${page} 页`, `Page ${page}`)}
            {result?.status === "browsed" && t(` · ${result.items.length} 个仓库`, ` · Repositories: ${result.items.length}`)}
          </p>
          {!result || result.status !== "browsed" ? (
            <LoadError label={result ? statusLabel(result.status, t) : t("读取失败，请检查凭据", "Cannot list repositories. Check credentials.")}
              retry={() => load(source, page)} busy={choosing} />
          ) : !result.items.length ? (
            <p>{t("本页没有匹配的仓库", "No matching repositories on this page")}</p>
          ) : (
            <div className="max-h-48 divide-y overflow-auto">
              {result.items.map(item => (
                <button key={item.repositoryId} type="button" disabled={choosing}
                  className="block min-h-11 w-full rounded p-2 text-left [overflow-wrap:anywhere] hover:bg-muted focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
                  onClick={() => select(source, item.remote, item.repositoryId)}>
                  {item.path}
                </button>
              ))}
            </div>
          )}
          {(page > 1 || result?.nextPage) && (
            <div className="flex flex-wrap justify-between gap-2" data-picker-navigation>
              <Button type="button" variant="outline" disabled={choosing || page <= 1}
                onClick={() => load(source, page - 1)}>{t("上一页", "Previous")}</Button>
              <Button type="button" variant="outline" disabled={choosing || !result?.nextPage}
                onClick={() => result?.nextPage && load(source, result.nextPage)}>{t("下一页", "Next")}</Button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
