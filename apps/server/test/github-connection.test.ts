import { expect, test } from "bun:test";
import { checkGitHub } from "../../../packages/cli/src/github-connection";

const endpoint = "https://private.invalid/api/webhooks/hidden";
const binding = {
  projectId: "demo",
  connectionId: "test",
  repositoryId: "17",
  provider: "github",
  origin: "https://github.com",
  endpoint,
  lastDeliveryId: "guid",
  lastEvent: "issues",
  verifiedAt: "2026-01-01T00:01:00.000Z",
};
const project = { id: "demo", repo: { remote: "git@github.com:team/demo.git" } };
const hook = {
  id: 123,
  updated_at: "2026-01-01T00:00:00Z",
  active: true,
  events: ["*"],
  config: { url: endpoint, content_type: "json" },
};
const receipt = {
  id: 10,
  event: "issues",
  delivered_at: "2026-01-01T00:01:00Z",
  guid: "guid",
  repository_id: 17,
  status_code: 202,
};
function reader(h = hook, d: typeof receipt | (typeof receipt)[] = receipt) {
  return async <T>(path: string, paginate = false): Promise<T> => {
    if (path === "repos/team/demo") return { id: 17, full_name: "team/demo" } as T;
    if (path === "repos/team/demo/hooks?per_page=100" && paginate) return [h] as T;
    if (path === "repos/team/demo/hooks/123/deliveries?per_page=100")
      return (Array.isArray(d) ? d : [d]) as T;
    throw Error("Unexpected API route");
  };
}

test("GitHub connection verification requires the bound endpoint, project remote and successful receipt", async () => {
  const check = (read = reader(), b = binding, p = project) =>
    checkGitHub("team/demo", "demo", [b], [p], read);
  const ok = await check();
  expect(ok.verified).toBe(true);
  const unavailable = await checkGitHub("team/demo", "demo", [{ ...binding, secretAvailable: false }], [project], reader());
  expect(unavailable.verified).toBe(false);
  const changed = await checkGitHub("team/demo", "demo", [{ ...binding, secretChanged: true }], [project], reader());
  expect(changed.verified).toBe(false);
  expect(changed.hooks[0].receivers[0]).toMatchObject({ receipt: "matched", secretChanged: true });
  expect(unavailable.hooks[0].receivers[0]).toMatchObject({ receipt: "matched", secretAvailable: false });
  expect(JSON.stringify(ok)).not.toContain(endpoint);
  expect(JSON.stringify(ok)).not.toContain("guid");
  for (const h of [
    { ...hook, active: false },
    { ...hook, config: { ...hook.config, content_type: "form" } },
    { ...hook, config: { ...hook.config, url: endpoint + "/other" } },
  ])
    expect((await check(reader(h))).verified).toBe(false);
  for (const d of [
    { ...receipt, guid: "other" },
    { ...receipt, status_code: 401 },
    { ...receipt, repository_id: 18 },
  ])
    expect((await check(reader(hook, d))).verified).toBe(false);
  for (const b of [
    { ...binding, projectId: "other" },
    { ...binding, repositoryId: "18" },
    { ...binding, origin: "https://other.invalid" },
    { ...binding, provider: "gitea" },
  ])
    expect((await check(reader(), b)).verified).toBe(false);
  expect(
    (await check(reader(), binding, { id: "demo", repo: { remote: "https://github.com/team/other" } }))
      .verified,
  ).toBe(false);
  const partial = await check(
    reader({ ...hook, events: ["issues", "pull_request", "push", "workflow_run"] }),
  );
  expect(partial.hooks[0].missingEvents).toEqual(["pull_request_review"]);
  expect(partial.verified).toBe(false);
  await expect(checkGitHub("team/..", undefined, [], [], reader())).rejects.toThrow("owner/repository");
});

test("GitHub checks reject obsolete receipts and newer failed or unmatched deliveries", async () => {
  const latest = { ...receipt, id: 11, delivered_at: "2026-01-01T00:02:00Z" };
  const check = async (rows: (typeof receipt)[], h = hook) => {
    const result = await checkGitHub("team/demo", "demo", [binding], [project], reader(h, rows));
    const state = result.hooks[0].receivers[0].receipt;
    expect(result.verified).toBe(state === "matched");
    expect(JSON.stringify(result)).not.toContain("guid");
    return state;
  };
  expect(await check([receipt], { ...hook, updated_at: latest.delivered_at })).toBe("before_update");
  expect(await check([receipt, { ...latest, status_code: 500 }])).toBe("delivery_failed");
  expect(await check([{ ...latest, guid: "other", status_code: 403 }, receipt])).toBe("delivery_failed");
  expect(await check([receipt, { ...latest, guid: "other" }])).toBe("not_confirmed");
  expect(await check([{ ...receipt, event: "push" }])).toBe("not_confirmed");
  expect(await check([{ ...receipt, delivered_at: "bad" }])).toBe("not_confirmed");
  expect(await check([{ ...receipt, status_code: 500 }, latest])).toBe("matched");
  expect(await check([receipt, { ...latest, repository_id: 18, status_code: 500 }])).toBe("matched");
  expect(await check([receipt, { ...latest, event: "workflow_run", status_code: 204 }])).toBe("matched");
  expect(await check([receipt, { ...latest, event: "ping", guid: "other", status_code: 204 }])).toBe(
    "not_confirmed",
  );
});

