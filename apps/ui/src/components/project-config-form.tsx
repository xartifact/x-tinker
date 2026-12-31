import { WorkerPolicyDraft } from "./worker-policy-draft";
import { useNamespace } from "./namespaces";
import { Loading, LoadError } from "./query-feedback";
import { policyBlocked, policyText, workerPauseText } from "../lib/worker-status";
import { RepositoryAccess, RepositoryPicker, type RepositorySelection } from "./credentials";
import { useRef, useState, type FormEvent } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { Link } from "@tanstack/react-router";
import { ArrowUpRight, Check, Pencil, Terminal, X } from "lucide-react";
import type { ProjectConfig } from "@xartifact/x-tinker-shared";
import { useLocale } from "../i18n/locale";
import type { MessageKey } from "../i18n/messages";
import { availableProjectId, projectDraft, readRepository } from "../lib/project-draft";
import { trpc } from "../trpc";
import { RepositoryConnections } from "./repository-connections";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Label } from "./ui/label";

export const sections = {
  create: "newProject",
  name: "renameProject",
  repo: "repositoryUrl",
  cart: "xcartProduct",
  policy: "ciFix",
  issues: "issuePolicy",
  execution: "repairEnvironment",
  checkout: "checkoutSettings",
  remove: "removeProject",
} as const;
export type Section = keyof typeof sections;
export function hasCustom(project: ProjectConfig) {
  return Boolean(project.arbiterUrl || project.runRoot || project.harness);
}
export function executionMode(project: ProjectConfig) {
  return project.executionMode ?? (hasCustom(project) ? "custom" : "off");
}

