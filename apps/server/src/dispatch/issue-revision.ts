import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { syncAccess, syncOptions } from "../credentials/index.js";
import { remoteIdentity, scopedRepositoryId } from "../repository-events/repository-scope.js";
import type { WorkItemRecord } from "../work-items/store.js";

type Issue = Pick<WorkItemRecord, "projectId" | "remote" | "repositoryId" | "branch" | "url" | "source" | "commitSha">;

export function ordinaryIssue(item: Issue) {
  return item.source === "issue" && item.commitSha === null;
}

const githubId = z.number().int().positive().safe();
const repository = z.object({
  id: githubId,
  full_name: z.string(),
  default_branch: z.string().min(1).max(255),
});
const branch = z.object({
  name: z.string(),
  commit: z.object({ sha: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/) }),
});

function requireMatch(ok: unknown): asserts ok {
  if (!ok) throw new Error("Cannot verify GitHub Issue source");
}

// Only a previously checked grant selects the API origin. A webhook URL or
// issue description must never determine where a token is sent.
export async function issueRevision(item: Issue) {
  const { projectId, repositoryId } = item;
  const identity = remoteIdentity(item.remote);
  requireMatch(ordinaryIssue(item) && identity && repositoryId);
  const [host, owner, repo, ...rest] = identity.split("/");
  const path = owner + "/" + repo;
  const link = /^https:\/\/([^/?#]+\/[^/?#]+\/[^/?#]+)\/issues\/[1-9]\d*$/.exec(item.url);
  requireMatch(owner && repo && !rest.length && link?.[1].toLowerCase() === identity.toLowerCase());
  async function authorized() {
    const grants = (await syncOptions(projectId)).filter(g => g.host === host &&
      scopedRepositoryId("github", "https://" + host, g.repositoryId) === repositoryId);
    requireMatch(grants.length === 1);
    const { id, revision } = grants[0];
    const access = await syncAccess({ projectId, id, revision });
    requireMatch(access.provider === "github" && access.host === host && access.path === path &&
      access.repositoryId === grants[0].repositoryId && access.accountId === grants[0].accountId);
    return { ...access, id, revision };
  }
  const access = await authorized();
  const api = access.host === "github.com" ? "https://api.github.com" : "https://" + access.host + "/api/v3";
  const signal = AbortSignal.timeout(8000);
  async function read(endpoint: string) {
    const url = api + endpoint;
    const response = await fetch(url, {
      headers: { Authorization: "Bearer " + access.token },
      redirect: "error", signal, cache: "no-store", credentials: "omit",
    });
    requireMatch(response.status === 200 && !response.redirected && (!response.url || response.url === url));
    return await response.json() as unknown;
  }
  const account = z.object({ id: githubId }).parse(await read("/user"));
  requireMatch(account.id === access.accountId);
  const base = "/repos/" + access.path;
  const info = repository.parse(await read(base));
  const ref = info.default_branch;
  requireMatch(String(info.id) === access.repositoryId && info.full_name.toLowerCase() === path.toLowerCase() &&
    (!item.branch || item.branch === ref) && ref !== "." && ref !== "..");
  const head = branch.parse(await read(base + "/branches/" + encodeURIComponent(ref)));
  requireMatch(head.name === ref && isDeepStrictEqual(access, await authorized()));
  return head.commit.sha;
}
