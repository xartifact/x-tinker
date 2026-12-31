import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { useLocale } from "../i18n/locale";
import { useWorkOrigin } from "../lib/work-origin";
import { trpc } from "../trpc";
import { Button } from "./ui/button";
import { LoadError } from "./query-feedback";

export function CartImport({
  namespaceId,
  project,
  names,
  refresh,
}: {
  namespaceId?: string;
  project: string;
  names: Map<string, string>;
  refresh: () => void;
}) {
  const { t } = useLocale();
  const targets = trpc.work.cartTargets.useQuery(
    { namespaceId },
    { retry: false },
  );
  const mutation = trpc.work.importCartTask.useMutation({
    retry: false,
    onSuccess: refresh,
  });
  const [picked, setPicked] = useState("");
  const [task, setTask] = useState("");
  const origin = useWorkOrigin("queue");
  const options =
    targets.data?.filter((p) => !project || p.projectId === project) ?? [];
  if (targets.error)
    return (
      <LoadError
        label={t("cartConfig")}
        retry={() => void targets.refetch()}
        busy={targets.isFetching}
      />
    );
  if (!options.length) return null;
  const selected = options.find((p) => p.projectId === picked) ?? options[0];
  const taskId = task.trim().toUpperCase();
  const valid = /^TASK-[0-9]+$/.test(taskId);
  const result = mutation.data;
  const code = mutation.error?.data?.code;
  return (
    <details className="rounded-lg border bg-card px-4 py-3 text-sm">
      <summary className="cursor-pointer font-medium text-primary">
        {t("cartImport")}
      </summary>
      <p className="my-3 text-muted-foreground">{t("cartHelp")}</p>
      <form
        className="grid gap-3 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_auto] sm:items-end"
        onSubmit={(e) => {
          e.preventDefault();
          if (valid && !mutation.isPending)
            mutation.mutate({ ...selected, taskId });
        }}
      >
        <label className="grid min-w-0 gap-1">
          {t("cartProject")}
          <select
            className="h-11 min-w-0 rounded-md border bg-background px-2"
            value={selected.projectId}
            disabled={mutation.isPending}
            onChange={(e) => {
              setPicked(e.target.value);
              mutation.reset();
            }}
          >
            {options.map((o) => (
              <option key={o.projectId} value={o.projectId}>
                {names.get(o.projectId) ?? o.projectId} · {o.productId}
              </option>
            ))}
          </select>
        </label>
        <label className="grid min-w-0 gap-1">
          {t("cartId")}
          <input
            className="h-11 min-w-0 rounded-md border bg-background px-3"
            placeholder="TASK-123"
            value={task}
            maxLength={80}
            required
            disabled={mutation.isPending}
            onChange={(e) => {
              setTask(e.target.value);
              mutation.reset();
            }}
          />
        </label>
        <Button
          type="submit"
          className="h-11"
          disabled={!valid || mutation.isPending}
        >
          {t(mutation.isPending ? "cartBusy" : "cartSubmit")}
        </Button>
      </form>
      {task && !valid && (
        <p role="status" className="mt-2">
          {t("cartInvalid")}
        </p>
      )}
      {mutation.error && (
        <p role="alert" className="mt-2 text-destructive">
          {t(
            code === "BAD_REQUEST"
              ? "cartNotTodo"
              : code === "CONFLICT" || code === "NOT_FOUND"
                ? "cartChanged"
                : code === "PRECONDITION_FAILED"
                  ? "cartConfig"
                  : "cartDenied",
          )}
        </p>
      )}
      {result && (
        <p role="status" className="mt-3">
          {t(result.created ? "cartCreated" : "cartExists")} ·{" "}
          <Link
            className="text-primary underline"
            to="/work/$workId"
            params={{ workId: result.id }}
            state={origin(result.id)}
          >
            {t("cartOpen")}
          </Link>
        </p>
      )}
    </details>
  );
}
