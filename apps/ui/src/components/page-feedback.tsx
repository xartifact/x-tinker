import { Link } from "@tanstack/react-router";
import { FileQuestion, CloudOff } from "lucide-react";
import { useLocale } from "../i18n/locale";
import { Loading } from "./query-feedback";
import { Button } from "./ui/button";

export function PendingPage() {
  const { t } = useLocale();
  return <Loading label={t("pageLoading")} />;
}

export function PageRecovery({ missing = false }: { missing?: boolean }) {
  const { t } = useLocale();
  const Icon = missing ? FileQuestion : CloudOff;
  return (
    <section className="mx-auto mt-6 max-w-lg rounded-xl border bg-card px-5 py-10 text-center shadow-sm">
      <Icon aria-hidden className="mx-auto mb-5 size-9 text-primary" />
      <div role="alert">
        <h1 className="font-semibold">{t(missing ? "pageMissing" : "pageFailed")}</h1>
        <p className="mt-2 text-sm text-muted-foreground">{t(missing ? "pageMissingHint" : "pageFailedHint")}</p>
      </div>
      <div className="mt-6 flex flex-wrap justify-center gap-3">
        {!missing && <Button onClick={() => window.location.reload()}>{t("reloadConsole")}</Button>}
        <Button asChild variant={missing ? "default" : "outline"}>
          <Link to="/">{t("backHome")}</Link>
        </Button>
      </div>
    </section>
  );
}
