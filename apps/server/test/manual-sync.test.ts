import {
  recordVerifiedWebhook,
  receiptBinding,
} from "../src/repository-events/store";
import { test, expect } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appRouter } from "../src/trpc/router";
import {
  createDb,
  repositoryEvents,
  workItems,
  repositoryWebhookReceipts,
} from "@xartifact/x-tinker-db";

test("manual snapshots reconcile issues and PRs without dispatch, receipts, stale or cross-scope imports", async () => {
  const env = process.env,
    request = globalThis.fetch;
  const root = await mkdtemp(join(tmpdir(), "sync-"));
  const db = await createDb();
  const caller = appRouter.createCaller({});
  try {
    process.env = {
      ...env,
      CONFIG_ROOT: root,
      X_TINKER_CREDENTIAL_KEY_FILE: "",
      X_TINKER_CREDENTIAL_KEY: randomBytes(32).toString("hex"),
      X_TINKER_GIT_HOSTS:
        '{"lab.example.org":"gitlab","tea.example.org":"gitea"}',
    };
    for (const [index, host] of [
      "github.com",
      "lab.example.org",
      "tea.example.org",
    ].entries()) {
      const lab = index === 1,
        tea = index === 2;
      const projectId = "demo" + index,
        path = "team/demo",
        base = "https://" + host + "/" + path;
      const at = (day: number) =>
        new Date(Date.now() - 86400000 * (5 - day)).toISOString();
      const issue = {
        id: 10,
        number: 2,
        iid: 2,
        state: lab ? "opened" : "open",
        title: "test",
        updated_at: at(1),
        [lab ? "web_url" : "html_url"]:
          base + (lab ? "/-/issues/2" : "/issues/2"),
      };
      const pr = {
        ...issue,
        id: 11,
        number: 3,
        iid: 3,
        title: "review",
        state: "closed",
        merged_at: at(1),
        pull_request: { merged: true },
        [lab ? "web_url" : "html_url"]:
          base + (lab ? "/-/merge_requests/3" : tea ? "/pulls/3" : "/pull/3"),
      };
      let next = false;
      let overflow = false;
      let fullLast = false;
      let account = 1,
        failure = false;
      globalThis.fetch = (async (url, opts) => {
        const u = new URL(String(url));
        expect(opts?.redirect).toBe("error");
        expect(u.host).toBe(index ? host : "api.github.com");
        if (u.pathname.endsWith("/user")) return Response.json({ id: account });
        if (fullLast && u.pathname.endsWith("/issues")) {
          const last = u.searchParams.get("page") === "20";
          return Response.json(last ? Array(50).fill(issue) : [], {
            headers: { "x-next-page": last ? "" : "2" },
          });
        }
        if (overflow && u.pathname.endsWith("/issues")) {
          return Response.json([issue], {
            headers: {
              "x-next-page": String(Number(u.searchParams.get("page")) + 1),
            },
          });
        }
        if (next && u.pathname.endsWith("/issues")) {
          if (u.searchParams.get("page") === "2")
            return new Response(null, { status: 429 });
          return Response.json([], {
            headers: { link: '<https://untrusted.invalid>; rel="next"' },
          });
        }
        if (u.pathname.endsWith("/issues"))
          return Response.json(lab ? [issue] : [issue, pr]);
        if (u.pathname.endsWith("/issues/2")) return Response.json(issue);
        if (u.pathname.endsWith("/merge_requests")) return Response.json([pr]);
        if (failure) return new Response(null, { status: 403 });
        return Response.json({
          id: 71,
          default_branch: "main",
          full_name: path,
          path_with_namespace: path,
        });
      }) as typeof fetch;
      await caller.projects.create({
        id: projectId,
        name: projectId,
        repo: { remote: base, projectPath: "" },
      });
      const { id } = await caller.credentials.save({
        host,
        name: projectId,
        source: { kind: "managed", token: "test-token" },
        projects: [{ projectId, path }],
        expiresAt: null,
      });
      const target = { projectId, namespaceId: "default" };
      const api = caller.repositoryEvents;
      expect((await api.syncInfo(target)).options).toHaveLength(0);
      await caller.credentials.check({ id, projectId });
      const [option] = (await api.syncInfo(target)).options;
      expect(option.id).toBe(id);
      const input = {
        ...target,
        id,
        revision: option.revision,
        binding: option.binding,
        mode: "incremental" as const,
      };
      await expect(
        api.sync({ ...input, namespaceId: "other" }),
      ).rejects.toThrow();
      next = true;
      await expect(api.sync(input)).rejects.toMatchObject({
        code: "TOO_MANY_REQUESTS",
      });
      expect((await api.syncInfo(target)).options[0].since).toBeUndefined();
      next = false;
      overflow = true;
      await expect(api.sync(input)).rejects.toMatchObject({
        code: "PAYLOAD_TOO_LARGE",
      });
      expect((await api.syncInfo(target)).options[0].since).toBeUndefined();
      overflow = false;
      fullLast = true;
      const window = await api.sync({ ...input, windowMinutes: 1440 });
      fullLast = false;
      expect(window).toMatchObject({ partial: true, added: 0 });
      expect((await api.syncInfo(target)).options[0].since).toBe(
        window.through,
      );
      next = true;
      await expect(
        api.sync({ ...input, windowMinutes: 60 }),
      ).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
      expect((await api.syncInfo(target)).options[0].since).toBe(
        window.through,
      );
      next = false;
      const part = await api.sync({ ...input, windowMinutes: 60 });
      expect(Date.parse(part.through!) - Date.parse(window.through!)).toBe(
        3600000,
      );
      await expect(
        api.sync({ ...input, mode: "issue", number: 2, windowMinutes: 60 }),
      ).rejects.toThrow();
      expect(await api.sync(input)).toMatchObject({ added: 2, skipped: 0 });
      const first = (await api.syncInfo(target)).options[0].since;
      expect(first).toBeTruthy();
      const items = () =>
        db
          .select()
          .from(workItems)
          .then((rows) => rows.filter((r) => r.projectId === projectId));
      expect((await items()).map((r) => r.status)).toEqual(["received"]);
      const range = {
        ...input,
        mode: "history" as const,
        from: "2024-01-01T00:00:00Z",
        to: at(5),
      };
      expect(await api.sync(range)).toMatchObject({ added: 0, skipped: 2 });
      issue.state = "closed";
      issue.updated_at = at(2);
      const one = { ...input, mode: "issue" as const, number: 2 };
      expect(await api.sync(one)).toMatchObject({ updated: 1 });
      expect((await items())[0].status).toBe("rejected");
      issue.state = "open";
      issue.updated_at = at(1);
      expect(await api.sync(one)).toMatchObject({ skipped: 1 });
      expect((await items())[0].status).toBe("rejected");
      issue.updated_at = at(3);
      await api.sync(one);
      expect((await items())[0].status).toBe("received");
      expect((await api.syncInfo(target)).options[0].since).toBe(first);
      // A newer webhook must win even if the manual response is delivered later.
      await db.insert(repositoryEvents).values({
        connectionId: "hook",
        deliveryId: projectId,
        projectId,
        provider: lab ? "gitlab" : tea ? "gitea" : "github",
        kind: "issue",
        details: {
          repositoryId: "71",
          repositoryName: path,
          nativeId: "10",
          number: 2,
          action: "edited",
          occurredAt: at(5),
          title: "Latest webhook",
          url: base + (lab ? "/-/issues/2" : "/issues/2"),
        },
      });
      issue.updated_at = at(4);
      issue.state = "closed";
      expect(await api.sync(one)).toMatchObject({ skipped: 1 });
      expect((await items())[0].status).toBe("received");
      // A second account can see issues hidden from the first. It needs a fresh window.
      const second = await caller.credentials.save({
        host,
        name: projectId + " extra",
        source: { kind: "managed", token: "other-token" },
        projects: [{ projectId, path }],
        expiresAt: null,
      });
      account = 2;
      await caller.credentials.check({ id: second.id, projectId });
      const both = (await api.syncInfo(target)).options;
      const extra = both.find((g) => g.id === second.id)!;
      expect(extra.since).toBeUndefined();
      expect(extra.history).toEqual([]);
      expect(extra).not.toHaveProperty("accountId");
      expect(both.find((g) => g.id === id)?.since).toBe(first);
      await expect(
        api.sync({ ...input, id: extra.id, revision: extra.revision }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      await api.sync({
        ...input,
        id: extra.id,
        revision: extra.revision,
        binding: extra.binding,
      });
      expect(
        (await api.syncInfo(target)).options.find((g) => g.id === extra.id)
          ?.history,
      ).toHaveLength(1);
      await caller.credentials.revoke({
        id: second.id,
        revision: extra.revision,
      });
      account = 2;
      await expect(api.sync(one)).rejects.toThrow();
      account = 1;
      failure = true;
      await expect(api.sync(input)).rejects.toThrow();
      expect((await api.syncInfo(target)).options[0].history).toHaveLength(8);
      failure = false;
      account = 3;
      await caller.credentials.check({ id, projectId });
      const changed = (await api.syncInfo(target)).options[0];
      expect(changed.binding).not.toBe(option.binding);
      expect(changed.history).toEqual([]);
      await expect(api.sync(input)).rejects.toMatchObject({ code: "CONFLICT" });
      const updated = await caller.credentials.save({
        id,
        revision: option.revision,
        host,
        name: projectId,
        source: { kind: "managed", token: "rotated-token" },
        projects: [{ projectId, path }],
        expiresAt: null,
      });
      await caller.credentials.check({ id, projectId });
      const rotated = (await api.syncInfo(target)).options[0];
      expect(rotated.binding).not.toBe(changed.binding);
      expect(rotated.since).toBeUndefined();
      await caller.credentials.revoke({ id, revision: updated.revision });
      await expect(api.sync(one)).rejects.toThrow();
    }
    expect(await db.select().from(repositoryWebhookReceipts)).toHaveLength(0);
    expect(
      (await db.select().from(repositoryEvents)).filter(
        (r) => r.details.action === "merged",
      ),
    ).toHaveLength(3);
    const target = { projectId: "demo0", namespaceId: "default" };
    const api = caller.repositoryEvents;
    process.env.XT_TEST_SECRET = "test";
    process.env.X_TINKER_WEBHOOK_CONNECTIONS = JSON.stringify([
      {
        id: "late",
        provider: "github",
        secretEnv: "XT_TEST_SECRET",
        repositories: [{ projectId: "demo0", repositoryId: "17" }],
      },
    ]);
    expect((await api.syncInfo(target)).publicIssue).toBeUndefined();
    await recordVerifiedWebhook({
      connectionId: "late",
      repositoryId: "17",
      deliveryId: crypto.randomUUID(),
      eventName: "push",
      binding: receiptBinding(
        "github",
        "https://github.com",
        "demo0",
        "https://github.com/team/demo",
      ),
    });
    const binding = (await api.syncInfo(target)).publicIssue!;
    expect(binding.repositoryId).toBe("17");
    const input = { ...target, binding, number: 5 };
    let hidden = true;
    globalThis.fetch = (async (url, opts) => {
      expect(opts?.redirect).toBe("error");
      expect(new Headers(opts?.headers).has("authorization")).toBe(false);
      if (String(url) === "https://api.github.com/repos/team/demo")
        return Response.json({
          id: 17,
          full_name: "team/demo",
          private: hidden,
        });
      expect(String(url)).toBe(
        "https://api.github.com/repos/team/demo/issues/5",
      );
      return Response.json({
        id: 54,
        number: 5,
        state: "open",
        title: "public",
        updated_at: new Date().toISOString(),
        html_url: "https://github.com/team/demo/issues/5",
      });
    }) as typeof fetch;
    await expect(api.syncPublicIssue(input)).rejects.toThrow();
    hidden = false;
    await expect(
      api.syncPublicIssue({
        ...input,
        binding: { ...binding, repositoryId: "18" },
      }),
    ).rejects.toThrow();
    expect(await api.syncPublicIssue(input)).toBe("added");
    expect(await api.syncPublicIssue(input)).toBe("skipped");
    expect(
      (await db.select().from(workItems))
        .filter((w) => w.repositoryId === "17")
        .map((w) => w.status),
    ).toEqual(["received"]);
  } finally {
    process.env = env;
    globalThis.fetch = request;
    await db.$client.close();
    await rm(root, { recursive: true, force: true });
  }
});
