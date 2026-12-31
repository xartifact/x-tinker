import { useState, type FormEvent } from "react";
import {
  dispatchHarnesses,
  type AppConfig,
  type DispatchHarness,
  type ProjectConfig,
} from "@xartifact/x-tinker-shared";
import { useLocale } from "../i18n/locale";
import { trpc } from "../trpc";
import { Input } from "./ui/input";
import { Label } from "./ui/label";
import { Button } from "./ui/button";
import { executionBindings } from "../lib/project-bindings";
import { Retention } from "./retention";

// Freeze the original value on first edit, even across background refetches.
function useSettings<T>(current: T) {
  const [draft, setDraft] = useState<{ original: T }>();
  const [reloading, setReloading] = useState(false);
  const [reloadFailed, setReloadFailed] = useState(false);
  const original = draft ? draft.original : current;
  const utils = trpc.useUtils();
  const invalidate = async () => {
    await Promise.all([
      utils.appConfig.get.invalidate(),
      utils.projects.list.invalidate(),
    ]);
    setDraft(undefined);
  };
  const settings = trpc.appConfig.updateSettings.useMutation({
    onSuccess: invalidate,
  });
  const project = trpc.projects.update.useMutation({ onSuccess: invalidate });
  const { t } = useLocale();
  const conflict = (settings.error ?? project.error)?.data?.code === "CONFLICT";
  const clear = () => {
    setDraft((previous) => previous ?? { original });
    if (conflict) return;
    settings.reset();
    project.reset();
  };
  const saving = settings.isPending || project.isPending || reloading;
  async function reload() {
    setReloading(true);
    setReloadFailed(false);
    try {
      await utils.appConfig.get.fetch(undefined, { staleTime: 0 });
      setDraft(undefined);
      settings.reset();
      project.reset();
    } catch {
      setReloadFailed(true);
    } finally {
      setReloading(false);
    }
  }
  const feedback = (
    <div className="flex flex-wrap items-center gap-3">
      <Button type="submit" disabled={saving || conflict}>
        {t(reloading ? "loadingSettings" : saving ? "saving" : "saveChanges")}
      </Button>
      {(settings.isSuccess || project.isSuccess) && (
        <p role="status" className="text-sm text-success">
          {t("settingsSaved")}
        </p>
      )}
      {conflict ? (
        <>
          <p role="alert" className="text-sm text-destructive">
            {t(reloadFailed ? "loadSettingsError" : "settingsConflict")}
          </p>
          <Button
            type="button"
            variant="outline"
            onClick={reload}
            disabled={saving}
          >
            {t("settingsReload")}
          </Button>
        </>
      ) : (
        (settings.error || project.error) && (
          <p role="alert" className="text-sm text-destructive">
            {t("saveSettingsError")}
          </p>
        )
      )}
    </div>
  );
  return {
    settings,
    project,
    feedback,
    clear,
    saving,
    conflict,
    original,
    dirty: !!draft,
  };
}

export function ServerConfigForm({
  config,
  field,
}: {
  config: AppConfig["server"];
  field: "port" | "retentionDays";
}) {
  const { t } = useLocale();
  const { settings, feedback, clear, saving, conflict, original, dirty } =
    useSettings(config[field] ?? 0);
  const port = field === "port";
  const id = port ? "port" : "retention-days";
  return (
    <>
      <form
        key={original}
        className="space-y-3"
        onChange={clear}
        onSubmit={(e) => {
          e.preventDefault();
          if (saving || conflict) return;
          settings.mutate({
            expected: { [field]: original },
            server: {
              [field]: Number(new FormData(e.currentTarget).get(field)),
            },
          });
        }}
      >
        <Label htmlFor={id}>{t(field)}</Label>
        <Input
          className="mt-2 max-w-xs"
          id={id}
          name={field}
          type="number"
          min={port ? 1 : 0}
          max={port ? 65535 : 36500}
          required
          disabled={saving}
          defaultValue={original}
        />
        {port && (
          <p className="text-xs text-muted-foreground">
            {t("serverConfigHelp")}
          </p>
        )}
        {feedback}
      </form>
      {!port &&
        (dirty || conflict || saving ? (
          <p role="status" className="text-sm text-muted-foreground">
            {t("saveBeforePreview")}
          </p>
        ) : (
          <Retention key={original} />
        ))}
    </>
  );
}

