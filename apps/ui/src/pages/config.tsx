import { Loading, LoadError } from "../components/query-feedback";
import { Nodes, Instance } from "../components/workers";
import { CredentialCenter, CredentialSummary } from "../components/credentials";
import { ChevronDown, KeyRound, Database, Radio, Server, Cpu, SlidersHorizontal, type LucideIcon } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import type { parseSettingsSearch } from "../lib/queue-search";
import { useLocale } from "../i18n/locale";
import { trpc } from "../trpc";
import { ServerConfigForm, ExecutionForm } from "../components/server-config-form";
import { hasCustom } from "../components/project-config-form";

function Section({
  target,
  icon: Icon,
  name,
  summary,
  children,
}: {
  target?: ReturnType<typeof parseSettingsSearch>["section"];
  icon: LucideIcon;
  name: string;
  summary: ReactNode;
  children: ReactNode | ((open: boolean) => ReactNode);
}) {
  const { section, projectId } = useSearch({ from: "/settings" });
  const { t } = useLocale();
  const ref = useRef<HTMLDetailsElement>(null);
  const active = !!target && section === target;
  const navigate = useNavigate();
  const manual = useRef(false);
  const [open, setOpen] = useState(active);
  const [visited, setVisited] = useState(active);
  useEffect(() => {
    if (!active || !ref.current) return;
    if (ref.current.open) return;
    ref.current.open = true;
    ref.current.querySelector("summary")?.focus({ preventScroll: true });
    ref.current.scrollIntoView({ block: "start" });
  }, [active, projectId]);
  return (
    <details ref={ref}
      onToggle={event => {
        if (event.target !== event.currentTarget) return;
        setOpen(event.currentTarget.open);
        if (event.currentTarget.open) setVisited(true);
        const clicked = manual.current;
        manual.current = false;
        if (target && clicked && (event.currentTarget.open || active)) {
          void navigate({
            to: "/settings", replace: true, resetScroll: false,
            search: { projectId, section: event.currentTarget.open ? target : undefined },
          });
        }
      }}
      className="group scroll-mt-5 rounded-xl border bg-card shadow-[var(--xa-shadow)] open:border-primary/40">
      <summary
        onClick={() => { manual.current = true; }}
        className="flex cursor-pointer list-none items-center rounded-xl gap-3 p-4 hover:bg-muted sm:p-5">
        <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-accent text-primary">
          <Icon className="size-5" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block font-medium">{name}</span>
          <span className="mt-1 block text-sm text-muted-foreground [overflow-wrap:anywhere]">{summary}</span>
        </span>
        <ChevronDown className="size-4 text-muted-foreground transition group-open:rotate-180" />
      </summary>
      <div className="space-y-5 border-t p-3 sm:p-5">
        {active && projectId && (
          <Link className="inline-flex min-h-10 items-center text-sm font-medium text-primary hover:underline"
            to="/projects" search={{ projectId }}>{t("backProject", { project: projectId })}</Link>
        )}
        {visited && (typeof children === "function" ? children(open) : children)}
      </div>
    </details>
  );
}

export function ConfigPage() {
  const { t, locale } = useLocale();
  const zh = locale === "zh-CN";
  const config = trpc.appConfig.get.useQuery();
  const data = config.data;
  const server = data?.server;
  const days = server?.retentionDays ?? 0;
  return (
    <div className="max-w-4xl space-y-4">
      <header className="mb-7">
        <h1 className="text-[32px] font-semibold tracking-tight">{t("systemSettings")}</h1>
        <p className="mt-2 text-sm text-muted-foreground">{t("systemScope")}</p>
      </header>
      {config.isLoading && <Loading label={t("loadingSettings")} />}
      {config.error && (
        <LoadError label={t("loadSettingsError")} retry={() => void config.refetch()} busy={config.isFetching} />
      )}
      {data && server && (
        <>
          <h2 className="text-sm font-semibold text-muted-foreground">{zh ? "授权与节点" : "Access and workers"}</h2>
          <Section
            target="credentials"
            icon={KeyRound}
            name={locale === "zh-CN" ? "凭据管理" : "Credentials"}
            summary={<CredentialSummary />}
          >
            <CredentialCenter />
          </Section>
          <Section
            target="workers"
            icon={Server}
            name={locale === "zh-CN" ? "Worker 管理" : "Workers"}
            summary={locale === "zh-CN" ? "连接执行节点、查看可用 Agent" : "Pair a worker and inspect agents"}
          >
            {open => <Nodes enabled={open} />}
          </Section>
          <h2 className="pt-3 text-sm font-semibold text-muted-foreground">{zh ? "服务与数据" : "Service and data"}</h2>
          <Section
            target="instance"
            icon={Radio}
            name={locale === "zh-CN" ? "接收实例" : "Webhook diagnostics"}
            summary={window.location.origin}
          >
            {open => open && <Instance projects={data.projects} />}
          </Section>
          <Section
            target="retention"
            icon={Database}
            name={t("retentionTitle")}
            summary={days ? t("keepDays", { days }) : t("retentionOff")}
          >
            <ServerConfigForm config={server} field="retentionDays" />
          </Section>
          <Section
            target="server"
            icon={SlidersHorizontal}
            name={t("serverConfig")}
            summary={t("configuredPort", { port: String(server.port) })}
          >
            <ServerConfigForm config={server} field="port" />
          </Section>
          <h2 className="pt-3 text-sm font-semibold text-muted-foreground">{zh ? "可选集成 · x-arbiter" : "Optional integration · x-arbiter"}</h2>
          <Section
            icon={Cpu}
            target="execution"
            name={t("sharedExecution")}
            summary={
              server.execution
                ? server.execution.harness + " · " + server.execution.arbiterUrl
                : t("noSharedExecution")
            }
          >
            <ExecutionForm config={data} />
          </Section>
          {data.projects.filter(hasCustom).map((p) => (
            <Section key={p.id} icon={Server} name={p.name || p.id} summary={t("customExecution")}>
              <ExecutionForm config={data} legacy={p} />
            </Section>
          ))}
        </>
      )}
    </div>
  );
}
