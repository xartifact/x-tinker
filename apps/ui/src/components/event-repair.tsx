import { useNamespace } from "./namespaces";
import { useWorkOrigin } from "../lib/work-origin";
import { LoadError } from "./query-feedback";
import { statuses } from "../lib/work-status";
import { Link } from "@tanstack/react-router";
import { trpc } from "../trpc";
import { useLocale } from "../i18n/locale";
import { WorkHistory } from "./work-history";
import { Button } from "./ui/button";

export function EventRepair({
  id,
  projectId,
  receipt,
  refreshSource,
}: {
  id: string;
  projectId: string;
  receipt: string;
  refreshSource: () => void;
}) {
  const { t } = useLocale();
  const origin = useWorkOrigin("runtime");
  const utils = trpc.useUtils();
  const namespaceId = useNamespace();
  const input = { id, namespaceId, expected: { projectId, receipt } };
  const projects = trpc.projects.list.useQuery(namespaceId ? { namespaceId } : undefined);
  const registered = projects.data?.some((p) => p.id === projectId);
  const validId = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(projectId);
  const register = trpc.projects.create.useMutation({
    onSettled: async () => {
      await Promise.all([
        utils.namespaces.list.invalidate(),
        utils.projects.list.invalidate(),
        utils.appConfig.get.invalidate(),
      ]);
    },
  });
  const result = trpc.events.repair.useQuery(input, {
    retry: false,
    refetchInterval: (query) =>
      query.state.data?.status === "running" ? 5000 : false,
  });
  const create = trpc.events.createRepair.useMutation({
    onSuccess: (item) => {
      utils.events.repair.setData(input, item);
      void utils.work.invalidate();
      void utils.projects.overview.invalidate({ id: projectId });
    },
    // A lost response can hide a successful write. Reconcile before allowing a retry.
    onError: async () => {
      await Promise.all([
        result.refetch(),
        projects.refetch(),
        utils.work.invalidate(),
      ]);
    },
  });
  const code = result.error?.data?.code ?? create.error?.data?.code;
  const stale = code === "NOT_FOUND" || code === "CONFLICT";
  const item = result.isError || stale ? undefined : result.data;
  const pending =
    result.isFetching ||
    projects.isFetching ||
    create.isPending ||
    register.isPending;
  return (
    <section className="space-y-3 rounded-xl border p-4 text-sm [overflow-wrap:anywhere]">
      <h3 className="font-semibold">{t("linkedRepair")}</h3>
      {result.isLoading && <p role="status">{t("loadingWork")}</p>}
      {stale ? (
        <div className="space-y-2">
          <p role="alert" className="text-warning">
            {t("repairSourceChanged")}
          </p>
          <Button variant="outline" onClick={refreshSource}>
            {t("refreshEvents")}
          </Button>
        </div>
      ) : (
        result.error && (
          <LoadError
            label={t("repairCheckFailed")}
            retry={() => void result.refetch()}
            busy={result.isFetching}
          />
        )
      )}
      {item && (
        <>
          <p>
            {t(statuses[item.status])} · <code>{item.id}</code>
          </p>
          {item.error && <p className="text-destructive">{item.error}</p>}
          {item.prUrl && /^https?:\/\//i.test(item.prUrl) && (
            <a
              className="block text-primary underline"
              href={item.prUrl}
              target="_blank"
              rel="noopener noreferrer"
            >
              {item.prUrl}
            </a>
          )}
          {item.resultSha && (
            <p>
              {t("commit")} · <code>{item.resultSha}</code>
            </p>
          )}
          <WorkHistory id={item.id} updatedAt={item.updatedAt} />
          <Link
            className="text-primary underline"
            state={origin(id)}
            to="/work/$workId"
            params={{ workId: item.id }}
            search={{ projectId: item.projectId }}
          >
            {t("viewWork")}
          </Link>
        </>
      )}
      {item === null &&
        (projects.error ? (
          <LoadError
            label={t("loadConfiguredProjectsError")}
            retry={() => void projects.refetch()}
            busy={projects.isFetching}
          />
        ) : !projects.data ? (
          <p role="status">{t("loadingProjects")}</p>
        ) : !registered ? (
          validId ? (
            <>
              <p>{t("eventProjectUnknown", { id: projectId })}</p>
              <Button
                variant="outline"
                disabled={pending}
                onClick={() =>
                  register.mutate({
                    id: projectId, namespaceId,
                    name: projectId,
                    executionMode: "off",
                    repo: { remote: "", projectPath: "" },
                  })
                }
              >
                {t(register.isPending ? "processing" : "registerEventProject")}
              </Button>
              {register.isError && (
                <p role="alert">{t("repairRegisterFailed")}</p>
              )}
            </>
          ) : (
            <p className="text-warning">
              {t("eventProjectInvalid")} {t("projectIdFormat")}
            </p>
          )
        ) : (
          <>
            {register.isSuccess && (
              <p role="status" className="text-success">
                {t("projectCreated")}
              </p>
            )}
            <p className="text-xs leading-relaxed text-muted-foreground">
              {t("repairRequestHelp")}
            </p>
            <Button disabled={pending} onClick={() => create.mutate(input)}>
              {t(create.isPending ? "processing" : "requestRepair")}
            </Button>
            {create.isError && <p role="alert">{t("repairRequestError")}</p>}
          </>
        ))}
    </section>
  );
}