test("a GitHub redelivery cannot validate a receiver last seen before the hook update", async () => {
  const changed = { ...hook, updated_at: "2026-01-01T00:02:00Z" };
  const replay = { ...receipt, id: 11, delivered_at: "2026-01-01T00:03:00Z", status_code: 200 };
  for (const [verifiedAt, expected] of [
    [binding.verifiedAt, "before_update"],
    [null, "not_confirmed"],
    [undefined, "not_confirmed"],
    ["invalid", "not_confirmed"],
    [changed.updated_at, "matched"],
    [replay.delivered_at, "matched"],
  ] as const) {
    const result = await checkGitHub("team/demo", "demo", [{ ...binding, verifiedAt }], [project],
      reader(changed, [receipt, replay]));
    expect(result.hooks[0].receivers[0].receipt).toBe(expected);
    expect(result.verified).toBe(expected === "matched");
  }
});

test("legacy GitHub receiver metadata is diagnosed without trusting or exposing it", async () => {
  const { origin, lastDeliveryId, ...legacy } = binding;
  const result = await checkGitHub("team/demo", "demo", [
    legacy,
    { ...legacy, projectId: "other" },
    { ...legacy, origin: "https://enterprise.invalid" },
    { ...legacy, repositoryId: "18" },
    { ...legacy, provider: "gitea" },
  ], [project], reader());
  expect(result.legacyBindings).toEqual([{
    projectId: "demo", connectionId: "test", endpointMatches: true, missing: ["origin", "lastDeliveryId"],
  }]);
  expect(result.bindings).toBe(0);
  expect(result.verified).toBe(false);
  expect(JSON.stringify(result)).not.toContain(endpoint);
  const partial = await checkGitHub("team/demo", undefined, [{ ...legacy, origin, endpoint: null }], [project], reader());
  expect(partial.legacyBindings).toEqual([{
    projectId: "demo", connectionId: "test", endpointMatches: false, missing: ["lastDeliveryId"],
  }]);
  expect(partial.verified).toBe(false);
  const fresh = await checkGitHub("team/demo", undefined, [{ ...binding, lastDeliveryId: null }], [project], reader());
  expect(fresh.legacyBindings).toEqual([]);
  expect(fresh.hooks[0].receivers[0].receipt).toBe("not_received");
});

test("GitHub delivery summary distinguishes missing, ignored and failed PR signals from a healthy receipt", async () => {
  const prior = { ...receipt, delivered_at: "2026-01-01T00:00:30Z", guid: "private-guid" };
  const rows = [
    receipt,
    { ...prior, event: "pull_request", status_code: 500 },
    { ...prior, event: "pull_request", status_code: 200, redelivery: true },
    { ...prior, event: "pull_request_review", status_code: 204 },
    { ...prior, event: "workflow_run", status_code: null },
    { ...prior, event: "workflow_run", status_code: 202, repository_id: 18 },
    { ...prior, event: "workflow_run", status_code: 202, delivered_at: "2025-12-31T23:59:00Z" },
    { ...prior, event: "ping", status_code: 204 },
  ];
  const result = await checkGitHub("team/demo", "demo", [binding], [project], reader(hook, rows));
  expect(result.verified).toBe(true);
  const summary = result.hooks[0].deliverySummary;
  expect(summary.issues).toMatchObject({ total: 1, accepted: 1 });
  expect(summary.push.total).toBe(0);
  expect(summary.pull_request).toMatchObject({ total: 2, failed: 1, duplicate: 1, redeliveries: 1, accepted: 0 });
  expect(summary.pull_request_review).toMatchObject({ total: 1, ignored: 1, accepted: 0 });
  expect(summary.workflow_run).toMatchObject({ total: 1, noResponse: 1, accepted: 0 });
  expect(JSON.stringify(result)).not.toContain("private-guid");
  expect(JSON.stringify(result)).not.toContain(endpoint);
});

test("legacy endpoint diagnostics are read-only and never verify an old binding", async () => {
  const legacy = { ...binding, origin: undefined, lastDeliveryId: undefined };
  const result = await checkGitHub("team/demo", "demo", [legacy], [project], reader());
  expect(result.hooks[0].deliverySummary.issues.accepted).toBe(1);
  expect(result.verified).toBe(false);
  const limited = async <T>(path: string, paginate = false) => {
    if (path.includes("/deliveries")) throw Error("private diagnostic");
    return reader()<T>(path, paginate);
  };
  const restricted = await checkGitHub("team/demo", "demo", [legacy], [project], limited);
  expect(restricted.hooks[0].deliverySummary).toBeNull();
  expect(restricted.verified).toBe(false);
  expect(JSON.stringify(restricted)).not.toContain("private diagnostic");
  const other = await checkGitHub("team/demo", "demo", [], [project], reader());
  expect(other.hooks[0].deliverySummary).toBeNull();
});
