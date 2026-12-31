import { expect, test } from "bun:test";
import { parseQueueSearch, parseRuntimeSearch, parseWorkSearch, parseRepositorySearch } from "./queue-search";

test("only recognized filters survive in queue and event links", () => {
  const mixed = { projectId: "demo", source: "runtime", status: "failed", attention: "activity", kind: "issue", search: "private" };
  expect(parseWorkSearch(mixed)).toEqual({ projectId: "demo", source: "runtime", status: "failed" });
  expect(parseRepositorySearch(mixed)).toEqual({ projectId: "demo", attention: "activity", kind: "issue" });
  expect(parseWorkSearch({ source: "unbound" })).toEqual({ source: "unbound" });
  expect(parseWorkSearch({ source: ["issue"], status: "deleted", projectId: {} })).toEqual({});
  expect(parseRepositorySearch({ attention: "all", kind: "bad" })).toEqual({});
});

test("runtime links restore group context without retaining free text", () => {
  const groupEventId = "52fd231f-27ed-4152-83ec-9f2c039ecf7f";
  expect(parseRuntimeSearch({ projectId: "demo", groupEventId, search: "secret", repairStatus: "unrecorded" }))
    .toEqual({ projectId: "demo", grouped: true, groupEventId, repairStatus: "unrecorded" });
  expect(parseRuntimeSearch({ grouped: true, groupEventId: "invalid" })).toEqual({ grouped: true });
  expect(parseRuntimeSearch({ repairStatus: ["verified"], grouped: "false", groupEventId: [groupEventId] })).toEqual({});
});

test("unbound queues drop project filters without weakening detail links", () => {
  const link = { source: "unbound", status: "received", projectId: "demo" } as const;
  expect(parseQueueSearch(link)).toEqual({ source: "unbound", status: "received", projectId: undefined });
  expect({ ...link, ...parseQueueSearch(link) }.projectId).toBeUndefined();
  expect(parseWorkSearch(link)).toEqual(link);
  expect(parseQueueSearch({ ...link, source: "issue" }).projectId).toBe("demo");
});
