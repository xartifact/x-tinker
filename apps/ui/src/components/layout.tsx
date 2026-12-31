import { NamespaceScope } from "./namespaces";
import { Link, Outlet, useRouterState, useSearch } from "@tanstack/react-router";
import { Activity, Folders, GitPullRequest, Languages, ListTodo, LogOut, Settings2, Wrench } from "lucide-react";
import { useEffect, useRef } from "react";
import { cn } from "../lib/utils";
import { localeNames, useLocale, type Locale } from "../i18n/locale";

const navigation = [
  { to: "/", label: "runtimeErrors", short: "navErrors", icon: Activity },
  { to: "/repository-events", label: "repositoryEvents", short: "navRepo", icon: GitPullRequest },
  { to: "/work", label: "workQueue", short: "navWork", icon: ListTodo },
  { to: "/projects", label: "projects", short: "projects", icon: Folders },
  { to: "/settings", label: "settings", short: "navSettings", icon: Settings2 },
] as const;

export function LanguagePicker() {
  const { locale, setLocale, t } = useLocale();
  return (
    <label className="relative flex items-center">
      <Languages aria-hidden className="pointer-events-none absolute left-2.5 size-4 text-muted-foreground" />
      <select aria-label={t("language")} value={locale} onChange={e => setLocale(e.target.value as Locale)}
        className="min-h-11 w-full rounded-lg bg-transparent pr-1 pl-8 text-sm hover:bg-muted md:min-h-10">
        {Object.entries(localeNames).map(([value, name]) => (
          <option key={value} value={value} lang={value}>{name}</option>
        ))}
      </select>
    </label>
  );
}

export function Brand() {
  return <span className="flex items-center gap-2.5 text-lg font-bold tracking-tight">
    <span className="grid size-9 place-items-center rounded-xl bg-primary text-primary-foreground shadow-sm">
      <Wrench aria-hidden className="size-5" />
    </span>
    x-tinker
  </span>;
}

export function Layout() {
  const { t } = useLocale();
  const path = useRouterState({ select: router => router.location.pathname });
  // The URL changes before the destination list mounts. Move focus after resolution.
  const { pathname: renderedPath, state } = useRouterState({ select: router => router.resolvedLocation ?? router.location });
  const previousOrigin = useRef(state.workOrigin);
  const { projectId } = useSearch({ strict: false });
  const detail = /^\/work\/[^/]+\/?$/.test(path);
  const current = detail ? "/work" : path === "/fixes" ? "/" : path;
  const title = detail ? "workDetail" : navigation.find(item => item.to === current)?.label ?? "pageMissing";
  const main = useRef<HTMLElement>(null);
  useEffect(() => { document.title = t(title) + " · x-tinker"; }, [t, title]);
  useEffect(() => {
    const origin = previousOrigin.current;
    previousOrigin.current = state.workOrigin;
    if (origin && origin.entry === state.__TSR_key) {
      const target = main.current?.querySelector<HTMLElement>(`[data-event-id="${CSS.escape(origin.eventId)}"]`);
      if (target) {
        const history = target.closest("details");
        if (history) history.open = true;
        target.focus({ preventScroll: true });
        target.scrollIntoView({ block: "center" });
        return;
      }
    }
    main.current?.focus({ preventScroll: true });
    window.scrollTo(0, 0);
  }, [renderedPath]);

  return (
    <div className="min-h-dvh md:grid md:grid-cols-[218px_minmax(0,1fr)]">
      <a href="#content" className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 focus:bg-card focus:p-3">{t("skipContent")}</a>
      <header className="flex items-center justify-between gap-1 border-b bg-card px-3 py-2 md:sticky md:top-0 md:h-dvh md:flex-col md:items-stretch md:justify-start md:overflow-y-auto md:border-r md:border-b-0 md:p-4">
        <Link to="/" activeOptions={{ exact: true }} activeProps={{ "aria-current": undefined }} className="rounded-lg md:mx-2 md:my-3" aria-label={t("home")}><Brand /></Link>
        <nav aria-label={t("navigation")} className="console-nav fixed inset-x-0 bottom-0 z-20 grid grid-cols-5 gap-1 border-t bg-card p-1 md:static md:mt-4 md:flex md:flex-col md:border-0 md:p-0">
          {navigation.map(({ to, label, short, icon: Icon }) => (
            <div key={to} className="min-w-0">
              {(to === "/" || to === "/projects") && (
                <p className="mt-4 mb-2 hidden px-3 text-xs font-semibold tracking-wider text-muted-foreground uppercase md:block">
                  {t(to === "/" ? "workspaceNav" : "managementNav")}
                </p>
              )}
              <Link to={to} search={to === "/settings" ? {} : { projectId }}
                activeOptions={{ exact: true, includeSearch: false }}
                aria-current={current === to ? "page" : undefined}
                aria-label={t(label)}
                className={cn("flex min-h-14 flex-col items-center justify-center gap-1 rounded-lg text-xs transition-colors md:min-h-11 md:flex-row md:justify-start md:gap-3 md:px-3 md:text-sm",
                  current === to ? "bg-accent font-semibold text-primary" : "text-secondary-foreground hover:bg-muted")}>
                <Icon aria-hidden className="size-[18px]" />
                <span className="hidden md:block">{t(label)}</span>
                <span className="md:hidden">{t(short)}</span>
              </Link>
            </div>
          ))}
        </nav>
        <div className="flex items-center md:mt-auto md:grid md:gap-1 md:border-t md:pt-3">
          <LanguagePicker />
          <button type="button" aria-label={t("signOut")} title={t("signOut")}
            className="flex min-h-11 min-w-11 items-center justify-center gap-2 rounded-lg text-sm text-secondary-foreground hover:bg-muted md:justify-start md:px-2.5"
            onClick={() => window.location.reload()}>
            <LogOut aria-hidden className="size-4" /><span className="hidden md:inline">{t("signOut")}</span>
          </button>
        </div>
      </header>
      <main ref={main} id="content" tabIndex={-1} className="min-w-0 px-4 pt-5 pb-[calc(5.5rem+env(safe-area-inset-bottom))] outline-none sm:px-6 md:px-8 md:py-9 xl:px-10">
        <div className="mx-auto max-w-[1280px]"><NamespaceScope><Outlet /></NamespaceScope></div>
      </main>
    </div>
  );
}