export function ExecutionForm({
  config,
  legacy,
}: {
  config: AppConfig;
  legacy?: ProjectConfig;
}) {
  const { t } = useLocale();
  const {
    settings,
    project,
    feedback,
    clear,
    saving,
    conflict,
    original: active,
  } = useSettings(legacy ?? config.server.execution ?? null);
  const expected = { execution: active && !("id" in active) ? active : null };
  const expectedExecution =
    legacy && active && "id" in active
      ? {
          worker: active.worker,
          connectionId: active.repairConnection?.connection,
          arbiterNodeId: active.arbiterNodeId,
          executionMode: active.executionMode,
          arbiterUrl: active.arbiterUrl,
          runRoot: active.runRoot,
          harness: active.harness,
        }
      : undefined;
  const [invalid, setInvalid] = useState(false);
  const prefix = legacy ? "legacy-" + legacy.id : "shared";
  const affected = config.projects
    .filter((p) => p.executionMode === "shared")
    .map((p) => p.name || p.id);
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (saving || conflict) return;
    const data = new FormData(e.currentTarget);
    const harness = data.get("harness") as DispatchHarness;
    const arbiterUrl = String(data.get("arbiterUrl")).trim();
    const runRoot = String(data.get("runRoot")).trim();
    try {
      const url = new URL(arbiterUrl);
      if (
        !["http:", "https:"].includes(url.protocol) ||
        url.username ||
        url.password ||
        url.pathname !== "/" ||
        url.hash ||
        url.search ||
        !runRoot
      ) {
        setInvalid(true);
        return;
      }
    } catch {
      setInvalid(true);
      return;
    }
    if (legacy) {
      const {
        arbiterUrl: address,
        runRoot: root,
        harness: agent,
      } = executionBindings(arbiterUrl, runRoot, harness);
      project.mutate({
        id: legacy.id,
        expectedExecution,
        arbiterUrl: address,
        runRoot: root,
        harness: agent,
      });
    } else
      settings.mutate({
        expected,
        server: { execution: { arbiterUrl, runRoot, harness } },
      });
  }
  return (
    <form
      className="space-y-4"
      key={JSON.stringify(active)}
      onSubmit={submit}
      onChange={() => {
        clear();
        setInvalid(false);
      }}
    >
      <p className="text-sm text-muted-foreground">
        {t(legacy ? "legacyNote" : "executionNote")}
      </p>
      {!legacy && affected.length > 0 && (
        <p className="text-sm text-warning [overflow-wrap:anywhere]">
          {t("sharedConsumers", { names: affected.join(", ") })}
        </p>
      )}
      <div>
        <Label htmlFor={prefix + "-url"}>{t("arbiterUrl")}</Label>
        <Input
          disabled={saving}
          id={prefix + "-url"}
          name="arbiterUrl"
          type="url"
          required
          defaultValue={active?.arbiterUrl}
          className="mt-2"
          placeholder="https://node.example.com"
        />
      </div>
      <div className="grid gap-3 sm:grid-cols-[2fr_1fr]">
        <div>
          <Label htmlFor={prefix + "-root"}>{t("runRoot")}</Label>
          <Input
            disabled={saving}
            id={prefix + "-root"}
            name="runRoot"
            required
            defaultValue={active?.runRoot}
            className="mt-2"
            placeholder="/srv/runs"
          />
        </div>
        <div>
          <Label htmlFor={prefix + "-agent"}>{t("harness")}</Label>
          <select
            disabled={saving}
            id={prefix + "-agent"}
            required
            className="mt-2 h-9 w-full rounded-md border border-input bg-card px-2 text-sm"
            name="harness"
            defaultValue={active?.harness ?? ""}
          >
            <option value="" disabled>
              {t("harnessUnset")}
            </option>
            {dispatchHarnesses.map((h) => (
              <option key={h}>{h}</option>
            ))}
          </select>
        </div>
      </div>
      {invalid && (
        <p role="alert" className="text-sm text-destructive">
          {t("invalidExecution")}
        </p>
      )}
      <div className="flex flex-wrap justify-between gap-2">
        {feedback}
        {active && (
          <Button
            disabled={saving || conflict}
            type="button"
            variant="ghost"
            className="text-destructive"
            onClick={() => {
              if (!window.confirm(t("confirmClearExecution"))) return;
              if (legacy)
                project.mutate({
                  id: legacy.id,
                  expectedExecution,
                  arbiterUrl: null,
                  runRoot: null,
                  harness: null,
                });
              else settings.mutate({ expected, server: { execution: null } });
            }}
          >
            {t("clearExecution")}
          </Button>
        )}
      </div>
    </form>
  );
}
