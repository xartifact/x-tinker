import { repositoryEventKinds, workItemSources, workItemStatuses } from "@xartifact/x-tinker-shared";

function option<T extends string>(value: unknown, choices: readonly T[]): T | undefined {
  return choices.find(choice => choice === value);
}

export function parseProjectSearch(search: Record<string, unknown>): { projectId?: string } {
  return typeof search.projectId === "string" && search.projectId ? { projectId: search.projectId } : {};
}

export function parseWorkSearch(search: Record<string, unknown>) {
  const source = option(search.source, [...workItemSources, "unbound"] as const);
  const status = option(search.status, workItemStatuses);
  return {
    ...parseProjectSearch(search),
    ...(source ? { source } : {}),
    ...(status ? { status } : {}),
  };
}

// Unbound tasks have no project. Detail links still validate their project independently.
export function parseQueueSearch(search: Record<string, unknown>) {
  const filters = parseWorkSearch(search);
  // Router validation merges onto the raw URL, so explicitly override a stale project.
  if (filters.source === "unbound") filters.projectId = undefined;
  return filters;
}

export function parseRepositorySearch(search: Record<string, unknown>) {
  const kind = option(search.kind, repositoryEventKinds);
  const attention = option(search.attention, ["attention", "activity"]);
  return {
    ...parseProjectSearch(search),
    ...(kind ? { kind } : {}),
    ...(attention ? { attention } : {}),
  };
}

export function parseSettingsSearch(search: Record<string, unknown>) {
  const section = option(search.section, ["credentials", "workers", "execution", "instance", "retention", "server"]);
  return { ...parseProjectSearch(search), ...(section ? { section } : {}) };
}

export function parseRuntimeSearch(search: Record<string, unknown>) {
  const repairStatus = option(search.repairStatus, ["pending", "applied", "verified", "failed", "rejected", "unrecorded"] as const);
  const groupEventId = typeof search.groupEventId === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(search.groupEventId)
    ? search.groupEventId : undefined;
  return {
    ...parseProjectSearch(search),
    ...(repairStatus ? { repairStatus } : {}),
    ...(groupEventId || search.grouped === true ? { grouped: true as const } : {}),
    ...(groupEventId ? { groupEventId } : {}),
  };
}
