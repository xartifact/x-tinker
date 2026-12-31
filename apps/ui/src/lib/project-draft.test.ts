import { expect, test } from "bun:test";
import { availableProjectId, projectDraft } from "./project-draft";

test("a name or clone URL is enough for project creation", () => {
  expect(projectDraft("  Demo App ", [])).toEqual({
    name: "Demo App",
    id: "demo-app",
    repo: { remote: "", projectPath: "" },
  });
  expect(projectDraft("研发工具", [])?.id).toMatch(/^project-[a-z0-9]+$/);
  for (const url of [
    "git@github.com:xartifact/x-tinker.git",
    "https://gitlab.example.org/demo/group/x-tinker/",
    "ssh://git@git.example.org:22/team/x-tinker.git",
  ]) {
    expect(projectDraft(url, ["x-tinker"])).toMatchObject({
      id: "x-tinker-2",
      name: "x-tinker",
      repo: { remote: url },
    });
  }
  expect(projectDraft("A".repeat(100), ["a".repeat(80)])?.id).toHaveLength(80);
});

test("never store credentials, namespace URLs or issue URLs as clone addresses", () => {
  for (const value of [
    "https://gitlab.example.org/demo",
    "https://user:token@example.com/a/b",
    "https://github.com/x/y/issues/1",
    "https://example.com/a/b?token=fake",
    "git@host:invalid",
  ]) {
    expect(projectDraft(value, [])).toBeNull();
  }
});

test("suggestions preserve manual casing and skip taken suffixes across namespaces", () => {
  expect(availableProjectId("Tool", ["tool", "Tool", "Tool-2", "Tool-4"])).toBe("Tool-3");
  const long = "x".repeat(80);
  expect(availableProjectId(long, [long, "x".repeat(78) + "-2"])).toBe("x".repeat(78) + "-3");
});
