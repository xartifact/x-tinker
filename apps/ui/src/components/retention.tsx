import { LoaderCircle, Trash2 } from "lucide-react";
import { useLocale } from "../i18n/locale";
import { trpc } from "../trpc";
import { Button } from "./ui/button";

export function Retention() {
  const { t, formatDate } = useLocale();
  const utils = trpc.useUtils();
  const preview = trpc.retention.preview.useQuery(undefined, {
    enabled: false,
    gcTime: 0,
    retry: false,
  });
  const apply = trpc.retention.purge.useMutation({
    onSuccess: async () => {
      await Promise.all([
        utils.events.invalidate(),
        utils.repositoryEvents.invalidate(),
        utils.projects.overview.invalidate(),
      ]);
    },
  });
  const busy = preview.isFetching || apply.isPending;
  const data =
    !preview.error && !preview.isFetching && apply.isIdle
      ? preview.data
      : undefined;
  const count = data ? data.runtime + data.repository : 0;
  const summary =
    data?.cutoff &&
    t("cleanupCount", {
      date: formatDate(data.cutoff),
      runtime: data.runtime,
      repository: data.repository,
    });
  return (
    <section className="space-y-3 border-t pt-4 text-sm" aria-busy={busy}>
      <h3 className="font-semibold">{t("cleanupScope")}</h3>
      <p className="leading-relaxed text-muted-foreground">
        {t("cleanupHelp")}
      </p>
      <Button
        type="button"
        variant="outline"
        disabled={busy}
        onClick={() => {
          apply.reset();
          void preview.refetch();
        }}
      >
        {busy && (
          <LoaderCircle aria-hidden className="motion-safe:animate-spin" />
        )}
        {t(
          apply.isPending
            ? "cleanupDeleting"
            : preview.isFetching
              ? "cleanupLoading"
              : "previewCleanup",
        )}
      </Button>
      {data && (
        <div role="status" className="space-y-2 rounded-xl bg-muted/60 p-3">
          {!data.cutoff ? (
            t("cleanupDisabled")
          ) : (
            <>
              <p className="text-xs text-muted-foreground">
                {t("keepDays", { days: data.days })}
              </p>
              <p>{t("cleanupBefore", { date: formatDate(data.cutoff) })}</p>
              {count === 0 ? (
                <p className="font-medium">{t("cleanupEmpty")}</p>
              ) : (
                <dl className="grid grid-cols-2 gap-2">
                  {(["runtime", "repository"] as const).map((key) => (
                    <div key={key} className="rounded-lg border bg-card p-3">
                      <dt className="text-xs text-muted-foreground">
                        {t(
                          key === "runtime"
                            ? "runtimeErrors"
                            : "repositoryEvents",
                        )}
                      </dt>
                      <dd className="mt-1 text-xl font-semibold tabular-nums">
                        {data[key]}
                      </dd>
                    </div>
                  ))}
                </dl>
              )}
            </>
          )}
        </div>
      )}
      {data?.cutoff && count > 0 && (
        <Button
          type="button"
          variant="destructive"
          disabled={busy}
          onClick={() => {
            const { days, cutoff, runtime, repository } = data;
            if (
              cutoff &&
              window.confirm(
                [t("cleanupScope"), summary, t("confirmCleanup")].join("\n"),
              )
            )
              apply.mutate({
                cutoff,
                confirm: true,
                expected: { days, runtime, repository },
              });
          }}
        >
          <Trash2 aria-hidden />
          {t("deleteEvents")} · {count}
        </Button>
      )}
      {apply.data && (
        <p role="status" className="text-success">
          {t("cleanupDone")}{" "}
          {t("cleanupCount", {
            date: formatDate(apply.data.cutoff!),
            runtime: apply.data.runtime,
            repository: apply.data.repository,
          })}
        </p>
      )}
      {(apply.error || preview.error) && (
        <p role="alert" className="text-destructive">
          {t(
            apply.error?.data?.code === "CONFLICT"
              ? "cleanupChanged"
              : preview.error
                ? "cleanupPreviewError"
                : "cleanupFailed",
          )}
        </p>
      )}
    </section>
  );
}
