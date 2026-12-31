import { CircleAlert, LoaderCircle, RotateCw } from "lucide-react";
import { useLocale } from "../i18n/locale";
import { Button } from "./ui/button";

export function Loading({ label }: { label: string }) {
  return (
    <div role="status" className="flex items-center justify-center gap-2 rounded-lg bg-card px-4 py-10 text-sm text-muted-foreground">
      <LoaderCircle aria-hidden className="size-5 text-primary motion-safe:animate-spin" />
      {label}
    </div>
  );
}

export function LoadError({ label, retry, busy }: { label: string; retry: () => void; busy?: boolean }) {
  const { t } = useLocale();
  return (
    <div role="alert" className="flex flex-wrap items-center gap-3 rounded-lg bg-danger-soft px-4 py-3 text-sm text-destructive">
      <CircleAlert aria-hidden className="size-5 shrink-0" />
      <span className="min-w-32 flex-1">{label}</span>
      <Button type="button" variant="outline" size="sm" className="text-foreground" disabled={busy} onClick={retry}>
        <RotateCw aria-hidden className={busy ? "motion-safe:animate-spin" : ""} />{t("retry")}
      </Button>
    </div>
  );
}
