// Input is newest delivery first. Keep that order for the disclosure and use
// provider state to pick the visible row when a stale delivery arrives late.
export interface GroupableRepositoryEvent {
  provider: string;
  projectId: string;
  kind: string;
  details: {
    repositoryId: string;
    nativeId: string;
    number?: number;
    action: string;
    branch?: string;
    tag?: string;
    occurredAt?: string;
    ciSource?: string;
    headRepositoryId?: string | null;
    attempt?: number;
    url?: string;
  };
}

export interface RepositoryEventGroup<T extends GroupableRepositoryEvent> {
  latest: T;
  earlier: T[];
}

export function isReview(event: GroupableRepositoryEvent) {
  return event.kind === "change_request" &&
    ["changes_requested", "review_edited", "review_dismissed"].includes(event.details.action);
}

function supersedes(candidate: GroupableRepositoryEvent, current: GroupableRepositoryEvent) {
  const a = candidate.details;
  const b = current.details;
  if (candidate.kind === "ci_run") {
    const difference = (a.attempt ?? 1) - (b.attempt ?? 1);
    if (difference) return difference > 0;
  } else if (candidate.kind === "change_request") {
    // Reviews carry the PR snapshot time, not the time of the review action.
    if (isReview(candidate)) {
      const rank = (action: string) => action === "review_dismissed" ? 2 : action === "review_edited" ? 1 : 0;
      return rank(a.action) > rank(b.action);
    }
    if (a.action === "merged" || b.action === "merged") return b.action !== "merged";
  } else return false;
  return !!a.occurredAt && !!b.occurredAt && Date.parse(a.occurredAt) > Date.parse(b.occurredAt);
}

// Older push deliveries have the tag name in branch and only creation
// carries an unambiguous action. Never guess the type of legacy deletions.
export function eventTag(event: GroupableRepositoryEvent) {
  const d = event.details;
  return d.tag ?? (event.kind === "push" && d.action === "tagged" ? d.branch : undefined);
}

export function repositoryEventGroupKey(event: GroupableRepositoryEvent): string {
  const tag = eventTag(event);
  const ref = tag ? "refs/tags/" + tag : "refs/heads/" + (event.details.branch ?? "");
  return [
    event.provider,
    event.projectId,
    event.kind,
    event.details.repositoryId,
    event.details.headRepositoryId === null ? "unknown" : event.details.headRepositoryId ?? event.details.repositoryId,
    event.details.url?.split("/")[2] ?? "",
    isReview(event) ? "review" : event.details.ciSource ?? "",
    // Issue listings can give a PR a different database ID from its webhook.
    event.kind === "change_request" && !isReview(event) && event.details.number
      ? "#" + event.details.number : event.details.nativeId,
    event.kind === "push" ? ref : "",
  ].join("\0");
}

export function groupRepositoryEvents<T extends GroupableRepositoryEvent>(
  rows: readonly T[],
): RepositoryEventGroup<T>[] {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const key = repositoryEventGroupKey(row);
    const existing = groups.get(key);
    if (existing) existing.push(row);
    else groups.set(key, [row]);
  }
  return Array.from(groups.values(), (items) => {
    const index = items.reduce((best, item, i) => supersedes(item, items[best]!) ? i : best, 0);
    const [latest] = items.splice(index, 1);
    if (!latest) throw new Error("repository event group is empty");
    return { latest, earlier: items };
  });
}
