import { readRepository } from "../lib/project-draft";
import { useLocale } from "../i18n/locale";
import { formatRepositoryStatus, type MessageKey } from "../i18n/messages";
import { useRef, useState } from "react";
import { connectionStatus } from "../lib/connection-status";
import { ArrowUpRight, Copy, RefreshCw } from "lucide-react";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { cn } from "../lib/utils";

interface Connection {
  provider: "github" | "gitlab" | "gitea";
  origin: string;
  lastDeliveryId: string | null;
  connectionId: string;
  repositoryId: string;
  endpoint: string | null;
  verifiedAt: string | null;
  secretAvailable?: boolean;
  secretChanged?: boolean;
  lastEvent: string | null;
}

const names = { github: "GitHub", gitlab: "GitLab", gitea: "Gitea" };
const subscriptions = {
  github: "issues · push · pull_request · pull_request_review · workflow_run",
  gitlab: "Issue · Push · Merge Request · Pipeline",
  gitea: "issues · push · pull_request · workflow_run",
};
function settingsUrl(remote: string, connection?: Connection) {
  const repo = readRepository(remote);
  const origin = connection?.origin ?? "https://github.com";
  if (!repo || repo.host !== new URL(origin).host || !/^[\w.-]+(?:\/[\w.-]+)+$/.test(repo.path)) return;
  return origin + "/" + repo.path + (connection?.provider === "gitlab" ? "/-/hooks" : "/settings/hooks");
}

export function RepositoryConnections({
  remote,
  connections, busy, refresh,
}: {
  busy: boolean;
  refresh: () => void;
  remote: string;
  connections: Connection[] | undefined;
}) {
  const { locale, t, formatDate } = useLocale();
  const manageUrl = !connections?.length && settingsUrl(remote);
  if (!manageUrl && !connections?.length) return null;

  return (
    <section aria-label={t("repositoryConnection")} className="mb-5 space-y-3 border-b pb-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">{t("repositoryConnection")}</h3>
        {!!connections?.length && (
          <Button type="button" variant="outline" size="sm" className="min-h-11 sm:min-h-9"
            aria-disabled={busy} onClick={() => { if (!busy) refresh(); }}>
            <RefreshCw aria-hidden className={cn(busy && "motion-safe:animate-spin")} />
            {t("refreshConnections")}
          </Button>
        )}
        {manageUrl && (
          <Button variant="ghost" size="sm" asChild>
            <a href={manageUrl} target="_blank" rel="noopener noreferrer">
              {t("manageWebhooks")}
              <ArrowUpRight aria-hidden="true" />
            </a>
          </Button>
        )}
      </div>
      {connections === undefined && (
        <p className="text-sm text-muted-foreground">{t("connectionUnavailable")}</p>
      )}
      {connections?.length === 0 && <p className="text-sm text-muted-foreground">{t("connectionUnbound")}</p>}
      {connections?.map((connection) => {
        const settings = settingsUrl(remote, connection);
        const binding = connection.connectionId + " · " + connection.repositoryId;
        const status = connectionStatus(connection);
        return (
          <div
            key={`${connection.connectionId}/${connection.repositoryId}`}
            className="min-w-0 space-y-2 rounded-md border p-3 [overflow-wrap:anywhere]"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <strong className="break-all text-sm">
                {names[connection.provider]} · {new URL(connection.origin).host}
              </strong>
              {settings && (
                <a
                  className="inline-flex items-center gap-1 text-xs text-primary"
                  href={settings}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {t("manageWebhooks")}
                  <ArrowUpRight className="size-4" aria-hidden="true" />
                </a>
              )}
            </div>
            <p className="break-all font-mono text-xs">
              {binding}
            </p>
            <p className="break-words text-xs text-muted-foreground">
              {t("webhookEvents")} · {subscriptions[connection.provider]}
            </p>
            <div role="status" className="flex flex-wrap items-center gap-2">
              <span
                className={cn(
                  "rounded-full px-2.5 py-1 text-xs font-medium",
                  status === "connectionVerified" ? "bg-success-soft text-success" : "bg-warning-soft text-warning",
                )}
              >
                {t(status)}
              </span>
              {connection.verifiedAt && (
                <span className="text-xs text-muted-foreground">
                  {t("lastVerified", { date: formatDate(connection.verifiedAt) })}
                  {connection.lastEvent ? ` · ${formatRepositoryStatus(locale, connection.lastEvent)}` : ""}
                </span>
              )}
            </div>
            {connection.lastDeliveryId && (
              <p className="break-all text-xs text-muted-foreground">
                {t("lastDelivery")} · <code>{connection.lastDeliveryId}</code>
              </p>
            )}
            {connection.endpoint && (
              <Endpoint key={connection.endpoint} endpoint={connection.endpoint} binding={binding} />
            )}
          </div>
        );
      })}
    </section>
  );
}

export function Endpoint({ endpoint, binding }: { endpoint: string; binding: string }) {
  const { t } = useLocale();
  const field = useRef<HTMLInputElement>(null);
  const [feedback, setFeedback] = useState<MessageKey>();
  async function copy() {
    setFeedback(undefined);
    try {
      await navigator.clipboard.writeText(endpoint);
      setFeedback("webhookCopied");
    } catch {
      field.current?.focus();
      field.current?.select();
      setFeedback("webhookCopyError");
    }
  }
  return (
    <div className="space-y-1">
      <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_auto]">
        <Input ref={field} aria-label={t("webhookUrl") + " · " + binding} value={endpoint} readOnly
          onFocus={e => e.currentTarget.select()} className="min-w-0 font-mono text-xs" />
        <Button type="button" variant="outline" size="sm" className="min-h-11 sm:min-h-9"
          aria-label={t("copyWebhook") + " · " + binding} onClick={() => void copy()}>
          <Copy aria-hidden="true" />{t("copyWebhook")}
        </Button>
      </div>
      <p role="status" className="text-xs text-muted-foreground">{feedback && t(feedback)}</p>
    </div>
  );
}
