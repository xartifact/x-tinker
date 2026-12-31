import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { LocaleProvider } from "../i18n/locale";
import { RepositoryEventGroupRow } from "./repository-events";

function installWindow() {
  const storage = new Map<string, string>([["x-tinker.locale", "zh-CN"]]);
  Object.assign(globalThis, {
    window: {
      localStorage: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => storage.set(key, value),
      },
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    },
    document: { documentElement: { lang: "" } },
  });
}

describe("RepositoryEventGroupRow", () => {
  test("labels workflows from other repositories", () => {
    installWindow();
    const html = renderToStaticMarkup(createElement(LocaleProvider, null, createElement(RepositoryEventGroupRow, {
      projectName: "demo",
      group: {
        latest: {
          id: "fork", provider: "github", projectId: "demo", kind: "ci_run", needsAttention: false,
          receivedAt: "2026-11-27T14:12:00.000Z",
          details: {
            repositoryId: "17", repositoryName: "team/demo", nativeId: "801", action: "completed",
            title: "Pipeline", headRepositoryId: "42", conclusion: "failure", url: "https://lab.example.org/team/demo/-/pipelines/801",
          },
        },
        earlier: [],
      },
    })));
    expect(html).toContain("外部仓库 #42 · 仅记录");
  });

  test("identifies GitLab tag pipelines separately from branches", () => {
    installWindow();
    const html = renderToStaticMarkup(createElement(LocaleProvider, null, createElement(RepositoryEventGroupRow, {
      projectName: "demo",
      group: {
        latest: {
          id: "tag", provider: "gitlab", projectId: "demo", kind: "ci_run", needsAttention: true,
          receivedAt: "2026-11-27T14:12:00.000Z",
          details: {
            repositoryId: "17", repositoryName: "team/demo", nativeId: "801", action: "completed",
            title: "Pipeline", tag: "release", conclusion: "failure", url: "https://lab.example.org/team/demo/-/pipelines/801",
          },
        },
        earlier: [],
      },
    })));
    expect(html).toContain("Git 标签 · release");
  });

  test("shows the newest state and keeps the earlier one inside the disclosure", () => {
    installWindow();
    const html = renderToStaticMarkup(createElement(LocaleProvider, null, createElement(RepositoryEventGroupRow, {
      projectName: "x-herald",
      group: {
        latest: {
          id: "new",
          provider: "github",
          projectId: "x-herald",
          kind: "issue",
          needsAttention: false,
          receivedAt: "2026-11-27T14:12:00.000Z",
          details: {
            repositoryId: "1141805766",
            repositoryName: "xartifact/x-herald",
            nativeId: "issue-8",
            number: 8,
            action: "status_changed",
            title: "试验 x-tinker：加一个不变量测试",
            url: "https://github.com/xartifact/x-herald/issues/8",
          },
        },
        earlier: [{
          id: "old",
          provider: "github" as const,
          projectId: "x-herald",
          kind: "issue" as const,
          needsAttention: false,
          receivedAt: "2026-11-27T14:11:00.000Z",
          details: {
            repositoryId: "1141805766",
            repositoryName: "xartifact/x-herald",
            nativeId: "issue-8",
            number: 8,
            action: "opened",
            title: "试验 x-tinker：加一个不变量测试",
            url: "https://github.com/xartifact/x-herald/issues/8",
          },
        }],
      },
    })));
    const detailsAt = html.indexOf("<details");
    expect(detailsAt).toBeGreaterThan(0);
    expect(html.indexOf("状态已变更")).toBeLessThan(detailsAt);
    expect(html.slice(detailsAt)).toContain("更早 1 条状态");
    expect(html.slice(detailsAt)).toContain("已打开");
    expect(html.slice(detailsAt)).toContain('href="https://github.com/xartifact/x-herald/issues/8"');
    expect(html.slice(0, detailsAt).match(/试验 x-tinker：加一个不变量测试/g)).toHaveLength(2);
    expect(html.slice(detailsAt)).not.toContain("试验 x-tinker：加一个不变量测试");
  });
});
