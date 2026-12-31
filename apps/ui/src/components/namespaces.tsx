import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { useNavigate, useLocation, useSearch } from "@tanstack/react-router";
import { Layers, Settings2, X } from "lucide-react";
import { useLocale } from "../i18n/locale";
import { trpc } from "../trpc";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { LoadError, Loading } from "./query-feedback";

const Scope = createContext<{ id?: string; openAll: () => void } | undefined>(undefined);
export function useNamespace() {
  return useContext(Scope)?.id;
}
export function useOpenAllProjects() {
  return useContext(Scope)?.openAll;
}
const maxSelection = 500;
const storage = "x-tinker.namespace";
const selectClass = "h-11 min-w-0 w-full truncate rounded-md border bg-card px-2 text-sm";

export function NamespaceScope({ children }: { children: ReactNode }) {
  const { locale } = useLocale();
  const zh = locale === "zh-CN";
  const navigate = useNavigate();
  const path = useLocation({ select: location => location.pathname });
  const [active, setActive] = useState(() => {
    try { return sessionStorage.getItem(storage) ?? ""; } catch { return ""; }
  });
  const [managing, setManaging] = useState(false);
  const { projectId } = useSearch({ strict: false });
  const inventory = trpc.namespaces.list.useQuery(undefined, { refetchOnWindowFocus: "always" });
  const target = active && projectId ? inventory.data?.projects.find(p => p.id === projectId) : undefined;
  const spaces = [{ id: "default", name: zh ? "默认" : "Default" }, ...inventory.data?.spaces ?? []];
  const missing = active && inventory.data && !spaces.some(s => s.id === active);
  const destination = target && target.namespaceId !== active ? spaces.find(s => s.id === target.namespaceId) : undefined;
  const utils = trpc.useUtils();
  function openTarget(id: string) {
    try { sessionStorage.setItem(storage, id); } catch { /* in-memory only */ }
    setActive(id);
    document.getElementById("content")?.focus({ preventScroll: true });
  }
  async function select(id: string) {
    await navigate({ to: path.startsWith("/work/") ? "/work" : path, search: {}, replace: true });
    openTarget(id);
  }
  const dialog = useRef<HTMLDialogElement>(null);
  const [from, setFrom] = useState("default");
  const [to, setTo] = useState("");
  const [ids, setIds] = useState<string[]>([]);
  const [filter, setFilter] = useState("");
  const [name, setName] = useState("");
  const [edit, setEdit] = useState<{ id: string; name: string }>();
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const create = trpc.namespaces.create.useMutation();
  const change = trpc.namespaces.edit.useMutation();
  const move = trpc.namespaces.move.useMutation();
  const projects = inventory.data?.projects.filter(p => p.namespaceId === from) ?? [];
  const [review, setReview] = useState(false);
  const [failure, setFailure] = useState("");
  const failureRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (failure) failureRef.current?.focus();
  }, [failure]);
  const selected = new Set(ids);
  const matches = projects.filter(p => (p.name + " " + p.id).toLowerCase().includes(filter.trim().toLowerCase()));
  const visible = review ? projects.filter(p => selected.has(p.id)) : matches;
  const matchingIds = new Set(matches.map(p => p.id));
  const hidden = ids.filter(id => !matchingIds.has(id)).length;
  const allMatched = matches.length > 0 && matches.every(p => selected.has(p.id));
  const overLimit = hidden + matches.length > maxSelection;
  const stale = !!inventory.data && (!spaces.some(s => s.id === from)
    || (!!to && !spaces.some(s => s.id === to))
    || (!!edit && !spaces.some(s => s.id === edit.id && s.name === edit.name))
    || projects.filter(p => selected.has(p.id)).length !== ids.length);
  const conflict = zh ? "空间或项目归属已变更，请重新选择。" : "Namespaces or assignments changed. Please select again.";
  useEffect(() => {
    if (!busy && managing && stale) {
      resetSource("default");
      setFailure(conflict);
    }
  }, [busy, managing, stale, conflict]);
  function choose(next: string[]) {
    setIds(next);
    if (!next.length) setReview(false);
    setMessage("");
    setFailure("");
  }
  function resetSource(id: string) {
    setFrom(id); choose([]); setFilter(""); setTo(""); setEdit(undefined); setName(""); setMessage("");
  }
  async function refreshAssignments() {
    await Promise.all([inventory.refetch(), utils.projects.invalidate(), utils.events.invalidate(),
      utils.repositoryEvents.invalidate(), utils.work.invalidate(), utils.appConfig.invalidate()]);
  }
  async function save(action: "create" | "edit" | "remove" | "move") {
    if (busy || stale || inventory.error || inventory.isFetching) return;
    setFailure("");
    setBusy(true);
    setMessage("");
    try {
      let next = active;
      if (action === "create") {
        const added = await create.mutateAsync({ name });
        next = added.id;
        setTo(next);
      } else if (action === "move") {
        await move.mutateAsync({ from, to, ids });
        choose([]); setFilter("");
      } else if (edit) {
        await change.mutateAsync({ id: edit.id, expectedName: edit.name, name: action === "remove" ? null : name });
        if (action === "remove") {
          if (active === edit.id) next = "default";
          resetSource("default");
        }
      }
      setName(""); setEdit(undefined);
      await refreshAssignments();
      if (next !== active || action === "move") await select(next);
      setMessage(action === "move" ? (zh ? `已移动 ${ids.length} 个项目` : `Moved ${ids.length} projects`)
        : (zh ? "命名空间已保存" : "Namespace saved"));
    } catch (err) {
      await refreshAssignments();
      if (err instanceof Error && err.message === "Namespace name already exists") {
        setFailure(zh ? "名称已使用或为保留名称，请换一个名称。" : "This name is taken or reserved. Choose another.");
        return;
      }
      setFailure(zh ? "未能确认更改。请核对名称和项目归属，刷新后重试。" : "Could not confirm changes. Check the name and project assignments, then retry.");
    } finally { setBusy(false); }
  }
  if (path === "/settings") return <>{children}</>;
  return (
    <Scope.Provider value={{ id: active || undefined, openAll: () => openTarget("") }}>
      <div className="mb-5 flex min-w-0 flex-wrap items-center gap-2 border-b pb-3">
        <label className="flex min-w-0 flex-1 items-center gap-2 text-sm sm:flex-none">
          <Layers aria-hidden className="size-4 shrink-0 text-primary" />
          <span className="hidden text-muted-foreground sm:block">{zh ? "命名空间" : "Namespace"}</span>
          <select aria-label={zh ? "命名空间" : "Namespace"} className={selectClass + " sm:w-52"}
            value={active} onChange={event => {
              const id = event.target.value;
              if (destination && (!id || id === destination.id)) openTarget(id);
              else void select(id);
            }}>
            <option value="">{zh ? "全部项目" : "All projects"}</option>
            {active && !spaces.some(s => s.id === active) && <option value={active}>{zh ? "当前空间" : "Current namespace"}</option>}
            {spaces.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
        </label>
        <Button variant="ghost" className="px-2 text-primary" disabled={!inventory.data} onClick={() => {
          resetSource(active && !missing ? active : "default");
          setManaging(true);
          dialog.current?.showModal();
          void inventory.refetch();
        }}><Settings2 aria-hidden />{zh ? "管理空间" : "Manage"}</Button>
      </div>
      {inventory.error && !managing && <LoadError label={zh ? "无法读取命名空间" : "Could not load namespaces"} retry={() => void inventory.refetch()} />}
      <dialog ref={dialog} onCancel={event => { if (busy) event.preventDefault(); }} onClose={() => setManaging(false)} aria-labelledby="namespace-title"
        className="fixed inset-0 m-auto max-h-[85dvh] w-[min(32rem,94vw)] overflow-y-auto rounded-2xl border bg-card p-4 text-sm text-foreground shadow-xl backdrop:bg-black/40 sm:p-6">
        {managing && <>
          <div className="flex items-center justify-between">
            <h2 id="namespace-title" className="text-xl font-semibold">{zh ? "管理命名空间" : "Manage namespaces"}</h2>
            <Button variant="ghost" size="icon" disabled={busy} aria-label={zh ? "关闭" : "Close"} onClick={() => dialog.current?.close()}><X /></Button>
          </div>
          <p className="my-3 text-muted-foreground">{zh ? "空间按项目分组，项目 ID 全局唯一。管理员可切换所有空间，系统设置和凭据共用。" : "Namespaces group projects. IDs are globally unique. Administrators can access all spaces. Settings and credentials are shared."}</p>
          {inventory.error && <LoadError label={zh ? "无法读取命名空间" : "Could not load namespaces"} busy={inventory.isFetching} retry={() => void inventory.refetch()} />}
          {failure && <p role="alert" tabIndex={-1} ref={failureRef} className="mb-3 rounded-lg bg-danger-soft p-3 text-destructive">{failure}</p>}
          <fieldset disabled={stale || busy || inventory.isFetching || !!inventory.error} className="min-w-0 space-y-4">
            <form className="flex gap-2" onSubmit={event => { event.preventDefault(); void save(edit ? "edit" : "create"); }}>
              <Input aria-label={zh ? "空间名称" : "Namespace name"} maxLength={48} className="min-w-0 flex-1" placeholder={zh ? "例如：个人项目" : "e.g. Personal"} value={name} onChange={e => { setName(e.target.value); setFailure(""); setMessage(""); }} />
              <Button disabled={!name.trim()}>{edit ? (zh ? "保存名称" : "Save name") : (zh ? "创建并切换" : "Create and switch")}</Button>
            </form>
            <div className="space-y-2 border-t pt-3">
              <label className="block font-medium" htmlFor="space-from">{zh ? "来源空间" : "From namespace"}</label>
              <select id="space-from" className={selectClass} value={from} onChange={e => resetSource(e.target.value)}>
                {spaces.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>
              {from !== "default" && <div className="flex flex-wrap gap-1">
                <Button variant="outline" size="sm" onClick={() => {
                  const space = spaces.find(s => s.id === from);
                  setEdit(edit ? undefined : space); setName(edit ? "" : space?.name ?? "");
                }}>{edit ? (zh ? "取消编辑" : "Cancel edit") : (zh ? "重命名" : "Rename")}</Button>
                {edit && !projects.length && <Button variant="destructive" size="sm" onClick={() => {
                  if (window.confirm(zh ? "删除这个空空间？" : "Delete this empty namespace?")) void save("remove");
                }}>{zh ? "删除空空间" : "Delete empty namespace"}</Button>}
              </div>}
            </div>
            {!projects.length ? <p>{zh ? "此空间暂无项目。" : "No projects in this namespace."}</p> : <>
              <div className="space-y-2">
                {!review && <Input type="search" aria-label={zh ? "筛选待移动项目" : "Filter projects to move"} placeholder={zh ? "按名称或 ID 筛选" : "Filter by name or ID"} value={filter} onChange={e => setFilter(e.target.value)} />}
                <div className="flex flex-wrap items-center gap-1">
                  {!review && <Button size="sm" variant="outline" disabled={!matches.length || overLimit}
                    onClick={() => choose(allMatched ? ids.filter(id => !matchingIds.has(id)) : [...new Set([...ids, ...matchingIds])])}>
                    {allMatched ? (zh ? "取消选择匹配项" : "Deselect matches") : (zh ? "全选匹配项" : "Select matches")}
                  </Button>}
                  {!!ids.length && <>
                    <Button size="sm" variant="outline" onClick={() => setReview(!review)}>
                      {review ? (zh ? "返回筛选" : "Back to filter") : (zh ? "核对已选" : "Review selection")}
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => choose([])}>{zh ? "清空选择" : "Clear selection"}</Button>
                  </>}
                </div>
                <p role="status" className="text-xs text-muted-foreground">
                  {review ? (zh ? `已选 ${ids.length} 项` : `${ids.length} selected`)
                    : (zh ? `匹配 ${matches.length} / ${projects.length} · 已选 ${ids.length} 项` : `${matches.length} of ${projects.length} matched · ${ids.length} selected`)}
                  {!review && hidden > 0 && <strong className="block text-foreground">{zh ? `另有 ${hidden} 个已选项目被筛选隐藏，也会移动。` : `${hidden} hidden selections will also move.`}</strong>}
                  {(overLimit || ids.length === maxSelection) && <span className="block">{zh ? "每次最多移动 500 项，请缩小筛选范围。" : "Move up to 500 at once. Narrow your filter."}</span>}
                </p>
                <div className="max-h-48 overflow-y-auto rounded-lg border p-1">
                  {!visible.length && <p className="p-2">{zh ? "没有匹配项目" : "No matching projects"}</p>}
                  {visible.map(p => <label key={p.id} className="flex min-h-11 items-center gap-2 rounded-md p-2 hover:bg-muted">
                    <input type="checkbox" className="size-4 shrink-0 accent-primary" checked={selected.has(p.id)} disabled={!selected.has(p.id) && ids.length >= maxSelection} onChange={e => choose(e.target.checked ? [...ids,p.id] : ids.filter(id => id !== p.id))} />
                    <span className="min-w-0 break-all">{p.name} {p.name !== p.id && <code>· {p.id}</code>}</span>
                  </label>)}
                </div>
              </div>
              <div className="space-y-2">
                <label className="block font-medium" htmlFor="space-to">{zh ? "目标空间" : "Destination"}</label>
                <select id="space-to" className={selectClass} value={to} onChange={e => setTo(e.target.value)}>
                  <option value="">{zh ? "选择目标空间" : "Choose destination"}</option>
                  {spaces.filter(s => s.id !== from).map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
                </select>
              </div>
              <Button disabled={!ids.length || !to || !!edit} onClick={() => void save("move")}>{zh ? `移动所选项目（${ids.length}）` : `Move selected (${ids.length})`}</Button>
            </>}
          </fieldset>
          <p role="status" className="mt-3 text-primary">{busy ? (zh ? "正在保存…" : "Saving…") : inventory.isFetching ? (zh ? "正在刷新…" : "Refreshing…") : message}</p>
        </>}
      </dialog>
      {active && !inventory.data ? (
        inventory.isLoading && <Loading label={zh ? "正在读取命名空间…" : "Loading namespaces…"} />
      ) : destination && target ? (
        <section aria-labelledby="outside-space" className="mx-auto my-8 max-w-xl rounded-xl border bg-card p-5 shadow-sm sm:p-7">
          <Layers aria-hidden className="mb-4 size-6 text-primary" />
          <h1 id="outside-space" className="text-xl font-semibold">{zh ? "项目位于其他空间" : "Project in another namespace"}</h1>
          <p role="status" className="mt-3 text-sm leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
            <strong className="text-foreground">{target.name || target.id}</strong>
            {target.name && target.name !== target.id && <code> ({target.id})</code>}
            {zh ? " 属于「" : " belongs to “"}<strong className="text-foreground">{destination.name}</strong>
            {zh ? "」。切换后将保留链接中的筛选条件。" : "”. Switching keeps the filters in this link."}
          </p>
          <div className="mt-5 flex flex-wrap gap-2">
            <Button disabled={!!inventory.error} onClick={() => openTarget(destination.id)}>
              {zh ? "切换并打开" : "Switch and open"}
            </Button>
            <Button variant="outline" onClick={() => void select(missing ? "default" : active)}>
              {missing ? (zh ? "返回默认空间" : "Go to default") : (zh ? "留在当前空间" : "Stay in this namespace")}
            </Button>
          </div>
        </section>
      ) : missing ? (
        <div role="alert" className="flex flex-wrap items-center gap-3 rounded-lg bg-warning-soft p-4 text-sm text-warning">
          {zh ? "空间已移除，请切换空间。" : "Namespace removed. Choose another."}
          <Button variant="outline" className="text-foreground" onClick={() => void select("default")}>{zh ? "返回默认空间" : "Go to default"}</Button>
        </div>
      ) : <div key={active}>{children}</div>}
    </Scope.Provider>
  );
}
