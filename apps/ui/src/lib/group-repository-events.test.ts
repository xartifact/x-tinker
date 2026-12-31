import { describe, expect, test } from "bun:test";
import { groupRepositoryEvents } from "./group-repository-events";

function row(partial: {
  id: string;
  kind?: string;
  provider?: string;
  projectId?: string;
  repositoryId?: string;
  nativeId: string;
  action: string;
}) {
  return {
    id: partial.id,
    provider: partial.provider ?? "github",
    projectId: partial.projectId ?? "x-herald",
    kind: partial.kind ?? "issue",
    details: {
      repositoryId: partial.repositoryId ?? "1141805766",
      nativeId: partial.nativeId,
      action: partial.action,
    },
  };
}

describe("groupRepositoryEvents", () => {
  test("separates foreign and unknown workflows while keeping legacy local deliveries", () => {
    const run = row({ id: "legacy", kind: "ci_run", nativeId: "1", action: "completed" });
    const groups = groupRepositoryEvents([
      ...[run.details.repositoryId, "99", null].map(headRepositoryId => ({
        ...run, id: String(headRepositoryId), details: { ...run.details, headRepositoryId },
      })),
      run,
    ]);
    expect(groups).toHaveLength(3);
    expect(groups[0]?.earlier[0]?.id).toBe("legacy");
  });

  test("keeps one object together with the newest delivery outside", () => {
    const groups = groupRepositoryEvents([
      row({ id: "new", nativeId: "issue-8", action: "status_changed" }),
      row({ id: "old", nativeId: "issue-8", action: "opened" }),
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.latest.id).toBe("new");
    expect(groups[0]?.earlier.map((item) => item.id)).toEqual(["old"]);
  });

  test("keeps a third, older delivery behind the previous one", () => {
    const groups = groupRepositoryEvents([
      row({ id: "3", nativeId: "issue-6", action: "labeled" }),
      row({ id: "2", nativeId: "issue-6", action: "status_changed" }),
      row({ id: "1", nativeId: "issue-6", action: "opened" }),
    ]);
    expect(groups[0]?.earlier.map((item) => item.details.action)).toEqual(["status_changed", "opened"]);
  });

  test("does not fold different objects, kinds, repositories, or pushes", () => {
    const groups = groupRepositoryEvents([
      row({ id: "issue-8", nativeId: "issue-8", action: "opened" }),
      row({ id: "issue-6", nativeId: "issue-6", action: "opened" }),
      row({ id: "pr", kind: "change_request", nativeId: "issue-8", action: "opened" }),
      row({ id: "other-repo", nativeId: "issue-8", repositoryId: "999", action: "opened" }),
      row({ id: "push-a", kind: "push", nativeId: "a".repeat(40), action: "pushed" }),
      row({ id: "push-b", kind: "push", nativeId: "b".repeat(40), action: "pushed" }),
    ]);
    expect(groups.map((group) => group.latest.id)).toEqual([
      "issue-8",
      "issue-6",
      "pr",
      "other-repo",
      "push-a",
      "push-b",
    ]);
    expect(groups.every((group) => group.earlier.length === 0)).toBe(true);
  });

  test("returns nothing for an empty list", () => {
    expect(groupRepositoryEvents([])).toEqual([]);
  });
});

test("CI grouping separates instances and job IDs and keeps the latest attempt visible", () => {
  const ci = (id: string, ciSource: string, attempt: number, host = "one.example.org") => {
    const event = row({ id, provider: "gitea", kind: "ci_run", nativeId: "3", action: "completed" });
    return {
      ...event,
      details: { ...event.details, ciSource, attempt, url: "https://" + host + "/repo/demo" },
    };
  };
  const groups = groupRepositoryEvents([
    ci("late", "workflow", 1),
    ci("job", "job", 2),
    ci("rerun", "workflow", 2),
    ci("other", "workflow", 1, "two.example.org"),
  ]);
  expect(groups.map((g) => g.latest.id)).toEqual(["rerun", "job", "other"]);
  expect(groups[0].earlier.map((r) => r.id)).toEqual(["late"]);
});

test("a delayed GitLab failure does not hide a successful retry of the same pipeline", () => {
  const pipeline = (id: string, occurredAt?: string, attempt?: number) => {
    const event = row({ id, provider: "gitlab", kind: "ci_run", nativeId: "8", action: "completed" });
    return { ...event, details: { ...event.details, occurredAt, attempt } };
  };
  const failed = pipeline("late", "2026-01-01T00:00:01Z");
  const passed = pipeline("passed", "2026-01-01T00:00:02Z");
  const unknown = pipeline("unknown");
  expect(groupRepositoryEvents([failed, passed])).toEqual([{ latest: passed, earlier: [failed] }]);
  expect(groupRepositoryEvents([unknown, passed])[0].latest).toBe(unknown);
  expect(groupRepositoryEvents([failed, { ...passed, id: "equal", details: failed.details }])[0].latest).toBe(failed);
  expect(groupRepositoryEvents([passed, pipeline("retry", failed.details.occurredAt, 2)])[0].latest.id).toBe("retry");
});

test("PR transitions and review invalidations survive late events with overlapping IDs", () => {
  const change = (action: string, second: number) => {
    const event = row({ id: action, kind: "change_request", nativeId: "7", action });
    return { ...event, details: { ...event.details, occurredAt: "2026-01-01T00:00:0" + second + "Z" } };
  };
  const closed = change("closed", 1);
  const reopened = change("reopened", 2);
  const requested = change("changes_requested", 3);
  const dismissed = change("review_dismissed", 2);
  const edited = change("review_edited", 1);
  expect(groupRepositoryEvents([closed, requested, reopened, dismissed])).toEqual([
    { latest: reopened, earlier: [closed] },
    { latest: dismissed, earlier: [requested] },
  ]);
  expect(groupRepositoryEvents([requested, edited])[0].latest).toBe(edited);
  expect(groupRepositoryEvents([reopened, change("merged", 1)])[0].latest.id).toBe("merged");
});

test("pushes on the same commit stay separate by branch and tag, including legacy tagged rows", () => {
  const push = (id: string, branch: string, action: string, tag?: string) => {
    const event = row({ id, kind: "push", nativeId: "a".repeat(40), action });
    return { ...event, details: { ...event.details, branch, tag } };
  };
  const main = push("main", "main", "pushed");
  const release = push("release", "release", "created");
  const deleted = push("deleted", "release", "deleted", "release");
  const tagged = push("tagged", "release", "tagged");
  expect(groupRepositoryEvents([deleted, main, release, tagged])).toEqual([
    { latest: deleted, earlier: [tagged] },
    { latest: main, earlier: [] },
    { latest: release, earlier: [] },
  ]);
});
