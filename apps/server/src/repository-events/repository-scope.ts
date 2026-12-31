import type { RepoConfig } from "@xartifact/x-tinker-shared";
import { repoPath } from "../credentials/index.js";
import { repositoryEvents, workItems } from "@xartifact/x-tinker-db";
import { eq, isNull, or, sql } from "drizzle-orm";

// Work items qualify self-hosted IDs with provider and origin. Event details
// carry the native ID only. Callers also match the provider and repository URL.
export function eventRepository(repositoryId: string | null) {
  if (!repositoryId) return undefined;
  return sql`${repositoryEvents.details}->>'repositoryId' = ${repositoryId.split("|").at(-1)}`;
}

// Runtime repairs can predate any webhook binding and only have a remote.
export function itemRepository(repositoryId: string | null) {
  if (!repositoryId) return undefined;
  return or(eq(workItems.repositoryId, repositoryId), isNull(workItems.repositoryId));
}

export function scopedRepositoryId(provider: string, origin: string, id: string) {
  return provider === "github" && origin === "https://github.com" ? id : [provider, origin, id].join("|");
}

export function remoteIdentity(remote: string) {
  try {
    const host = new URL(remote.replace(/^git@([\w.-]+):/, "ssh://git@$1/")).host;
    const path = repoPath(remote, host);
    return path ? host + "/" + path : null;
  } catch {
    return null;
  }
}

// Selected repositories are self-hosted. Numeric IDs alone can collide across
// platforms and instances, including after an administrator rebinds a project.
export function selectedRepositoryId(identity: string, selected: NonNullable<RepoConfig["selectedRepository"]>) {
  return [selected.provider, "https://" + identity.split("/")[0], selected.repositoryId].join("|");
}

export function matchesSelection(repo: RepoConfig, sourceId: string | null) {
  if (!repo.selectedRepository) return true;
  const identity = remoteIdentity(repo.remote);
  return !!identity && selectedRepositoryId(identity, repo.selectedRepository) === sourceId;
}

export function matchesWorkItemRepository(repo: RepoConfig, item: { remote: string; repositoryId: string | null }) {
  const identity = remoteIdentity(repo.remote);
  return !!identity && identity === remoteIdentity(item.remote) && matchesSelection(repo, item.repositoryId);
}

export function sourceProvider(id: string | null, remote: string) {
  if (id?.startsWith("gitlab|")) return "gitlab";
  if (id?.startsWith("gitea|")) return "gitea";
  if (id?.startsWith("github|") || remoteIdentity(remote)?.startsWith("github.com/")) return "github";
  return undefined;
}

/** Match the exact repository and the provider-specific review path. */
export function reviewProvider(repo: string | null, link: string) {
  if (!repo || link.length > 1024 || !link.startsWith("https://") ||
      /[\\?#%\s@]/.test(link) || /\/\.{1,2}(\/|$)/.test(link)) return null;
  let url: URL;
  try { url = new URL(link); } catch { return null; }
  if (url.username || url.password || !(url.host + url.pathname).startsWith(repo + "/")) return null;
  const suffix = (url.host + url.pathname).slice(repo.length);
  const match = /^\/(pull|pulls|-\/merge_requests)\/[1-9]\d*$/.exec(suffix);
  if (!match) return null;
  return match[1] === "pull" ? "github" : match[1] === "pulls" ? "gitea" : "gitlab";
}
