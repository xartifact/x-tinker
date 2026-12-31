import { expect, test } from "bun:test";
import { checkGitLab } from "../../../packages/cli/src/gitlab-connection";

const target = "git.example.org/team/sub/demo";
const repo = { id: 17, path_with_namespace: "team/sub/demo", web_url: "https://" + target };
const receiver = {
  provider: "gitlab", origin: "https://git.example.org", repositoryId: "17", projectId: "demo",
  endpoint: "https://hooks.example.org/private-value", secretAvailable: true, secretChanged: false,
  verifiedAt: "2026-01-01T00:00:00.000Z",
};
const hook = { id: 3, project_id: 17, url: receiver.endpoint, issues_events: true, push_events: true,
  tag_push_events: true, merge_requests_events: true, pipeline_events: true, enable_ssl_verification: true };

test("glab preflight checks the explicit origin, nested path, subscriptions and receiver identity", async () => {
  const calls: string[] = [];
  const result = await checkGitLab(target, "demo", [receiver, { ...receiver, origin: "https://other.example.org" },
    { ...receiver, projectId: "other" }, { ...receiver, repositoryId: "18" }], async (host, path) => {
    expect(host).toBe("git.example.org");
    calls.push(path);
    return path.includes("/hooks") ? [hook, { ...hook, id: 4, url: "private-value", issues_events: false }] : repo;
  });
  expect(calls).toEqual(["projects/team%2Fsub%2Fdemo", "projects/17/hooks?per_page=100&page=1"]);
  expect(result.receiverCount).toBe(1);
  expect(result.hooks?.[0]).toMatchObject({ endpointMatches: true, missingEvents: [], receiverVerifiedAt: [receiver.verifiedAt] });
  expect(result.hooks?.[1]).toMatchObject({ endpointMatches: false, missingEvents: ["issues_events"] });
  expect(JSON.stringify(result)).not.toContain("private-value");
});

test("GitLab preflight keeps permissions distinct, redacts errors and rejects invalid targets", async () => {
  for (const bad of ["--help/g/r", "secret@host/g/r", "host/g/../r", "host/g/r?key", "host/g/r.git", "host/g"]) {
    await expect(checkGitLab(bad, undefined, [], async () => repo)).rejects.toThrow("Expected host");
  }
  const deny = () => { throw new Error("private-value"); };
  await expect(checkGitLab(target, undefined, [], deny)).rejects.toThrow(/^Cannot read GitLab project.*access\.$/);
  const partial = await checkGitLab(target, undefined, [], async (_, path) => path.includes("/hooks") ? deny() : repo);
  expect(partial.hookAccess).toBe("unavailable");
  expect(JSON.stringify(partial)).not.toContain("private-value");
  await expect(checkGitLab(target, undefined, [], async () => ({ ...repo, web_url: "https://other/team/sub/demo" })))
    .rejects.toThrow("identity mismatch");
  const changed = await checkGitLab(target, "demo", [{ ...receiver, secretChanged: true }],
    async (_, path) => path.includes("/hooks") ? [hook] : repo);
  expect(changed.hooks?.[0].receiverVerifiedAt).toEqual([null]);
});