export function ProjectConfigForm({
  section,
  project: initialProject,
  projects,
  close: dismiss,
  onSaved,
}: {
  section: Section;
  project?: ProjectConfig;
  projects: ProjectConfig[];
  close: () => void;
  onSaved: (id: string, notice: MessageKey) => void;
}) {
  const { t } = useLocale();
  const [project, setProject] = useState(initialProject);
  const remoteInput = useRef<HTMLInputElement>(null);
  const [reloading, setReloading] = useState(false);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const [auto, setAuto] = useState(!!project?.issueRule);
  const [authorId, setAuthorId] = useState(project?.issueRule?.authorId ?? "");
  const [trustedLabel, setTrustedLabel] = useState(project?.issueRule?.label ?? "auto-dev");
  const repo = project && readRepository(project.repo.remote);
  const expectedExecution = project && {
    executionMode: project.executionMode,
    connectionId: project.repairConnection?.connection,
    worker: project.worker,
    arbiterNodeId: project.arbiterNodeId,
    arbiterUrl: project.arbiterUrl,
    runRoot: project.runRoot,
    harness: project.harness,
  };
  const namespaceId = useNamespace();
  const utils = trpc.useUtils();
  const create = trpc.projects.create.useMutation();
  const update = trpc.projects.update.useMutation();
  const remove = trpc.projects.delete.useMutation();
  const config = trpc.appConfig.get.useQuery(undefined, { enabled: section === "execution" });
  const connections = trpc.projects.connections.useQuery(undefined, { enabled: section === "repo" || (section === "issues" && !!repo && repo.host !== "github.com") });
  const customHost = repo && repo.host !== "github.com";
  const github = repo && !project?.repo.selectedRepository && (!customHost ||
    (!connections.error && connections.data?.some(c => c.projectId === project?.id &&
      c.provider === "github" && new URL(c.origin).host === repo.host)));
  const [product, setProduct] = useState(project?.xcartProductId ?? "");
  const [remote, setRemote] = useState(project?.repo.remote ?? "");
  const [selection, setSelection] = useState<RepositorySelection>();
  const [checkingSelection, setCheckingSelection] = useState(false);
  const editVersion = useRef(0);
  const pickerState = { editVersion, checkingSelection, setCheckingSelection };
  function manualEdit() {
    setRecovery(undefined);
    editVersion.current++;
    setCheckingSelection(false);
  }
  const [text, setText] = useState("");
  const [customId, setCustomId] = useState<string>();
  const [policy, setPolicy] = useState(project?.ciFix ?? "off");
  const nodes = trpc.workers.list.useQuery(project ? { id: project.id, namespaceId } : undefined, { enabled: section === "execution", refetchInterval: 10000 });
  const [worker, setWorker] = useState(project?.worker);
  const [mode, setMode] = useState(project ? executionMode(project) : "off");
  const binding = project?.repairConnection;
  const remoteMode = mode === "shared" || mode === "custom";
  const arbiter = trpc.projects.arbiter.useQuery({
    id: project?.id ?? "", namespaceId, mode: mode === "custom" ? "custom" : "shared",
  }, { enabled: !!project && section === "execution" && remoteMode, retry: false });
  const [error, setError] = useState<MessageKey>();
  const outsideSpace = !!namespaceId && error === "missingProject" && !!project;
  function close() {
    dismiss();
    if (outsideSpace) {
      void utils.namespaces.list.invalidate();
      void utils.projects.list.invalidate();
    }
  }
  const repoConflict = error === "projectRepositoryChanged" || error === "reloadRepoFailed";
  const repoDraft = remote.trim() !== project?.repo.remote || !!selection;
  const repoCurrent = !repoConflict && error !== "missingProject";
  const [recovery, setRecovery] = useState<"checking" | "failed" | "found" | "absent">();
  const recovering = recovery && recovery !== "absent";
  const busy = reloading || create.isPending || update.isPending || remove.isPending;
  const inventory = trpc.namespaces.list.useQuery(undefined, { enabled: section === "create", refetchOnMount: "always" });
  const inventoryReady = !!inventory.data && !inventory.error && !inventory.isFetching;
  const spaceLabel = (space: string) => space === "default" ? t("defaultSpace")
    : inventory.data?.spaces.find(s => s.id === space)?.name;
  const destination = spaceLabel(namespaceId ?? "default");
  const ids = inventory.data?.projects.map(p => p.id) ?? [];
  const draft = projectDraft(text, []);
  const suggested = draft && availableProjectId(draft.id, ids);
  const id = customId?.trim() ?? suggested ?? "";
  const owner = inventory.data?.projects.find(p => p.id === (customId === undefined ? draft?.id : id));
  const duplicate = !!owner && owner.id === id;
  const valid = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(id);
  const alternative = duplicate && valid ? availableProjectId(id, ids) : undefined;
  const editIdButton = useRef<HTMLButtonElement>(null);
  const shared = config.data?.server.execution;
  const conflicts = section === "cart" && product.trim()
    ? projects.filter(p => p.id !== project?.id && p.xcartProductId === product.trim())
    : [];
  const missingWorker = mode === "worker" && !nodes.data?.some(node =>
    node.id === worker?.id && !node.pauseReason && node.agents.some(agent => agent === worker.agent));
  const selectedPolicy = worker && nodes.data?.find(node => node.id === worker.id)?.policy?.[worker.agent];
  const invalidExecution = section === "execution" && (
    (mode === "connect" && !binding?.publish) ||
    (remoteMode && (arbiter.isFetching || !!arbiter.error || arbiter.data?.state !== "ready")) ||
    (mode === "worker" && (missingWorker || policyBlocked(selectedPolicy) || !!nodes.error)) || (mode === "shared" && (!shared || !!config.error))
  );
  const validAuthor = /^[1-9][0-9]*$/.test(authorId) && Number.isSafeInteger(Number(authorId));
  const invalidRule = section === "issues" && auto && (!github || !trustedLabel.trim() || !validAuthor);
  const invalid = checkingSelection || repoConflict || error === "projectEdited" || error === "missingProject" || error === "checkoutChanged" || invalidRule || error === "approvalChanged" || invalidExecution || (section === "create" && (!inventoryReady || !destination || !draft || !valid || duplicate)) ||
    conflicts.length > 0 || error === "xcartBindingChanged" || error === "executionChanged";
  const policyChoices = [
    ["off", "ciFixOff", "ciRecordOnly"],
    ["approve", "ciFixApprove", "ciReview"],
    ["draft_pr", "ciFixDraftPr", "ciFixHelp"],
  ] as const;

  async function reloadRepository() {
    if (!project || busy) return;
    setReloading(true);
    try {
      const latest = await utils.projects.get.fetch({ id: project.id, namespaceId }, { staleTime: 0 });
      await Promise.all([utils.projects.list.invalidate(), utils.credentials.list.invalidate(), utils.projects.connections.invalidate()]);
      setProject(latest);
      setError(undefined);
      requestAnimationFrame(() => remoteInput.current?.focus());
    } catch (failure) {
      const code = (failure as { data?: { code?: string } }).data?.code;
      setError(code === "NOT_FOUND" ? "missingProject" : "reloadRepoFailed");
    } finally {
      setReloading(false);
    }
  }

  // A lost response does not establish who created an ID. Only offer navigation,
  // never infer success or replay the write from the read result.
  async function checkCreation(openExisting = false) {
    setRecovery("checking");
    const latest = await inventory.refetch();
    if (latest.isError || !latest.data) {
      setRecovery("failed");
      return;
    }
    const existing = latest.data.projects.find(p => p.id === id);
    if (!existing) {
      setRecovery("absent");
    } else if (existing.namespaceId !== (namespaceId ?? "default")) {
      setRecovery(undefined); // Show the normal cross-space conflict on the pinned ID.
    } else {
      await Promise.all([utils.projects.list.invalidate(), utils.appConfig.get.invalidate()]);
      if (openExisting) onSaved(id, "reviewExistingProject");
      else setRecovery("found");
    }
  }

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (invalid || busy || recovering) return;
    const data = new FormData(e.currentTarget);
    const value = (key: string) => String(data.get(key) ?? "").trim();
    setError(undefined);
    try {
      let selected = project?.id ?? "";
      if (section === "create" && draft) {
        await create.mutateAsync({ ...draft, id, selection, namespaceId });
        selected = id;
      } else if (project) {
        const key = { id: project.id, namespaceId };
        switch (section) {
          case "name":
            if (!value("name")) return setError("displayNameRequired");
            await update.mutateAsync({ ...key, expectedName: project.name, name: value("name") });
            break;
          case "repo":
            if (value("remote") && !readRepository(value("remote"))) return setError("invalidRepo");
            await update.mutateAsync({ ...key, repo: { remote: value("remote") }, selection, expectedRepo: project.repo });
            await Promise.all([utils.credentials.list.invalidate(), utils.projects.connections.invalidate()]);

            break;
          case "cart":
            await update.mutateAsync({
              ...key, xcartProductId: value("cart") || null,
              expectedXcartProductId: project.xcartProductId ?? null,
            });
            break;
          case "policy":
            await update.mutateAsync({
              ...key,
              expectedRepo: project.repo,
              expectedCiFix: project.ciFix ?? "off",
              expectedExecution: policy === "draft_pr" ? expectedExecution : undefined,
              ciFix: policy,
            });
            break;
          case "issues":
            await update.mutateAsync({
              ...key,
              expectedRepo: project.repo,
              expectedExecution: auto ? expectedExecution : undefined,
              expectedIssueRule: project.issueRule ?? null,
              issueRule: auto ? { authorId, label: trustedLabel.trim() } : null,
            });
            break;
          case "execution":
            await update.mutateAsync({
              ...key,
              executionMode: mode,
              selectedConnectionId: mode === "connect" ? binding?.connection : undefined,
              selectedNodeId: remoteMode && arbiter.data?.state === "ready" ? arbiter.data.nodeId : undefined,
              expectedExecution,
              worker: mode === "worker" ? worker : undefined,
            });
            break;
          case "checkout":
            await update.mutateAsync({
              ...key,
              expectedRepo: project.repo,
              expectedExecution,
              expectedCheckout: { projectPath: project.repo.projectPath, verifyCommand: project.verifyCommand ?? "" },
              repo: { projectPath: value("path") },
              verifyCommand: value("command"),
            });
            break;
          case "remove":
            await remove.mutateAsync({ ...key, expectedProject: { ...project } });
            selected = "";
            break;
        }
      }
      await Promise.all([utils.namespaces.list.invalidate(), utils.projects.list.invalidate(), utils.appConfig.get.invalidate()]);
      onSaved(
        selected,
        section === "create" ? "projectCreated" : section === "remove" ? "projectRemoved" : "projectSaved",
      );
    } catch (failure) {
      const code = (failure as { data?: { code?: string } }).data?.code;
      if (section === "create" && (!code || code === "INTERNAL_SERVER_ERROR" || code === "TIMEOUT")) {
        setCustomId(id);
        await checkCreation();
        return;
      }
      if (section === "create" && code === "CONFLICT") {
        // Keep the exact ID that was submitted until the user reviews its replacement.
        setCustomId(id);
        await Promise.all([inventory.refetch(), utils.projects.list.invalidate()]);
        return;
      }
      if (code === "NOT_FOUND" || (code === "CONFLICT" && (section === "name" || section === "remove"))) {
        setError(code === "NOT_FOUND" ? "missingProject" : "projectEdited");
        await utils.projects.list.invalidate();
        return;
      }
      if (section === "checkout" && code === "CONFLICT") {
        setError("checkoutChanged");
        await utils.projects.list.invalidate();
        return;
      }
      if ((section === "policy" || section === "issues") && code === "CONFLICT") {
        setError("approvalChanged");
        await utils.projects.list.invalidate();
        return;
      }
      if (section === "execution" && code === "CONFLICT") {
        setError("executionChanged");
        await utils.projects.list.invalidate();
        return;
      }
      if (section === "execution" && code === "PRECONDITION_FAILED") {
        if (mode === "connect") {
          setError("executionChanged");
          await utils.projects.list.invalidate();
          return;
        }
        if (remoteMode) {
          await arbiter.refetch();
          return;
        }
        // Require an explicit new choice. Never silently turn dispatch off.
        setWorker(undefined);
        await utils.workers.list.invalidate();
        return;
      }
      if (section === "cart" && (code === "CONFLICT" || code === "PRECONDITION_FAILED")) {
        await utils.projects.list.invalidate();
        return setError(code === "CONFLICT" ? "xcartBindingChanged" : "xcartAlreadyBound");
      }
      if (code === "CONFLICT" && section === "repo") {
        setError("projectRepositoryChanged");
        await utils.projects.list.invalidate();
        return;
      }
      if (code === "PRECONDITION_FAILED") {
        await utils.credentials.list.invalidate();
        return setError("staleRepositorySelection");
      }
      setError(
        code === "CONFLICT"
          ? "duplicateProject"
          : section === "remove" ? "removeProjectError" : "saveProjectError",
      );
    }
  }

  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-30 bg-[var(--xa-overlay)] backdrop-blur-[2px]" />
        <Dialog.Content
          className="fixed top-1/2 left-1/2 z-40 max-h-[90dvh] w-[min(30rem,94vw)] -translate-1/2 overflow-auto rounded-2xl bg-card p-6 shadow-[var(--xa-shadow-raised)]"
          onOpenAutoFocus={event => {
            if (section === "remove" && cancelButton.current) {
              event.preventDefault();
              cancelButton.current.focus();
            }
          }}
          aria-describedby={section === "remove" ? "removal-description" : undefined}
        >
          <div className="mb-5 flex items-center justify-between gap-3">
            <Dialog.Title className="text-xl font-semibold">{t(sections[section])}</Dialog.Title>
            <Dialog.Close asChild>
              <Button variant="ghost" size="icon" disabled={busy} aria-label={t("cancel")}>
                <X />
              </Button>
            </Dialog.Close>
          </div>
          {recovering && (
            <div className="space-y-4 text-sm [overflow-wrap:anywhere]">
              <p className="rounded-lg bg-muted px-3 py-2">{t("projectId")} · <code>{id}</code></p>
              {recovery === "checking" || inventory.isFetching ? <Loading label={t("checkingCreation")} />
                : recovery === "failed" || inventory.error ? (
                  <LoadError label={t("checkCreationFailed")} retry={() => void checkCreation()} />
                ) : !destination || owner?.namespaceId !== (namespaceId ?? "default") ? (
                  <LoadError label={t("creationMoved")} retry={() => void checkCreation()} />
                ) : (
                  <>
                    <p role="status">{t("creationUnconfirmed", { name: owner.name, space: destination })}</p>
                    <div className="flex flex-wrap justify-end gap-2">
                      <Button type="button" variant="outline" onClick={() => {
                        setRecovery(undefined);
                        requestAnimationFrame(() => remoteInput.current?.focus());
                      }}>
                        {t("editCreationDraft")}
                      </Button>
                      <Button type="button" autoFocus onClick={() => void checkCreation(true)}>
                        {t("viewExistingProject")}
                      </Button>
                    </div>
                  </>
                )}
            </div>
          )}
          <form hidden={!!recovering} onSubmit={submit} className="space-y-4 text-sm">
            {section === "create" && (
              <>
                {inventory.error ? (
                  <LoadError label={t("projectIdLoadError")} retry={() => void inventory.refetch()} busy={inventory.isFetching} />
                ) : <p role="status" className="text-sm text-muted-foreground [overflow-wrap:anywhere]">
                  {inventoryReady && destination ? t("createInSpace", { space: destination }) : t("checkingProjectIds")}
                </p>}
                {recovery === "absent" && <p role="status" className="rounded-lg bg-muted p-3">
                  {t("creationAbsent")}
                </p>}
                <Label htmlFor="new-project">{t("projectSeed")}</Label>
                <Input
                  id="new-project"
                  disabled={busy}
                  ref={remoteInput}
                  autoComplete="off"
                  className="mt-2 h-12"
                  placeholder={t("projectSeedExample")}
                  value={text}
                  onChange={(e) => {
                    setSelection(undefined);
                    manualEdit();
                    setText(e.target.value);
                    setError(undefined);
                  }}
                  required
                />
                <RepositoryPicker {...pickerState}
                  choose={(remote, picked) => {
                    setRecovery(undefined);
                    setSelection(picked);
                    setText(remote);
                    remoteInput.current?.focus();
                    setCustomId(undefined);
                    setError(undefined);
                  }}
                />
                {text.trim() && !draft && (
                  <p role="alert" className="text-destructive">
                    {t("invalidRepo")}
                  </p>
                )}
                {draft && (
                  <div className="space-y-2 rounded-lg bg-muted p-3">
                    {draft.repo.remote && <p className="truncate font-medium">{draft.name}</p>}
                    <div className="flex items-center gap-2">
                      <Label htmlFor="project-id" className="shrink-0 text-xs text-muted-foreground">
                        {t("projectId")}
                      </Label>
                      {customId === undefined ? (
                        <button
                          type="button"
                          ref={editIdButton}
                          id="project-id"
                          disabled={busy}
                          aria-label={t("editId") + " · " + id}
                          className="flex min-h-11 min-w-0 items-center gap-2 text-primary"
                          onClick={() => { manualEdit(); setCustomId(id); }}
                        >
                          <code className="text-left [overflow-wrap:anywhere]">{id}</code>
                          <Pencil className="size-3 shrink-0" aria-label={t("editId")} />
                        </button>
                      ) : (
                        <Input
                          id="project-id"
                          autoFocus
                          disabled={busy}
                          aria-invalid={!valid || duplicate}
                          aria-describedby={!valid || duplicate ? "project-id-error" : undefined}
                          value={customId}
                          onChange={(e) => { manualEdit(); setCustomId(e.target.value); }}
                          className="min-w-0 bg-card font-mono"
                        />
                      )}
                    </div>
                    {customId === undefined && owner && inventoryReady && (
                      <p role="status" className="text-xs leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
                        {t("projectIdAdjusted", { id: owner.id, space: spaceLabel(owner.namespaceId) ?? owner.namespaceId })}
                      </p>
                    )}
                    {(!valid || duplicate) && (
                      <p id="project-id-error" role="alert" className="text-xs leading-relaxed text-destructive [overflow-wrap:anywhere]">
                        {owner && duplicate ? t("projectIdInUse", { space: spaceLabel(owner.namespaceId) ?? owner.namespaceId }) : t("projectIdFormat")}
                      </p>
                    )}
                    {customId !== undefined && (
                      <div className="flex flex-wrap items-center gap-2">
                        {alternative && inventoryReady && <Button type="button" variant="outline" size="sm"
                          className="h-auto min-h-11 max-w-full whitespace-normal text-left [overflow-wrap:anywhere]"
                          onClick={() => {
                            manualEdit();
                            setCustomId(alternative);
                            document.getElementById("project-id")?.focus();
                          }}>
                          {t("useSuggestedId", { id: alternative })}
                        </Button>}
                        <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => {
                          manualEdit();
                          setCustomId(undefined);
                          requestAnimationFrame(() => editIdButton.current?.focus());
                        }}>{t("autoProjectId")}</Button>
                      </div>
                    )}
                  </div>
                )}
                <p className="text-xs text-muted-foreground">{t("setupLater")}</p>
              </>
            )}
            {project && section === "name" && (
              <div className="space-y-2">
                <p className="break-all text-xs text-muted-foreground">{t("projectId")} · {project.id}</p>
                <Label htmlFor="project-name">{t("displayName")}</Label>
                <Input id="project-name" name="name" defaultValue={project.name} required aria-describedby="rename-hint" />
                <p id="rename-hint" className="text-xs text-muted-foreground">{t("projectNameHint")}</p>
              </div>
            )}
            {project && section === "repo" && (
              <>
                <Input
                  ref={remoteInput}
                  disabled={busy}
                  aria-describedby={repoDraft && repoCurrent ? "repository-draft" : undefined}
                  aria-label={t("repositoryUrl")}
                  name="remote"
                  value={remote}
                  onChange={(event) => {
                    manualEdit();
                    setRemote(event.target.value);
                    setSelection(undefined);
                    if (repoCurrent) setError(undefined);
                  }}
                  placeholder="https://github.com/xartifact/x-tinker"
                />
                {repoCurrent && <RepositoryPicker {...pickerState} accessShown={!repoDraft && !!project.repo.remote} choose={(url, picked) => {
                  setRemote(url);
                  remoteInput.current?.focus();
                  setSelection(picked);
                  setError(previous => previous === "staleRepositorySelection" || previous === "invalidRepo" ? undefined : previous);
                }} />}
                {repoDraft && repoCurrent && (
                  <div id="repository-draft" className="space-y-2 rounded-lg bg-muted p-3 text-xs [overflow-wrap:anywhere]">
                    <p className="font-medium">{t("savedRemote")} · {repo ? repo.host + "/" + repo.path : t("projectNoRepo")}</p>
                    <p role="status">{t("repoDraft")}</p>
                    <Button type="button" variant="outline" size="sm" className="min-h-11 md:min-h-9" disabled={busy}
                      onClick={() => {
                        manualEdit();
                        setRemote(project.repo.remote);
                        setSelection(undefined);
                        setError(undefined);
                        remoteInput.current?.focus();
                      }}>
                      {t("resetRepoDraft")}
                    </Button>
                  </div>
                )}
                {selection && <p className="text-xs">ID {selection.repositoryId}</p>}
                {repoDraft && repoCurrent && (project.issueRule || project.ciFix === "draft_pr") && (
                  <p className="text-sm">{t("repositoryRuleReset")}</p>
                )}
                <p className="text-muted-foreground">{t("remoteNote")}</p>
              </>
            )}
            {project && section === "cart" && (
              <>
                <Input
                  aria-label={t("xcartProduct")}
                  name="cart"
                  value={product}
                  onChange={(event) => {
                    setProduct(event.target.value);
                    if (error === "xcartAlreadyBound") setError(undefined);
                  }}
                  aria-invalid={conflicts.length > 0}
                  placeholder="PROD-004"
                />
                <p className="text-muted-foreground">{t("xcartProductHelp")}</p>
                {conflicts.length > 0 && (
                  <p role="alert" className="break-words text-destructive">
                    {t("xcartAlreadyBound")} {conflicts.map(p => p.id).join(", ")}
                  </p>
                )}
              </>
            )}
            {project && section === "checkout" && (
              <>
                {repo && <p className="break-all text-xs text-muted-foreground">{repo.host}/{repo.path}</p>}
                {mode === "connect" && <p className="rounded-lg bg-muted p-3">{t("connectSourcePolicy")}</p>}
                {(mode === "worker" || mode === "off") && (
                  <section className="space-y-2 rounded-lg bg-muted p-3" aria-labelledby="worker-source-title">
                    <h3 id="worker-source-title" className="flex items-center gap-2 font-medium">
                      <Terminal aria-hidden className="size-4" />{t("workerSource")}
                    </h3>
                    {mode === "off" && <p className="text-xs leading-relaxed">{t("workerSourceOff")}</p>}
                    {/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(project.id) && <>
                      <p className="text-xs leading-relaxed text-muted-foreground">{t("workerSourceHelp")}</p>
                      <textarea aria-label={t("workerLocate")} readOnly rows={2} spellCheck={false}
                        onFocus={event => event.currentTarget.select()}
                        className="block min-h-11 w-full resize-y rounded-md border bg-card p-2 font-mono text-xs [field-sizing:content] [overflow-wrap:anywhere]"
                        value={"x-tinker worker locate " + project.id} />
                    </>}
                  </section>
                )}
                <div className="space-y-2">
                  <Label htmlFor="project-command">{t("verifyCommand")}</Label>
                  <textarea
                    name="command"
                    id="project-command"
                    aria-describedby="verify-help"
                    className="block min-h-20 w-full resize-y rounded-lg border border-input bg-transparent p-3 font-mono text-sm focus-visible:ring-2 focus-visible:ring-ring"
                    rows={3}
                    spellCheck={false}
                    autoCapitalize="off"
                    defaultValue={project.verifyCommand}
                    placeholder="pnpm test"
                  />
                  <p id="verify-help" className="text-xs leading-relaxed text-muted-foreground">
                    {t(mode === "worker" || mode === "off" ? "workerVerification" : "verifyCommandHelp")}
                  </p>
                </div>
                <details open={mode === "shared" || mode === "custom"} className="space-y-2 border-t">
                  <summary className="cursor-pointer py-3 font-medium">{t("externalPath")}</summary>
                  <Label htmlFor="project-path">{t("sourcePath")}</Label>
                  <Input name="path" id="project-path" aria-describedby="path-help"
                    defaultValue={project.repo.projectPath} placeholder="/projects/x-tinker" />
                  <p id="path-help" className="text-xs text-muted-foreground">{t("sourcePathHelp")}</p>
                </details>
              </>
            )}
            {section === "policy" &&
              policyChoices.map(([value, title, description]) => (
                <label
                  key={value}
                  className="flex cursor-pointer items-start gap-3 rounded-xl border p-3 has-checked:border-primary has-checked:bg-accent"
                >
                  <input
                    type="radio"
                    name="ci"
                    className="mt-1 accent-primary"
                    checked={policy === value}
                    onChange={() => setPolicy(value)}
                  />
                  <span>
                    <b className="font-medium">{t(title)}</b>
                    <span className="mt-1 block text-xs text-muted-foreground">{t(description)}</span>
                  </span>
                </label>
              ))}
            {project && section === "issues" && (
              <div className="space-y-4">
                {repo && <p className="break-all text-xs text-muted-foreground">{repo.host}/{repo.path}</p>}
                <label className="flex cursor-pointer items-center gap-3 rounded-xl border p-3 font-medium has-checked:bg-accent">
                  <input type="checkbox" className="accent-primary" checked={auto}
                    disabled={!github && !auto} onChange={event => setAuto(event.target.checked)} />
                  {t("trustedIssue")}
                </label>
                {customHost && connections.error
                  ? <LoadError label={t("connectionUnavailable")} retry={() => void connections.refetch()} busy={connections.isFetching} />
                  : customHost && !connections.data ? <Loading label={t("loadingConnections")} />
                  : !github && <p className="text-warning">{t("issueNeedsRepo")}</p>}
                <p className="text-xs leading-relaxed text-muted-foreground">{auto ? t("issueCondition") : t("manualApproval")}</p>
                {auto && (
                  <>
                    {github && (executionMode(project) !== "worker" || !project.worker) &&
                      <p role="status" className="rounded-lg bg-warning-soft p-3 text-warning">{t("issueNeedsWorker")}</p>}
                    <label className="block space-y-1">
                      <span>GitHub User ID</span>
                      <Input name="authorId" inputMode="numeric" required pattern="[1-9][0-9]*"
                        aria-invalid={!!authorId && !validAuthor} aria-describedby={authorId && !validAuthor ? "invalid-author" : undefined}
                        value={authorId} onChange={event => setAuthorId(event.target.value)} />
                      {authorId && !validAuthor && <span id="invalid-author" role="alert" className="block text-xs text-destructive">{t("issueInvalidId")}</span>}
                    </label>
                    <label className="block space-y-1">
                      <span>{t("issueLabel")}</span>
                      <Input required maxLength={100} name="trustedLabel"
                        aria-invalid={!trustedLabel.trim()} aria-describedby={!trustedLabel.trim() ? "invalid-label" : undefined}
                        value={trustedLabel} onChange={event => setTrustedLabel(event.target.value)} />
                      {!trustedLabel.trim() && <span id="invalid-label" role="alert" className="block text-xs text-destructive">{t("issueInvalidLabel")}</span>}
                    </label>
                  </>
                )}
              </div>
            )}
            {project && section === "execution" && (
              <>
                <fieldset className="min-w-0 space-y-3">
                  <legend className="font-semibold">Worker</legend>
                  {nodes.isLoading && <Loading label={t("loadingNodes")} />}
                  {nodes.error && <LoadError label={t("nodesError")} retry={() => void nodes.refetch()} busy={nodes.isFetching} />}
                  {!nodes.error && nodes.data?.length === 0 && <p className="text-muted-foreground">{t("nodesEmpty")}</p>}
                  {!nodes.error && nodes.data && missingWorker && <p role="alert" className="text-warning">{t("workerGone")}</p>}
                  {!nodes.error && nodes.data?.map(node => (
                    <div key={node.id} className="space-y-2 rounded-xl border p-3 [overflow-wrap:anywhere]">
                      <div className="flex flex-wrap items-center justify-between gap-1">
                        <span className="font-medium">{node.name}</span>
                        <code className="text-xs text-muted-foreground" title={node.id}>{node.id.slice(0, 8)}</code>
                      </div>
                      <p className={node.online && !node.pauseReason ? "text-success" : "text-warning"}>
                        {node.pauseReason ? workerPauseText(node.pauseReason, t) : t(node.online ? "nodeOnline" : "nodeOffline")}
                      </p>
                      {!node.agents.length && !node.pauseReason && <p>{t("noAgents")}</p>}
                      {node.agents.map(agent => (
                        <label key={agent} className="flex min-h-11 cursor-pointer items-center gap-3 rounded-lg px-3 hover:bg-muted has-checked:bg-accent has-disabled:cursor-not-allowed">
                          <input type="radio" name="execution" className="accent-primary"
                            disabled={!!node.pauseReason || !!nodes.error || policyBlocked(node.policy?.[agent])}
                            aria-describedby={"policy-" + node.id + "-" + agent}
                            checked={mode === "worker" && worker?.id === node.id && worker.agent === agent}
                            onChange={() => {
                              setMode("worker");
                              setWorker({ id: node.id, agent: agent as NonNullable<ProjectConfig["worker"]>["agent"] });
                            }} />
                          <span className="min-w-0 py-2">
                            <span className="sr-only">{node.name} · {node.id.slice(0, 8)} · </span>{agent}
                            <span id={"policy-" + node.id + "-" + agent} aria-hidden="true"
                              className={policyBlocked(node.policy?.[agent]) ? "block text-xs leading-relaxed font-medium text-foreground" : "block text-xs leading-relaxed text-foreground"}>
                              {policyText(node.policy?.[agent], t)}
                            </span>
                          </span>
                        </label>
                      ))}
                      {node.agents.some(agent => policyBlocked(node.policy?.[agent])) && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(project.id) && (
                        <>
                          <code className="block select-all rounded bg-muted p-2 text-xs [overflow-wrap:anywhere]">x-tinker worker check-policy {project.id}</code>
                          <WorkerPolicyDraft project={project} agents={node.agents.filter(agent => policyBlocked(node.policy?.[agent]))} />
                        </>
                      )}
                    </div>
                  ))}
                  <Link to="/settings" search={{ section: "workers", projectId: project.id }}
                    className="inline-flex min-h-10 items-center gap-1 font-medium text-primary hover:underline">
                    {t("manageWorkers")}<ArrowUpRight aria-hidden className="size-4" />
                  </Link>
                </fieldset>
                {(binding || mode === "connect") && (
                  <label className="flex min-w-0 items-start gap-3 rounded-xl border p-3 has-checked:border-primary has-checked:bg-accent has-disabled:cursor-not-allowed has-enabled:cursor-pointer">
                    <input type="radio" name="execution" className="mt-1 accent-primary" disabled={!binding?.publish}
                      checked={mode === "connect"} onChange={() => setMode("connect")}
                      aria-labelledby="app-connect-option" aria-describedby="app-connect-effect" />
                    <span className="min-w-0 space-y-1 [overflow-wrap:anywhere]">
                      <span id="app-connect-option" className="block font-medium">App Connect</span>
                      {binding && <span className="block">{binding.provider} · {binding.resource} · {binding.harness}</span>}
                      <span id="app-connect-effect" className="block text-xs leading-relaxed text-muted-foreground">
                        {t(binding?.publish ? "connectExecutionEffect" : "connectNoPublish")}
                      </span>
                    </span>
                  </label>
                )}
                <label className="flex cursor-pointer items-center gap-3 rounded-xl border p-3 has-checked:border-primary has-checked:bg-accent">
                  <input type="radio" name="execution" checked={mode === "off"} onChange={() => setMode("off")} className="accent-primary" />
                  {t("noExecution")}
                </label>
                <details open={mode === "shared" || mode === "custom"} className="space-y-2 border-t">
                  <summary className="cursor-pointer py-3 font-medium">{t("optionalArbiter")}</summary>
                  {config.error && <LoadError label={t("loadSettingsError")} retry={() => void config.refetch()} busy={config.isFetching} />}
                  {config.isLoading && <Loading label={t("loadingSettings")} />}
                  {(["shared", "custom"] as const).map(option =>
                    option === "custom" && !hasCustom(project) ? null : (
                      <label key={option} className="flex cursor-pointer items-center gap-3 rounded-xl border p-3 has-checked:bg-accent">
                        <input type="radio" name="execution" className="accent-primary"
                          checked={mode === option} disabled={option === "shared" && (!shared || !!config.error)}
                          onChange={() => setMode(option)} />
                        {t(option === "shared" ? "sharedExecution" : "customExecution")}
                      </label>
                    ))}
                  {remoteMode && (
                    <div className="rounded-lg bg-muted p-3 text-sm [overflow-wrap:anywhere]" aria-busy={arbiter.isFetching}>
                      {project?.arbiterNodeId && arbiter.data?.state === "ready" && project.arbiterNodeId !== arbiter.data.nodeId && (
                        <p role="alert" className="mb-2 text-destructive">{t("arbiterReplaced")} · {project.arbiterNodeId}</p>
                      )}
                      {arbiter.isFetching ? <p role="status">{t("arbiterChecking")}</p> :
                        arbiter.data?.state === "ready" && !arbiter.error ?
                          <p role="status">{t("arbiterReady")} · {arbiter.data.nodeId}</p> :
                          <p role="alert">{t(arbiter.error ? "arbiterUnreachable" :
                            arbiter.data?.state === "configuration" ? "arbiterIncomplete" :
                            arbiter.data?.state === "credentials" ? "arbiterCredentials" :
                            arbiter.data?.state === "denied" ? "arbiterDenied" :
                            arbiter.data?.state === "unsupported" ? "arbiterUnsupported" : "arbiterUnreachable")}</p>}
                      <Button type="button" variant="link" className="min-h-11 px-0" disabled={arbiter.isFetching}
                        onClick={() => void arbiter.refetch()}>{t("arbiterRecheck")}</Button>
                    </div>
                  )}
                  {!config.error && config.data && !shared && <p className="text-muted-foreground">{t("noSharedExecution")}</p>}
                  <Link to="/settings" search={{ section: "execution", projectId: project.id }}
                    className="inline-flex min-h-10 items-center gap-1 text-primary hover:underline">
                    {t("manageExecution")}<ArrowUpRight aria-hidden className="size-4" />
                  </Link>
                </details>
              </>
            )}
            {section === "remove" && project && (
              <div id="removal-description" className="space-y-3 [overflow-wrap:anywhere]">
                <p className="font-medium">{t("confirmRemoveProject", { name: project.name || project.id })}</p>
                <dl className="grid gap-2 rounded-xl border bg-muted/50 p-3">
                  <div>
                    <dt className="text-xs text-muted-foreground">{t("projectId")}</dt>
                    <dd className="font-mono">{project.id}</dd>
                  </div>
                  <div>
                    <dt className="text-xs text-muted-foreground">{t("repositoryUrl")}</dt>
                    <dd>{repo ? repo.host + "/" + repo.path : project.repo.remote || t("projectNoRepo")}</dd>
                  </div>
                </dl>
                <p className="leading-relaxed text-muted-foreground">{t("projectRemovalScope")}</p>
              </div>
            )}
            {error && !(error === "xcartAlreadyBound" && conflicts.length) && (
              <p role="alert" className="text-destructive">
                {t(outsideSpace ? "projectOutsideScope" : error)}
              </p>
            )}
            {repoConflict && (
              <Button type="button" variant="outline" disabled={busy} onClick={() => void reloadRepository()}>
                {t(reloading ? "loadingSettings" : "loadRepository")}
              </Button>
            )}
            <div className="flex justify-end gap-2 pt-2">
              <Button ref={cancelButton} type="button" variant="ghost" onClick={close} disabled={busy}>
                {t(outsideSpace ? "reviewLatest" : "cancel")}
              </Button>
              <Button
                type="submit"
                variant={section === "remove" ? "destructive" : "default"}
                disabled={busy || invalid}
              >
                {section !== "remove" && <Check />}
                {t(
                  reloading ? "saveChanges" : busy
                    ? "saving"
                    : section === "create"
                      ? "createProject"
                      : section === "remove"
                        ? "removeProject"
                        : "saveChanges",
                )}
              </Button>
            </div>
          </form>
          {section === "repo" && project && repoCurrent && (
            <div className="mt-5 space-y-3 border-t pt-4">
              {connections.error ? (
                <LoadError label={t("connectionUnavailable")} retry={() => void connections.refetch()} busy={connections.isFetching} />
              ) : !connections.data ? (
                <Loading label={t("loadingConnections")} />
              ) : (
                <RepositoryConnections remote={project.repo.remote}
                  busy={connections.isFetching} refresh={() => void connections.refetch()}
                  connections={connections.data.filter((c) => c.projectId === project.id)} />
              )}
              {project.repo.selectedRepository && (
                <p className="text-xs text-muted-foreground">
                  {project.repo.selectedRepository.provider === "gitlab" ? "GitLab" : "Gitea"} · ID {project.repo.selectedRepository.repositoryId}
                </p>
              )}
              {!repoDraft && project.repo.remote && <RepositoryAccess projectId={project.id} />}
            </div>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
