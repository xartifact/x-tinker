import { test, expect } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtemp, readFile, writeFile, rm, mkdir, utimes, readdir } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { worker, execute, pruneCaches } from "../../../packages/cli/src/native-worker";

test.skipIf(!Bun.which("bwrap"))(
  "real Git and isolated CLI workflow with an offline forge and agent fixture",
  async () => {
    const env = process.env;
    const originalFetch = globalThis.fetch;
    const dir = await mkdtemp(join(tmpdir(), "worker-fixture-"));
    try {
      const upstream = join(dir, "source");
      const remote = "https://github.com/demo/tinker.git/";
      const git = (...args: string[]) =>
        execFileSync("/usr/bin/git", args, { cwd: dir, encoding: "utf8" }).trim();
      git("init", "-q", "-b", "main", "source");
      await writeFile(join(upstream, "README"), "v1");
      git("-C", upstream, "add", "README");
      git(
        "-C",
        upstream,
        "-c",
        "user.name=test",
        "-c",
        "user.email=test@example.org",
        "commit",
        "-qm",
        "initial",
      );
      const base = git("-C", upstream, "rev-parse", "HEAD");
      const tool = async (name: string, source: string) =>
        writeFile(join(dir, name), "#!/bin/sh\nset -eu\n" + source, { mode: 0o700 });
      await tool(
        "git",
        `case " $* " in
 *" fetch "*|*" ls-remote "*|*" push "*) exec /usr/bin/git -c url.${upstream}.insteadOf=${remote} "$@" ;;
 *) exec /usr/bin/git "$@" ;;
 esac`,
      );
      await tool("gh", 'if [ "$2" = create ]; then echo https://github.com/demo/tinker/pull/3; fi');
      const installAgent = () => tool(
        "codex",
        'cat >/dev/null; test ! -e /home/runner/.ssh; test -z "$' + '{GH_TOKEN:-}"; echo updated > README',
      );
      await installAgent();
      await writeFile(join(dir, "auth"), "{}");
      process.env = { ...env, PATH: dir + ":" + env.PATH, X_TINKER_CODEX_AUTH: join(dir, "auth") };
      const job = {
        id: "worker-" + randomUUID(),
        itemId: randomUUID(),
        projectId: "demo",
        remote,
        branch: "main",
        commitSha: null,
        agent: "codex" as const,
        prompt: "fixture",
        verify: null,
        issue: null,
      };
      const setPolicy = (verify: string) =>
        writeFile(
          join(dir, "projects.json"),
          JSON.stringify({
            demo: { remote, verify, agents: ["codex"], publish: true, confirmPublish: true },
          }),
        );
      const phases: string[] = [];
      const report = async (m: Record<string, unknown>) => {
        if (m.phase) phases.push(String(m.phase));
        return { settled: !m.phase, resume: m.phase === "waiting" };
      };
      for (const invalid of [
        { publish: "false" }, { confirmPublish: 0 }, { confirmPublsh: true }, { agents: "not-codex" },
        { agents: ["codex", "unknown"] }, { lfs: "false" }, { submodules: ["untrusted"] },
        { verify: "  " }, { credential: null }, { provider: "other" },
      ]) {
        await writeFile(join(dir, "projects.json"), JSON.stringify({
          demo: { remote, verify: "true", agents: ["codex"], publish: true, ...invalid },
        }));
        const result = await execute({ ...job, id: "worker-" + randomUUID() }, report, dir);
        expect(result).toMatchObject({ action: "failure", reason: "configuration" });
        expect(await Bun.file(join(dir, "worktrees", String(result.id), "README")).exists()).toBe(false);
      }
      expect(phases).toEqual([]);
      const policyFile = join(dir, "projects.json");
      const initial = { remote, agents: ["codex"], verify: "echo ran > verified", publish: true };
      for (const [phase, replacement] of [
        ["preparing", null],
        ["editing", { agents: ["pi"] }],
        ["editing", { credential: "ROTATED" }],
        ["editing", { submodules: { lib: "https://github.com/demo/lib" } }],
        ["editing", { lfs: true }],
        ["verifying", { verify: "echo changed > verified" }],
      ] as const) {
        const attempt = { ...job, id: "worker-" + randomUUID(), itemId: randomUUID() };
        const run = join(dir, "worktrees", attempt.id);
        await writeFile(policyFile, JSON.stringify({ demo: initial }));
        const outcome = await execute(attempt, async (message) => {
          if (message.phase === phase)
            await writeFile(policyFile, JSON.stringify(replacement ? { demo: { ...initial, ...replacement } } : {}));
          return report(message);
        }, dir);
        expect(outcome).toMatchObject({ action: "failure", reason: "configuration" });
        if (phase === "preparing") expect(await Bun.file(join(run, "README")).exists()).toBe(false);
        else expect(await readFile(join(run, "README"), "utf8")).toBe(phase === "editing" ? "v1" : "updated\n");
        expect(await Bun.file(join(run, "verified")).exists()).toBe(false);
        expect(git("-C", upstream, "branch", "--list", "x-tinker/fix/" + attempt.itemId)).toBe("");
      }
      phases.length = 0;
      await setPolicy("exit 1");
      // Equivalent repository paths still require the node's exact URL authorization.
      const mismatch = await execute({ ...job, id: "worker-" + randomUUID(), remote: remote.slice(0, -1) }, report, dir);
      expect(mismatch).toMatchObject({ action: "failure", reason: "configuration" });
      const wrongForge = await execute({ ...job, id: "worker-" + randomUUID(), provider: "gitlab" }, report, dir);
      expect(wrongForge).toMatchObject({ action: "failure", reason: "configuration" });
      const pinned = () => ({ ...job, id: "worker-" + randomUUID(), itemId: randomUUID(), repositoryId: "17" });
      const repository = (id: number, full_name = "demo/tinker") =>
        tool("gh", `if [ "$1" = api ]; then test "$4" = repos/demo/tinker; echo '${JSON.stringify({ id, full_name })}'; fi`);
      for (const [id, path] of [[18, "demo/tinker"], [17, "other/tinker"]] as const) {
        await repository(id, path);
        expect((await execute(pinned(), report, dir)).reason).toBe("repository_unverified");
      }
      expect(phases).not.toContain("editing");
      const issue = "https://github.com/demo/tinker/issues/17";
      const auto = {
        ...job, issue, rule: { authorId: "42", label: "auto-dev" },
        issueDigest: createHash("sha256").update(JSON.stringify(["Fix", "original"])).digest("hex"),
      };
      const live = {
        html_url: issue, state: "open", title: "Fix", body: "original", user: { id: 42 },
        labels: [{ name: "auto-dev" }],
      };
      for (const changed of [
        { state: "closed" }, { body: "updated" }, { title: "changed" }, { labels: [] },
        { user: { id: 43 } }, { html_url: issue + "0" }, { pull_request: {} },
      ]) {
        await tool("gh", `echo '${JSON.stringify({ ...live, ...changed })}'`);
        const blocked = await execute({ ...auto, id: "worker-" + randomUUID() }, report, dir);
        expect(blocked.reason).toBe("issue_unverified");
      }
      await tool("gh", "exit 1");
      expect((await execute({ ...auto, id: "worker-" + randomUUID() }, report, dir)).reason).toBe("issue_unverified");
      expect(phases).not.toContain("editing");
      await tool("gh", `test "$1" = api; test "$4" = repos/demo/tinker/issues/17; echo '${JSON.stringify(live)}'`);
      expect((await execute({ ...auto, id: "worker-" + randomUUID() }, report, dir)).reason).toBe("verify");
      await tool("gh", 'if [ "$2" = create ]; then echo https://github.com/demo/tinker/pull/3; fi');
      const failure = await execute(job, report, dir);
      expect(failure.reason).toBe("verify");
      expect(await readFile(join(dir, "worktrees", job.id, "README"), "utf8")).toBe("updated\n");
      await setPolicy("grep -q updated README");
      await repository(17);
      const replaced = pinned();
      const stopped = await execute(replaced, async (m) => {
        if (m.phase === "waiting") await repository(18);
        return report(m);
      }, dir);
      expect(stopped.reason).toBe("repository_unverified");
      expect(git("-C", upstream, "branch", "--list", "x-tinker/fix/" + replaced.itemId)).toBe("");
      await tool("gh", 'if [ "$2" = create ]; then echo https://github.com/demo/tinker/pull/3; fi');
      // A deleted base path recreated by verification looks untracked in the candidate index.
      for (const edit of ["rm README", "mv README renamed"]) {
        await tool("codex", "cat >/dev/null; " + edit + "; echo README > .gitignore");
        await setPolicy("echo restored > README; grep -q restored README");
        const deleted = { ...job, id: "worker-" + randomUUID(), itemId: randomUUID() };
        expect((await execute(deleted, report, dir)).reason).toBe("verify_changed");
        expect(git("-C", upstream, "branch", "--list", "x-tinker/fix/" + deleted.itemId)).toBe("");
        expect(await readFile(join(dir, "worktrees", deleted.id, "README"), "utf8")).toBe("restored\n");
      }
      await setPolicy("test ! -e README && test -s renamed && echo ok > report.txt");
      const pendingRename = { ...job, id: "worker-" + randomUUID(), itemId: randomUUID() };
      const restoredAtApproval = await execute(pendingRename, async (m) => {
        if (m.phase === "waiting") await writeFile(join(dir, "worktrees", pendingRename.id, "README"), "restored");
        return report(m);
      }, dir);
      expect(restoredAtApproval.reason).toBe("verify_changed");
      expect(git("-C", upstream, "branch", "--list", "x-tinker/fix/" + pendingRename.itemId)).toBe("");
      const renamed = { ...job, id: "worker-" + randomUUID(), itemId: randomUUID() };
      expect((await execute(renamed, report, dir)).action).toBe("success");
      expect(git("-C", upstream, "ls-tree", "--name-only", "x-tinker/fix/" + renamed.itemId))
        .toBe(".gitignore\nrenamed");
      expect((await readdir(dir)).filter((name) => name.startsWith("verify-index-"))).toEqual([]);
      await installAgent();
      // A passing command that rewrites a candidate file verified different content.
      for (const verify of ["echo formatted > README", "rm README", "chmod +x README"]) {
        await setPolicy(verify);
        const candidate = { ...job, id: "worker-" + randomUUID(), itemId: randomUUID() };
        phases.length = 0;
        const changed = await execute(candidate, report, dir);
        expect(changed.reason).toBe("verify_changed");
        expect(phases).not.toContain("waiting");
        expect(phases).not.toContain("publishing");
        expect(git("-C", upstream, "branch", "--list", "x-tinker/fix/" + candidate.itemId)).toBe("");
      }
      await setPolicy("grep -q updated README && test ! -f /home/runner/.codex/auth.json && echo passed > report.txt");
      const waiting = { ...job, id: "worker-" + randomUUID(), itemId: randomUUID() };
      const changedAtApproval = await execute(waiting, async (m) => {
        if (m.phase === "waiting") await writeFile(join(dir, "worktrees", waiting.id, "README"), "changed while waiting");
        return report(m);
      }, dir);
      expect(changedAtApproval.reason).toBe("verify_changed");
      expect(git("-C", upstream, "branch", "--list", "x-tinker/fix/" + waiting.itemId)).toBe("");
      const liveFile = join(dir, "live-issue.json");
      await writeFile(liveFile, JSON.stringify(live));
      await tool("gh", `if [ "$1" = api ]; then cat "${liveFile}"; elif [ "$2" = create ]; then echo https://github.com/demo/tinker/pull/3; fi`);
      const pending = { ...auto, itemId: randomUUID(), id: "worker-" + randomUUID() };
      const withdrawn = await execute(pending, async (m) => {
        if (m.phase === "waiting") await writeFile(liveFile, JSON.stringify({ ...live, labels: [] }));
        return report(m);
      }, dir);
      expect(withdrawn.reason).toBe("issue_unverified");
      expect(git("-C", upstream, "branch", "--list", "x-tinker/fix/" + pending.itemId)).toBe("");
      expect(await readFile(join(dir, "worktrees", pending.id, "README"), "utf8")).toBe("updated\n");
      await writeFile(liveFile, JSON.stringify(live));
      const allowed = await execute({ ...auto, itemId: randomUUID(), id: "worker-" + randomUUID() }, report, dir);
      expect(allowed.action).toBe("success");
      const result = await execute({ ...job, id: "worker-" + randomUUID() }, report, dir);
      expect(result.action).toBe("success");
      expect(git("-C", upstream, "ls-tree", "--name-only", "x-tinker/fix/" + job.itemId, "report.txt")).toBe("");
      expect(phases).toContain("publishing");
      expect(phases).toContain("waiting");
      expect(git("-C", upstream, "rev-parse", "x-tinker/fix/" + job.itemId + "^")).toBe(base);
      expect(await readFile(join(upstream, "README"), "utf8")).toBe("v1");
      await setPolicy("grep -q updated README");
      const invalidResume = { ...job, id: "worker-" + randomUUID(), itemId: randomUUID() };
      const interrupted = await execute(invalidResume, async (message) =>
        message.phase === "waiting" ? { resume: "false" as unknown as boolean } : report(message), dir);
      expect(interrupted).toMatchObject({ action: "failure", reason: "interrupted" });
      expect(git("-C", upstream, "branch", "--list", "x-tinker/fix/" + invalidResume.itemId)).toBe("");
      for (const extra of ["notes.txt", "README", "ignored.tmp", null]) {
        const attempt = { ...job, id: "worker-" + randomUUID(), itemId: randomUUID() };
        const run = join(dir, "worktrees", attempt.id);
        const published = await execute(attempt, async (m) => {
          if (extra === "notes.txt" && m.phase === "waiting")
            await writeFile(join(run, extra), "unpublished");
          if (extra === "README" && m.action === "success")
            await writeFile(join(run, extra), "unpublished");
          if (extra === "ignored.tmp" && m.action === "success") {
            const common = git("-C", run, "rev-parse", "--path-format=absolute", "--git-common-dir");
            await writeFile(join(common, "info", "exclude"), "ignored.tmp\n");
            await writeFile(join(run, extra), "unpublished");
          }
          return report(m);
        }, dir);
        expect(published.action).toBe("success");
        expect(git("-C", upstream, "show", published.commitSha + ":README")).toBe("updated");
        if (extra) expect(await readFile(join(run, extra), "utf8")).toBe("unpublished");
        else expect(await readdir(join(dir, "worktrees"))).not.toContain(attempt.id);
      }
      // Lose the first receipt after publishing. A later ack must only remove
      // the original unchanged checkout, without another claim or publish.
      process.env.X_TINKER_WORKER_DIR = dir;
      await writeFile(join(dir, "identity.json"), JSON.stringify({ server: "http://127.0.0.1:32145", id: "node", secret: "fake" }));
      for (const change of ["clean", "ignored", "head", "linked"]) {
        const attempt = { ...job, id: "worker-" + randomUUID(), itemId: randomUUID() };
        const run = join(dir, "worktrees", attempt.id);
        await expect(execute(attempt, async (message) =>
          message.action === "success" ? {} : report(message), dir)).rejects.toThrow("not acknowledged");
        const record = await Bun.file(join(dir, "result.json")).json();
        expect(record).toMatchObject({ id: attempt.id, action: "success" });
        expect(await readFile(join(run, "README"), "utf8")).toBe("updated\n");
        if (change === "ignored") await writeFile(join(run, "ignored.tmp"), "keep");
        if (change === "head") git("-C", run, "update-ref", "HEAD", record.commitSha);
        if (change === "linked") {
          const { rename, symlink } = await import("node:fs/promises");
          await rename(run, run + "-moved");
          await symlink(run + "-moved", run);
        }
        const actions: string[] = [];
        globalThis.fetch = (async (_url, init) => {
          actions.push(JSON.parse(String(init?.body)).action);
          return Response.json(actions.at(-1) === "heartbeat" ? { ok: true } : { settled: true });
        }) as typeof fetch;
        expect(await worker(["start", "--once"])).toEqual(record);
        expect(actions).toEqual(["heartbeat", "success", "heartbeat"]);
        expect(await Bun.file(join(dir, "result.json")).exists()).toBe(false);
        expect(await Bun.file(join(run, "README")).exists()).toBe(change !== "clean");
        if (change === "ignored") expect(await readFile(join(run, "ignored.tmp"), "utf8")).toBe("keep");
        if (change === "linked") expect(git("-C", run, "rev-parse", "HEAD")).toBe(base);
      }
      globalThis.fetch = originalFetch;
      const githubItem = randomUUID();
      const githubBranch = "x-tinker/fix/" + githubItem;
      await tool(
        "gh",
        `if [ "$2" = create ]; then echo create >>${dir}/creates; exit 1; fi
if /usr/bin/git -C "${upstream}" show-ref --verify --quiet refs/heads/${githubBranch}; then
sha=$(/usr/bin/git -C "${upstream}" rev-parse ${githubBranch})
echo '[{"url":"https://github.com/demo/tinker/pull/7","state":"OPEN","isDraft":true,"isCrossRepository":false,"headRefName":"${githubBranch}","baseRefName":"main","headRefOid":"'"$sha"'","title":"x-tinker: ${githubItem}","body":"Closes https://github.com/demo/tinker/issues/1"}]'
fi`,
      );
      const restored = await execute(
        { ...job, id: "worker-" + randomUUID(), itemId: githubItem, issue: "https://github.com/demo/tinker/issues/1" },
        report,
        dir,
      );
      expect(restored).toMatchObject({ action: "success", prUrl: "https://github.com/demo/tinker/pull/7" });
      expect(await readFile(join(dir, "creates"), "utf8")).toBe("create\n");
      const livePolicy = { remote, agents: ["codex"], publish: true, verify: "grep -q updated README" };
      for (const change of [
        { publish: false },
        { publish: "false" },
        { agents: "codex" },
        { credential: "OTHER" },
        { provider: "gitea" },
        { confirmPublish: true },
      ]) {
        const save = async (delta: object) =>
          writeFile(join(dir, "projects.json"), JSON.stringify({ demo: { ...livePolicy, ...delta } }));
        await save({});
        const itemId = randomUUID();
        const denied = await execute(
          { ...job, itemId, id: "worker-" + randomUUID() },
          async (m) => {
            if (m.phase === "publishing") await save(change);
            return report(m);
          },
          dir,
        );
        expect(denied).toMatchObject({ action: "failure", reason: "configuration" });
        expect(git("-C", upstream, "branch", "--list", "x-tinker/fix/" + itemId)).toBe("");
      }
      await setPolicy("grep -q updated README");
      const reviewBranch = "x-tinker/fix/" + randomUUID();
      const reviewUrl = "https://github.com/demo/tinker/pull/81";
      git("-C", upstream, "branch", reviewBranch, base);
      const reviewJob = () => ({
        ...job,
        id: "worker-" + randomUUID(),
        itemId: randomUUID(),
        commitSha: base,
        reviewUrl,
        review: { id: "144", bodyDigest: createHash("sha256").update("Improve coverage").digest("hex") },
        branch: reviewBranch,
      });
      const currentReview = {
        id: 144,
        state: "CHANGES_REQUESTED",
        commit_id: base,
        body: "Improve coverage",
      };
      const reviewInfo = async (cross: boolean, changes = {}) =>
        tool(
          "gh",
          `if [ "$1" = api ]; then
  test "$4" = repos/demo/tinker/pulls/81/reviews/144
  echo '${JSON.stringify({ ...currentReview, ...changes })}'
  exit 0
fi
test "$2" = view
test "$3" = 81
sha=$(/usr/bin/git -C "${upstream}" rev-parse "${reviewBranch}")
echo '{"url":"${reviewUrl}","state":"OPEN","isCrossRepository":${cross},"headRefName":"${reviewBranch}","headRefOid":"'"$sha"'"}'`,
        );
      phases.length = 0;
      await tool("gh", "exit 1");
      expect((await execute(reviewJob(), report, dir)).reason).toBe("review_unverified");
      await reviewInfo(true);
      expect((await execute(reviewJob(), report, dir)).reason).toBe("review_unverified");
      expect(git("-C", upstream, "rev-parse", reviewBranch)).toBe(base);
      for (const changes of [
        { state: "DISMISSED" },
        { body: "Edited" },
        { id: 145 },
        { commit_id: "a".repeat(40) },
      ]) {
        await reviewInfo(false, changes);
        expect((await execute(reviewJob(), report, dir)).reason).toBe("review_unverified");
        expect(git("-C", upstream, "rev-parse", reviewBranch)).toBe(base);
      }
      expect((await execute({ ...reviewJob(), review: undefined }, report, dir)).reason).toBe("review_unverified");
      expect(phases).not.toContain("editing");
      await reviewInfo(false);
      const changedDuringWait = await execute(reviewJob(), async (m) => {
        if (m.phase === "waiting") await reviewInfo(false, { state: "DISMISSED" });
        return report(m);
      }, dir);
      expect(phases).toContain("editing");
      expect(changedDuringWait.reason).toBe("review_unverified");
      expect(git("-C", upstream, "rev-parse", reviewBranch)).toBe(base);
      // A branch removed after gh returned the expected head must not be recreated.
      await reviewInfo(false);
      await tool(
        "git",
        `case " $* " in
 *" push "*) /usr/bin/git -C "${upstream}" branch -D "${reviewBranch}"; exec /usr/bin/git -c url.${upstream}.insteadOf=${remote} "$@" ;;
 *" fetch "*|*" ls-remote "*) exec /usr/bin/git -c url.${upstream}.insteadOf=${remote} "$@" ;;
 *) exec /usr/bin/git "$@" ;;
 esac`,
      );
      expect((await execute(reviewJob(), report, dir)).reason).toBe("publish");
      expect(git("-C", upstream, "branch", "--list", reviewBranch)).toBe("");
      git("-C", upstream, "branch", reviewBranch, base);
      await tool(
        "git",
        `case " $* " in
 *" push "*) /usr/bin/git -c url.${upstream}.insteadOf=${remote} "$@"; echo push >>${dir}/push-count; exit 1 ;;
 *" fetch "*|*" ls-remote "*) exec /usr/bin/git -c url.${upstream}.insteadOf=${remote} "$@" ;;
 *) exec /usr/bin/git "$@" ;;
 esac`,
      );
      const recovered = await execute(reviewJob(), report, dir);
      expect(recovered).toMatchObject({
        action: "success",
        prUrl: reviewUrl,
        commitSha: git("-C", upstream, "rev-parse", reviewBranch),
      });
      expect(git("-C", upstream, "rev-parse", reviewBranch + "^")).toBe(base);
      expect(await readFile(join(dir, "push-count"), "utf8")).toBe("push\n");
      // Simulate a lost Git acknowledgement independently of the forge response.
      for (const scenario of ["exact", "absent", "moved", "existing", "cancel", "revoked", "interrupted"]) {
        const itemId = randomUUID();
        const branch = "x-tinker/fix/" + itemId;
        const count = join(dir, itemId + ".log");
        await setPolicy("grep -q updated README");
        await tool(
          "git",
          `case " $* " in
 *" push "*)
   echo push >>"${count}"
   [ "${scenario}" != absent ] || exit 1
   /usr/bin/git -c url.${upstream}.insteadOf=${remote} "$@"
   if [ "${scenario}" = moved ]; then /usr/bin/git -C "${upstream}" branch -f "${branch}" "${base}"; fi
   exit 1 ;;
 *" fetch "*|*" ls-remote "*) exec /usr/bin/git -c url.${upstream}.insteadOf=${remote} "$@" ;;
 *) exec /usr/bin/git "$@" ;;
 esac`,
        );
        await tool(
          "gh",
          `if [ "$2" = create ]; then echo create >>"${count}"; echo https://github.com/demo/tinker/pull/83; exit 0; fi
if [ "${scenario}" = existing ] && [ -f "${count}" ]; then
  sha=$(/usr/bin/git -C "${upstream}" rev-parse "${branch}")
  echo '[{"url":"https://github.com/demo/tinker/pull/84","state":"OPEN","isDraft":true,"isCrossRepository":false,"headRefName":"${branch}","baseRefName":"main","headRefOid":"'"$sha"'","title":"x-tinker: ${itemId}"}]'
fi`,
        );
        let publishing = 0;
        const attempt = execute(
          { ...job, itemId, id: "worker-" + randomUUID() },
          async (m) => {
            if (m.phase === "publishing" && ++publishing === 2) {
              if (scenario === "interrupted") throw Error("Progress acknowledgement lost");
              if (scenario === "cancel") return { cancel: true };
              if (scenario === "revoked") await writeFile(join(dir, "projects.json"), "{}");
            }
            return report(m);
          },
          dir,
        );
        if (scenario === "interrupted") {
          await expect(attempt).rejects.toThrow("journal retained");
          expect(await readFile(count, "utf8")).toBe("push\n");
          const path = join(dir, "publication.json");
          expect(await Bun.file(path).json()).toMatchObject({ itemId, commitSha: git("-C", upstream, "rev-parse", branch) });
          expect(await Bun.file(join(dir, "result.json")).exists()).toBe(false);
          await rm(path);
          continue;
        }
        const outcome = await attempt;
        expect(await readFile(count, "utf8")).toBe(scenario === "exact" ? "push\ncreate\n" : "push\n");
        if (scenario === "exact" || scenario === "existing") {
          expect(outcome).toMatchObject({
            action: "success",
            commitSha: git("-C", upstream, "rev-parse", branch),
            prUrl: "https://github.com/demo/tinker/pull/" + (scenario === "exact" ? 83 : 84),
          });
        } else {
          expect(outcome).toMatchObject({
            action: "failure",
            reason:
              scenario === "cancel" ? "cancelled" : scenario === "revoked" ? "configuration" : "publish",
          });
        }
      }
      const tea = "https://tea.example.org/demo/tinker.git";
      const teaItem = randomUUID();
      const teaBranch = "x-tinker/fix/" + teaItem;
      await tool(
        "git",
        `case " $* " in
 *" push "*) echo push >>"${dir}/tea-push"; exit 1 ;;
 *" fetch "*|*" ls-remote "*) exec /usr/bin/git -c url.${upstream}.insteadOf=${tea} "$@" ;;
 *) exec /usr/bin/git "$@" ;;
 esac`,
      );
      process.env.X_TINKER_GIT_TEAM_HOST = "tea.example.org";
      process.env.X_TINKER_GIT_TEAM_TOKEN = "mock-secret";
      await writeFile(
        join(dir, "projects.json"),
        JSON.stringify({
          demo: { ...livePolicy, provider: "gitea", credential: "TEAM", remote: tea },
        }),
      );
      const pages: string[] = [];
      globalThis.fetch = (async (url, options) => {
        pages.push(String(url));
        if (options?.method !== "GET" || options.redirect !== "error")
          return new Response(null, { status: 403 });
        return pages.length === 1
          ? Response.json([{ head: { ref: "unrelated" } }], {
              headers: { Link: '<https://other.invalid/pulls?page=2>; rel="next"' },
            })
          : Response.json([{ head: { ref: teaBranch } }]);
      }) as typeof fetch;
      const prior = await execute(
        { ...job, id: "worker-" + randomUUID(), itemId: teaItem, remote: tea },
        report,
        dir,
      );
      expect(prior).toMatchObject({ action: "failure", reason: "publish" });
      const endpoint = "https://tea.example.org/api/v1/repos/demo/tinker/pulls?state=all&limit=50";
      expect(pages).toEqual([endpoint, endpoint + "&page=2"]);
      expect(await Bun.file(join(dir, "tea-push")).exists()).toBe(false);
      const lab = "https://lab.example.org/group/demo/tinker.git";
      await tool(
        "git",
        `case " $* " in
 *" fetch "*|*" ls-remote "*|*" push "*) exec /usr/bin/git -c url.${upstream}.insteadOf=${lab} "$@" ;;
 *) exec /usr/bin/git "$@" ;;
 esac`,
      );
      const calls: { url: string; headers: Headers; body?: string }[] = [];
      globalThis.fetch = (async (url, options) => {
        calls.push({
          url: String(url),
          headers: new Headers(options?.headers),
          body: options?.body as string | undefined,
        });
        if (calls.length === 2 && options?.body)
          return Response.json({ message: { source_branch: ["does not exist"] } }, { status: 400 });
        return Response.json(
          options?.body ? { web_url: "https://lab.example.org/group/demo/tinker/-/merge_requests/8" } : [],
        );
      }) as typeof fetch;
      process.env.X_TINKER_GIT_TEAM_HOST = "lab.example.org";
      process.env.X_TINKER_GIT_TEAM_TOKEN = "mock-secret";
      for (const agent of ["pi", "omp", "grok"] as const) {
        await tool(
          agent,
          `test "$1" = "${agent === "grok" ? "--single" : "--print"}"; cat >/dev/null; test -z "\${X_TINKER_GIT_TEAM_TOKEN:-}"; echo updated > README`,
        );
        process.env["X_TINKER_" + agent.toUpperCase() + "_AUTH"] = join(dir, "auth");
        await writeFile(
          join(dir, "projects.json"),
          JSON.stringify({
            demo: {
              provider: "gitlab",
              credential: "TEAM",
              remote: lab,
              verify: "grep -q updated README",
              agents: [agent],
              publish: true,
            },
          }),
        );
        const itemId = randomUUID();
        const result = await execute(
          { ...job, agent, remote: lab, id: "worker-" + randomUUID(), itemId },
          report,
          dir,
        );
        expect(result.action).toBe("success");
        expect(calls.at(-1)?.url).toBe(
          "https://lab.example.org/api/v4/projects/group%2Fdemo%2Ftinker/merge_requests",
        );
        expect(calls.at(-1)?.headers.get("PRIVATE-TOKEN")).toBe("mock-secret");
        expect(JSON.parse(calls.at(-1)!.body!)).toMatchObject({
          source_branch: "x-tinker/fix/" + itemId,
          target_branch: "main",
          title: "Draft: x-tinker: " + itemId,
        });
      }
      expect(calls.length).toBe(8);
      expect(calls[2].body).toBeUndefined();
      expect(calls[3].body).toBe(calls[1].body);
      const commit = (file: string) => {
        git("-C", upstream, "add", file);
        git(
          "-C",
          upstream,
          "-c",
          "user.name=test",
          "-c",
          "user.email=test@example.org",
          "commit",
          "-qm",
          "additional sources",
        );
      };
      const next = () =>
        execute(
          { ...job, agent: "grok", remote: lab, issue: "https://lab.example.org/group/demo/tinker/-/issues/1", id: "worker-" + randomUUID(), itemId: randomUUID() },
          report,
          dir,
        );
      const previousTimeout = process.env.X_TINKER_JOB_TIMEOUT_MS;
      try {
        process.env.X_TINKER_JOB_TIMEOUT_MS = "1";
        const beforePublish = await execute(
          { ...job, agent: "grok", remote: lab, id: "worker-" + randomUUID(), itemId: randomUUID() },
          async (message) => {
            if (message.phase) await Bun.sleep(20);
            return report(message);
          },
          dir,
          randomUUID(),
        );
        expect(beforePublish).toMatchObject({ action: "failure", reason: "timeout" });
        expect(await Bun.file(join(dir, "publication.json")).exists()).toBe(false);
      } finally {
        if (previousTimeout === undefined) delete process.env.X_TINKER_JOB_TIMEOUT_MS;
        else process.env.X_TINKER_JOB_TIMEOUT_MS = previousTimeout;
      }
      for (const scenario of ["exact", "wrong-issue", "missing-issue", "fork", "changed", "multiple", "wrong-url", "missing", "outage", "rate-limit", "invalid-list", "timeout", "timeout-missing"]) {
        const timedOut = scenario.startsWith("timeout");
        const missing = scenario === "timeout-missing";
        let posts = 0;
        let draft: { title: string; source_branch: string; target_branch: string } | undefined;
        let outage = ["outage", "rate-limit", "invalid-list"].includes(scenario);
        const actions: string[] = [];
        globalThis.fetch = (async (url, opts) => {
          if (String(url).startsWith("http://127.0.0.1:32145/")) {
            const { action } = JSON.parse(String(opts?.body));
            actions.push(action);
            return Response.json(action === "heartbeat" ? { ok: true } : action === "progress" ? { cancel: false } : { settled: action === "success" || action === "failure" });
          }
          if (opts?.body) {
            posts++;
            draft = JSON.parse(String(opts.body));
            if (timedOut && !opts.signal?.aborted)
              await new Promise<void>((resolve) => opts.signal!.addEventListener("abort", () => resolve(), { once: true }));
            throw Error("lost reply");
          }
          if (!draft || missing || scenario === "missing") return Response.json([]);
          if (outage && scenario === "invalid-list") return Response.json({ message: "unavailable" });
          if (outage && scenario === "rate-limit")
            return new Response(null, { status: 429, headers: { "Retry-After": "60" } });
          if (outage) return new Response(null, { status: 503 });
          const candidate = {
            ...draft,
            ...(scenario === "wrong-issue" && { description: "Closes https://lab.example.org/group/demo/tinker/-/issues/10" }),
            ...(scenario === "missing-issue" && { description: null }),
            web_url:
              scenario === "wrong-url"
                ? "https://other.invalid/org/demo/-/merge_requests/1"
                : "https://lab.example.org/group/demo/tinker/-/merge_requests/9",
            state: "opened",
            draft: true,
            source_project_id: scenario === "fork" ? 2 : 1,
            target_project_id: 1,
            sha: scenario === "changed" ? base : git("-C", upstream, "rev-parse", draft.source_branch),
          };
          return Response.json(scenario === "multiple" ? [candidate, candidate] : [candidate]);
        }) as typeof fetch;
        if (outage || timedOut) {
          const previous = process.env.X_TINKER_JOB_TIMEOUT_MS;
          if (timedOut) process.env.X_TINKER_JOB_TIMEOUT_MS = "2000";
          try {
            await expect(next()).rejects.toThrow("journal retained");
          } finally {
            if (previous === undefined) delete process.env.X_TINKER_JOB_TIMEOUT_MS;
            else process.env.X_TINKER_JOB_TIMEOUT_MS = previous;
          }
          const journal = Bun.file(join(dir, "publication.json"));
          expect(await journal.exists()).toBe(true);
          expect((await journal.json()).recoveryReason).toBe(timedOut ? "timeout" : undefined);
          const recoveredId = (await journal.json()).id;
          expect(await Bun.file(join(dir, "worktrees", recoveredId, "README")).exists()).toBe(true);
          expect((await journal.json()).issueBodyDigest).toMatch(/^[0-9a-f]{64}$/);
          expect(await journal.text()).not.toContain("/issues/1");
          expect(await Bun.file(join(dir, "result.json")).exists()).toBe(false);
          outage = false;
          process.env.X_TINKER_WORKER_DIR = dir;
          await writeFile(
            join(dir, "identity.json"),
            JSON.stringify({ server: "http://127.0.0.1:32145", secret: "fake", id: "node" }),
          );
          if (scenario === "rate-limit") {
            const saved = await journal.json();
            expect(saved.retryAt).toBeGreaterThan(Date.now() + 50000);
            await expect(worker(["start", "--once"])).rejects.toThrow("deferred until");
            expect(await journal.json()).toEqual(saved);
            expect(actions.splice(0)).toEqual(["heartbeat", "progress"]);
            await writeFile(join(dir, "publication.json"), JSON.stringify({ ...saved, retryAt: Date.now() - 1 }));
          }
          const recovered = await worker(["start", "--once"]);
          expect(recovered).toMatchObject(missing
            ? { action: "failure", reason: "timeout" }
            : { action: "success", prUrl: "https://lab.example.org/group/demo/tinker/-/merge_requests/9" });
          expect(posts).toBe(1);
          expect(actions).toEqual(["heartbeat", "progress", missing ? "failure" : "success", "heartbeat"]);
          expect((await readdir(join(dir, "worktrees"))).includes(recoveredId)).toBe(missing);
          expect(await Bun.file(join(dir, "publication.json")).exists()).toBe(false);
          continue;
        }
        const outcome = await next();
        expect(posts).toBe(1);
        if (scenario === "exact")
          expect(outcome).toMatchObject({
            action: "success",
            prUrl: "https://lab.example.org/group/demo/tinker/-/merge_requests/9",
          });
        else {
          expect(outcome).toMatchObject({ action: "failure", reason: "publish" });
          expect(await readFile(join(dir, "worktrees", String(outcome.id), "README"), "utf8")).toBe(
            "updated\n",
          );
        }
      }
      await writeFile(join(upstream, ".gitattributes"), "*.bin filter=lfs diff=lfs merge=lfs -text\n");
      commit(".gitattributes");
      expect((await next()).reason).toBe("checkout");
      await writeFile(join(upstream, ".gitattributes"), "");
      commit(".gitattributes");
      await writeFile(
        join(upstream, ".gitmodules"),
        '[submodule "private"]\npath = dep\nurl = https://other.example.org/org/dep.git\n',
      );
      commit(".gitmodules");
      expect((await next()).reason).toBe("checkout");
      expect(calls.length).toBe(8);
      expect(calls[2].body).toBeUndefined();
      expect(calls[3].body).toBe(calls[1].body);
    } finally {
      globalThis.fetch = originalFetch;
      process.env = env;
      await rm(dir, { recursive: true, force: true });
    }
  },
  30000,
);

test("cache cleanup needs explicit apply and skips worktrees", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tinker-prune-"));
  try {
    const key = "1".repeat(64) + ".git";
    const target = join(dir, "repos", key);
    await mkdir(target, { recursive: true });
    execFileSync("git", ["init", "-q", "--bare", target]);
    await writeFile(join(target, "FETCH_HEAD"), "");
    await utimes(join(target, "FETCH_HEAD"), 1, 1);
    expect(await pruneCaches(dir, 1, false)).toEqual([key]);
    await mkdir(join(target, "worktrees", "active"), { recursive: true });
    expect(await pruneCaches(dir, 1, true)).toEqual([]);
    await rm(join(target, "worktrees", "active"), { recursive: true });
    expect(await pruneCaches(dir, 1, true)).toEqual([key]);
    expect(await pruneCaches(dir, 1, false)).toEqual([]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test.skipIf(!Bun.which("bwrap"))(
  "Agent readiness depends on a verified local model and profile",
  async () => {
    const env = process.env;
    const dir = await mkdtemp(join(tmpdir(), "worker-check-"));
    try {
      const cfg = join(dir, "model");
      await writeFile(cfg, "local");
      await writeFile(
        join(dir, "grok"),
        `#!/bin/sh
set -eu
if [ "$1" = --version ]; then exit 0; fi
test "$1 $2 $3 $4 $5 $6 $7" = "--model sample --single --allow Edit --allow Write"
test "$(cat /home/runner/.grok/config.toml)" = local
test ! -e /home/runner/.grok/auth.json
cat >/dev/null
echo two >example.txt`,
        { mode: 0o700 },
      );
      process.env = {
        ...env,
        PATH: dir + ":/usr/bin",
        X_TINKER_WORKER_DIR: dir,
        X_TINKER_GROK_CONFIG: cfg,
        X_TINKER_GROK_MODEL: "sample",
        X_TINKER_GROK_ENABLED: "1",
      };
      delete process.env.X_TINKER_GROK_AUTH;
      expect(await worker(["probe"])).toMatchObject({ agents: [] });
      expect(await worker(["verify-agent", "grok"])).toEqual({ agent: "grok", verified: true });
      expect(await worker(["probe"])).toMatchObject({ agents: ["grok"] });
      await writeFile(cfg, "expired");
      expect(await worker(["probe"])).toMatchObject({ agents: [] });
      await expect(worker(["verify-agent", "grok"])).rejects.toThrow();
    } finally {
      process.env = env;
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test.skipIf(!Bun.which("flock"))(
  "restart verifies a pending draft read-only and preserves unacknowledged results",
  async () => {
    const env = process.env,
      originalFetch = globalThis.fetch;
    const dir = await mkdtemp(join(tmpdir(), "worker-recovery-"));
    try {
      const remote = "https://git.example.org/group/demo.git",
        id = "worker-" + randomUUID(),
        itemId = randomUUID(),
        commitSha = "c".repeat(40);
      const publication = {
        id,
        itemId,
        projectId: "demo",
        agent: "pi",
        remote,
        branch: "main",
        provider: "gitlab",
        commitSha,
      };
      const policy = {
        remote,
        agents: ["pi"],
        provider: "gitlab",
        credential: "TEST",
        verify: "true",
        publish: true,
      };
      const write = (name: string, data: unknown) => writeFile(join(dir, name), JSON.stringify(data));
      await write("projects.json", { demo: policy });
      await write("identity.json", { server: "http://127.0.0.1:32145", secret: "fake", id: "node" });
      await write("publication.json", publication);
      await write("worker.lock", 2147483646);
      await writeFile(
        join(dir, "git"),
        `#!/bin/sh
case " $* " in
 *" ls-remote "*) printf '%s\\trefs/heads/x-tinker/fix/%s\\n' '${commitSha}' '${itemId}' ;;
 *) exit 1 ;;
esac`,
        { mode: 0o700 },
      );
      process.env = {
        ...env,
        X_TINKER_WORKER_DIR: dir,
        PATH: dir + ":/usr/bin",
        X_TINKER_GIT_TEST_HOST: "git.example.org",
        X_TINKER_GIT_TEST_TOKEN: "fake",
      };
      const retryDate = new Date(Date.now() + 120000).toUTCString();
      let malformedProgress: object | undefined;
      let storedReceipt: object | undefined;
      let conflict = false;
      let ack = false,
        unavailable = 503,
        cancel = false,
        queries = 0;
      const calls: string[] = [];
      globalThis.fetch = (async (input, init) => {
        if (String(input).startsWith("https://git.example.org/")) {
          queries++;
          if (init?.method && init.method !== "GET") throw Error("unexpected write");
          if (unavailable > 0) return new Response(null, {
            status: unavailable,
            headers: { "Retry-After": unavailable === 503 ? retryDate : "invalid" },
          });
          if (String(input) === "https://git.example.org/api/v4/projects/group%2Fdemo") {
            return Response.json({ id: 2, path_with_namespace: "group/demo" });
          }
          return Response.json([
            {
              title: "Draft: x-tinker: " + itemId,
              web_url: "https://git.example.org/group/demo/-/merge_requests/1",
              source_project_id: 2,
              target_project_id: 2,
              state: "opened",
              draft: true,
              sha: commitSha,
              source_branch: "x-tinker/fix/" + itemId,
              target_branch: "main",
            },
          ]);
        }
        const body = JSON.parse(String(init?.body));
        calls.push(body.action);
        if (body.action === "heartbeat") return Response.json({ ok: true });
        if (malformedProgress && body.action === "progress") return Response.json(malformedProgress);
        if (storedReceipt && body.action === "progress") {
          expect(body.recoverySha).toBe(commitSha);
          return Response.json({ settled: true, ...storedReceipt });
        }
        if (conflict && body.action === "success") return new Response(null, { status: 409 });
        return Response.json({ cancel, settled: ack && body.action !== "progress" });
      }) as typeof fetch;
      const readRecord = async (name: string) => JSON.parse(await readFile(join(dir, name), "utf8"));
      const journal = Bun.file(join(dir, "publication.json"));
      expect(await worker(["recovery"])).toEqual({ status: "publication_pending", attempts: 0 });
      for (const delta of [
        { remote: undefined }, { projectId: "" }, { commitSha: "bad" },
        { provider: "unknown" }, { retryAt: "tomorrow" }, { recoveryAttempts: -1 },
        { recoveryAttempts: 4 }, { reviewUrl: "https://other.example.org/secret" },
      ]) {
        const invalid = { ...publication, ...delta };
        await write("publication.json", invalid);
        expect(await worker(["recovery"])).toEqual({ status: "invalid", record: "publication" });
        await expect(worker(["start", "--once"])).rejects.toThrow("Invalid publication record");
        expect(calls.splice(0)).toEqual(["heartbeat"]);
        expect(await readRecord("publication.json")).toEqual(JSON.parse(JSON.stringify(invalid)));
      }
      await write("publication.json", publication);
      for (const bad of [{}, { resume: true }, { cancel: "false" }, { cancel: true, resume: true }]) {
        malformedProgress = bad;
        await expect(worker(["start", "--once"])).rejects.toThrow("Invalid Worker progress response");
        expect(await readRecord("publication.json")).toEqual(publication);
        expect(queries).toBe(0);
        expect(calls.splice(0)).toEqual(["heartbeat", "progress"]);
      }
      malformedProgress = undefined;
      await expect(worker(["start", "--once"])).rejects.toThrow("journal retained");
      const saved = await readRecord("publication.json");
      expect(saved).toMatchObject({ id, recoveryAttempts: 1, retryAt: Date.parse(retryDate) });
      expect(await worker(["recovery"])).toEqual({
        status: "deferred", attempts: 1, retryAt: new Date(retryDate).toISOString(),
      });
      await expect(worker(["start", "--once"])).rejects.toThrow("deferred until");
      expect(await readRecord("publication.json")).toEqual(saved);
      expect(queries).toBe(1);
      expect(calls.splice(0, 2)).toEqual(["heartbeat", "progress"]);
      await write("publication.json", { ...saved, retryAt: Date.now() - 1 });
      expect(await Bun.file(join(dir, "result.json")).exists()).toBe(false);
      expect(calls.splice(0)).toEqual(["heartbeat", "progress"]);
      unavailable = 0;
      await expect(worker(["start", "--once"])).rejects.toThrow("not acknowledged");
      expect(await readRecord("result.json")).toMatchObject({
        id,
        action: "success",
        commitSha,
      });
      expect(calls.splice(0)).toEqual(["heartbeat", "progress", "success"]);
      const original = await readRecord("result.json");
      const recorded = await readRecord("publication.json");
      expect(await worker(["recovery"])).toEqual({ status: "report_pending" });
      for (const mismatch of [
        { commitSha: "a".repeat(40) },
        { prUrl: "https://git.example.org/group/other/-/merge_requests/1" },
        { action: "failure", reason: "publish" },
      ]) {
        await write("result.json", { ...original, ...mismatch });
        expect(await worker(["recovery"])).toEqual({ status: "conflict" });
        await expect(worker(["start", "--once"])).rejects.toThrow("Conflicting Worker recovery records");
        expect(await readRecord("publication.json")).toEqual(recorded);
        expect(await readRecord("result.json")).toEqual({ ...original, ...mismatch });
        expect(calls.splice(0)).toEqual(["heartbeat"]);
      }
      await write("result.json", original);
      await write("publication.json", { ...recorded, reviewUrl: original.prUrl + "2" });
      await expect(worker(["start", "--once"])).rejects.toThrow("Conflicting Worker recovery records");
      expect(calls.splice(0)).toEqual(["heartbeat"]);
      await write("publication.json", recorded);
      conflict = true;
      await expect(worker(["start", "--once"])).rejects.toThrow("Worker request failed 409");
      expect(await readRecord("publication.json")).toEqual(recorded);
      expect(await readRecord("result.json")).toMatchObject({ id, commitSha });
      conflict = false;
      ack = true;
      expect(await worker(["start", "--once"])).toMatchObject({ id, action: "success" });
      expect(calls).toEqual(["heartbeat", "success", "heartbeat", "success", "heartbeat"]);
      expect(await journal.exists()).toBe(false);
      expect(queries).toBe(2);
      unavailable = 429;
      await write("publication.json", publication);
      for (const attempt of [1, 2]) {
        await expect(worker(["start", "--once"])).rejects.toThrow("journal retained");
        expect(await readRecord("publication.json")).toMatchObject({ recoveryAttempts: attempt });
      }
      expect(await worker(["start", "--once"])).toMatchObject({ action: "failure", reason: "publish" });
      expect(queries).toBe(5);
      expect(await Bun.file(join(dir, "publication.json")).exists()).toBe(false);
      expect(await Bun.file(join(dir, "result.json")).exists()).toBe(false);
      cancel = true;
      await write("publication.json", publication);
      expect(await worker(["start", "--once"])).toMatchObject({ action: "failure", reason: "cancelled" });
      cancel = false;
      unavailable = 403;
      await write("publication.json", { ...publication, repositoryId: "2" });
      expect(await worker(["start", "--once"])).toMatchObject({ action: "failure", reason: "publish" });
      expect(queries).toBe(7);
      unavailable = 0;
      await write("publication.json", { ...publication, repositoryId: "1" });
      expect(await worker(["start", "--once"])).toMatchObject({ action: "failure", reason: "publish" });
      expect(queries).toBe(8); // Wrong project, no draft lookup.
      await write("publication.json", { ...publication, repositoryId: "2" });
      expect(await worker(["start", "--once"])).toMatchObject({ action: "success", commitSha });
      expect(queries).toBe(10);
      await write("publication.json", publication);
      await write("projects.json", { demo: { ...policy, publish: "false" } });
      expect(await worker(["start", "--once"])).toMatchObject({ action: "failure", reason: "publish" });
      expect(queries).toBe(10);
      await write("publication.json", publication);
      await write("projects.json", { demo: { ...policy, publish: false } });
      expect(await worker(["start", "--once"])).toMatchObject({ action: "failure", reason: "publish" });
      expect(queries).toBe(10);
      expect(calls).not.toContain("claim");
      const prUrl = "https://git.example.org/group/demo/-/merge_requests/1";
      await write("publication.json", publication);
      for (const receipt of [{}, { commitSha: "b".repeat(40), prUrl }, { commitSha, prUrl: "https://other.example.org/1" }]) {
        storedReceipt = receipt;
        await expect(worker(["start", "--once"])).rejects.toThrow("journal retained");
        expect(await readRecord("publication.json")).toEqual(publication);
        expect(await Bun.file(join(dir, "result.json")).exists()).toBe(false);
      }
      storedReceipt = undefined;
      cancel = true;
      await write("publication.json", saved);
      expect(await worker(["start", "--once"])).toMatchObject({ action: "failure", reason: "cancelled" });
      expect(queries).toBe(10);
      cancel = false;
      await write("publication.json", saved);
      storedReceipt = { commitSha, prUrl };
      calls.length = 0;
      expect(await worker(["start", "--once"])).toEqual({ id, action: "success", commitSha, prUrl });
      expect(calls).toEqual(["heartbeat", "progress", "success", "heartbeat"]);
      expect(await journal.exists()).toBe(false);
      expect(queries).toBe(10);
    } finally {
      globalThis.fetch = originalFetch;
      process.env = env;
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test("worker check-policy reads only the selected project without exposing or executing its settings", async () => {
  const home = await mkdtemp(join(tmpdir(), "worker-policy-"));
  const dir = join(home, "node");
  await mkdir(dir);
  const file = join(dir, "projects.json");
  const check = async (id = "demo") => {
    const proc = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "../../../packages/cli/src/index.ts"),
      "worker", "check-policy", id], {
      env: { HOME: home, PATH: dir, X_TINKER_WORKER_DIR: dir }, stdout: "pipe", stderr: "pipe",
    });
    const code = await proc.exited;
    const out = await new Response(proc.stdout).text();
    const err = await new Response(proc.stderr).text();
    expect(out + err).not.toContain("SENSITIVE");
    return { code, out, err };
  };
  const policy = {
    remote: "https://lab.example.org/team/SENSITIVE.git", provider: "gitlab",
    agents: ["codex", "pi"], credential: "SENSITIVE", verify: "echo SENSITIVE > " + join(dir, "ran"),
    submodules: { "vendor/lib": "git@lab.example.org:team/lib.git" },
  };
  try {
    for (const [publication, delta] of [
      ["disabled", {}], ["confirmation", { publish: true, confirmPublish: true }], ["automatic", { publish: true }],
    ] as const) {
      await writeFile(file, JSON.stringify({ demo: { ...policy, ...delta }, unrelated: null }));
      const result = await check();
      expect(result.code).toBe(0);
      expect(JSON.parse(result.out)).toEqual({ provider: "gitlab", agents: policy.agents, publication, lfs: false, submodules: 1 });
    }
    expect((await check("constructor")).code).toBe(1);
    for (const delta of [{ publish: "false" }, { submodules: { lib: "https://other.example.org/team/lib" } },
      { remote: "https://user:SENSITIVE@lab.example.org/team/demo" }]) {
      await writeFile(file, JSON.stringify({ demo: { ...policy, ...delta } }));
      expect((await check()).code).toBe(1);
    }
    await writeFile(file, '{"demo": SENSITIVE}');
    expect((await check()).code).toBe(1);
    expect(await readdir(dir)).toEqual(["projects.json"]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test.skipIf(!Bun.which("flock"))("Worker capacity gates claims without blocking pending results", async () => {
  const dir = await mkdtemp(join(tmpdir(), "worker-limits-"));
  let malformed: string | undefined;
  let legacy = false;
  const calls: { action: string; agents?: string[] }[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const body = await req.json() as { action: string; pauseReason?: string };
      calls.push(body);
      if (legacy && body.pauseReason === "worker_recovery_pending") return new Response(null, { status: 400 });
      if (body.action === malformed) return Response.json({ consumed: true, job: {}, ok: "true" });
      if (body.action === "heartbeat") return Response.json({ ok: true });
      if (body.action === "claim") return Response.json({ job: null });
      return Response.json({ settled: body.action === "failure" });
    },
  });
  const run = async (limits: Record<string, string>, ...args: string[]) => {
    const proc = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "../../../packages/cli/src/index.ts"),
      "worker", ...args], {
      env: { HOME: dir, PATH: "/usr/bin:/bin", X_TINKER_WORKER_DIR: dir, ...limits },
      stdout: "pipe", stderr: "pipe",
    });
    return { code: await proc.exited, out: await new Response(proc.stdout).text(), err: await new Response(proc.stderr).text() };
  };
  try {
    await writeFile(join(dir, "identity.json"), JSON.stringify({ server: server.url.origin, id: "node", secret: "fake" }));
    const low = { X_TINKER_MIN_FREE_BYTES: String(Number.MAX_SAFE_INTEGER) };
    const probe = JSON.parse((await run(low, "probe")).out);
    expect(probe).toMatchObject({ storageReady: false, minFreeBytes: Number.MAX_SAFE_INTEGER, timeoutMs: 1800000 });
    expect(probe.freeBytes).toBeGreaterThan(0);
    for (const [name, value] of [
      ["X_TINKER_MIN_FREE_BYTES", "256MiB"], ["X_TINKER_MIN_FREE_BYTES", "-1"],
      ["X_TINKER_JOB_TIMEOUT_MS", "0"], ["X_TINKER_JOB_TIMEOUT_MS", "2147483648"],
      ["X_TINKER_JOB_TIMEOUT_MS", "1.5"],
    ]) {
      const invalid = await run({ [name]: value }, "probe");
      expect(invalid.code).toBe(1);
      expect(invalid.err).toContain(name);
    }
    for (const limits of [low, { X_TINKER_MIN_FREE_BYTES: "invalid" }]) {
      const pauseReason = limits === low ? "worker_storage_low" : "worker_invalid_limit";
      const blocked = await run(limits, "start", "--once");
      expect(blocked.code).toBe(1);
      expect(blocked.err).toContain("X_TINKER_MIN_FREE_BYTES");
      expect(calls.splice(0)).toEqual([{ action: "heartbeat", agents: [], pauseReason }]);
      expect(await Bun.file(join(dir, "claim.json")).exists()).toBe(false);
      const pending = join(dir, "result.json");
      const result = { action: "failure", id: "worker-" + randomUUID(), reason: "verify" };
      await writeFile(pending, JSON.stringify(result));
      expect(JSON.parse((await run(limits, "start", "--once")).out)).toEqual(result);
      expect(calls.splice(0)).toEqual([{ action: "heartbeat", agents: [], pauseReason }, result]);
      expect(await Bun.file(pending).exists()).toBe(false);
    }
    const { symlink, readlink } = await import("node:fs/promises");
    const start = () => run({ X_TINKER_MIN_FREE_BYTES: "0" }, "start", "--once");
    for (const name of ["claim.json", "result.json", "publication.json"]) {
      const path = join(dir, name);
      await symlink("unavailable", path);
      const blocked = await start();
      expect(blocked.code).toBe(1);
      expect(blocked.err).toContain("Invalid Worker record: " + name);
      expect(await readlink(path)).toBe("unavailable");
      expect(calls.splice(0)).toEqual([{ action: "heartbeat", agents: [], pauseReason: "worker_recovery_pending" }]);
      await rm(path);
    }
    for (const [name, content] of [
      ["result.json", { action: "claim", id: "previous" }],
      ["claim.json", { workerId: "node", claimId: "-".repeat(36) }],
    ] as const) {
      const path = join(dir, name);
      await writeFile(path, JSON.stringify(content));
      expect((await start()).code).toBe(1);
      expect(await readFile(path, "utf8")).toBe(JSON.stringify(content));
      expect(calls.splice(0)).toEqual([{ action: "heartbeat", agents: [], pauseReason: "worker_recovery_pending" }]);
      await rm(path);
    }
    legacy = true;
    const recovered = { action: "failure", id: "worker-" + randomUUID(), reason: "verify" };
    await writeFile(join(dir, "result.json"), JSON.stringify(recovered));
    expect(JSON.parse((await start()).out)).toEqual(recovered);
    expect(calls.splice(0)).toEqual([
      { action: "heartbeat", agents: [], pauseReason: "worker_recovery_pending" },
      { action: "heartbeat", agents: [] },
      recovered,
      { action: "heartbeat", agents: [] },
    ]);
    legacy = false;
    expect(JSON.parse((await run({}, "recovery")).out)).toEqual({ status: "clear" });
    await writeFile(join(dir, "result.json"), "sensitive-malformed");
    const diagnostic = await run({}, "recovery");
    expect(JSON.parse(diagnostic.out)).toEqual({ status: "invalid", record: "result" });
    expect(diagnostic.err).toBe("");
    await rm(join(dir, "result.json"));
    const secret = "private-fixture-value";
    const success = { action: "success", id: recovered.id, commitSha: "a".repeat(40),
      prUrl: "https://git.example.org/team/repo/pulls/1" };
    for (const raw of [
      "{" + secret,
      JSON.stringify({ ...recovered, reason: secret }),
      JSON.stringify({ ...recovered, id: secret }),
      JSON.stringify({ ...recovered, token: secret }),
      JSON.stringify({ ...success, extra: secret }),
      JSON.stringify({ ...success, prUrl: success.prUrl + "?token=" + secret }),
      JSON.stringify({ ...success, prUrl: "https://" + secret + "@git.example.org/team/repo/pulls/1" }),
    ]) {
      const path = join(dir, "result.json");
      await writeFile(path, raw);
      expect(JSON.parse((await run({}, "recovery")).out)).toEqual({ status: "invalid", record: "result" });
      const blocked = await start();
      expect(blocked.code).toBe(1);
      expect(blocked.err).toContain("Invalid Worker result journal");
      expect(blocked.out + blocked.err).not.toContain(secret);
      expect(calls.splice(0)).toEqual([{ action: "heartbeat", agents: [], pauseReason: "worker_recovery_pending" }]);
      expect(await readFile(path, "utf8")).toBe(raw);
      await rm(path);
    }
    const priorTemp = join(dir, "claim.json.tmp");
    await writeFile(priorTemp, "old incomplete write");
    expect((await start()).code).toBe(0);
    expect(await readFile(priorTemp, "utf8")).toBe("old incomplete write");
    expect(calls.splice(0).map(c => c.action)).toEqual(["heartbeat", "claim"]);
    const receipt = Bun.file(join(dir, "claim.json"));
    const prior = await receipt.text();
    expect(JSON.parse((await run({}, "recovery")).out)).toEqual({ status: "claim_recorded" });
    for (const action of ["heartbeat", "claim"]) {
      malformed = action;
      const invalid = await run({ X_TINKER_MIN_FREE_BYTES: "0" }, "start", "--once");
      expect(invalid.err).toContain("Invalid Worker " + action + " response");
      expect(await receipt.text()).toBe(prior);
      expect(calls.splice(0).map(c => c.action)).toEqual(action === "claim" ? ["heartbeat", "claim"] : ["heartbeat"]);
    }
  } finally {
    server.stop(true);
    await rm(dir, { recursive: true, force: true });
  }
}, 15000);

test("local workspace inventory protects orphaned Git checkouts and offline recovery", async () => {
  const { rename, symlink } = await import("node:fs/promises");
  const dir = await mkdtemp(join(tmpdir(), "tinker-inventory-"));
  const id = "worker-" + randomUUID();
  const workspace = join(dir, "worktrees", id);
  const cache = join(dir, "repos", "2".repeat(64) + ".git");
  const list = (...args: string[]) => JSON.parse(execFileSync(process.execPath,
    ["--no-env-file", join(import.meta.dir, "../../../packages/cli/src/index.ts"), "worker", "workspaces", ...args],
    { encoding: "utf8", env: { X_TINKER_WORKER_DIR: dir } }));
  try {
    expect(list()).toEqual([]);
    expect(await readdir(dir)).toEqual([]);
    const source = join(dir, "source");
    execFileSync("git", ["init", "-q", source]);
    execFileSync("git", ["-C", source, "-c", "user.name=Test", "-c", "user.email=test@example.org",
      "commit", "-qm", "init", "--allow-empty"]);
    execFileSync("git", ["clone", "-q", "--bare", source, cache]);
    execFileSync("git", ["-C", cache, "worktree", "add", "-q", "--detach", workspace, "HEAD"]);
    await writeFile(join(cache, "FETCH_HEAD"), "");
    await utimes(join(cache, "FETCH_HEAD"), 1, 1);
    await writeFile(join(workspace, "private.txt"), "private content");
    expect(list("7")).toEqual([]);
    await utimes(workspace, 1, 1);
    expect(list("7")).toEqual([{ id, modifiedAt: new Date(1000).toISOString(), linked: true }]);
    await rename(join(cache, "worktrees"), join(dir, "lost-index"));
    expect(list()[0].linked).toBe(false);
    expect(await pruneCaches(dir, 1, true)).toEqual([]);
    expect(await readFile(join(workspace, "private.txt"), "utf8")).toBe("private content");
    await rename(join(workspace, ".git"), join(dir, "pointer"));
    await symlink(join(dir, "pointer"), join(workspace, ".git"));
    await expect(pruneCaches(dir, 1, true)).rejects.toThrow("Unidentified checkout");
    await rename(workspace, join(dir, "saved"));
    for (const journal of ["publication.json", "result.json"]) {
      await writeFile(join(dir, journal), "{}");
      await expect(pruneCaches(dir, 1, true)).rejects.toThrow("recovery");
      await rm(join(dir, journal));
    }
    expect(await pruneCaches(dir, 1, false)).toHaveLength(1);
    await rename(join(dir, "repos"), join(dir, "outside"));
    await symlink(join(dir, "outside"), join(dir, "repos"));
    await expect(pruneCaches(dir, 1, true)).rejects.toThrow("Invalid Worker cache directory");
    expect(await readFile(join(cache, "FETCH_HEAD"), "utf8")).toBe("");
    await expect(worker(["prune", "1", "--apply", "--dry-run"])).rejects.toThrow("Expected worker prune");
    await expect(worker(["workspaces", "--apply"])).rejects.toThrow("Expected worker workspaces");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("cacheFrom warms only the selected tracking branch, and interrupted initialization can retry", async () => {
  const env = process.env;
  const dir = await mkdtemp(join(tmpdir(), "tinker-seed-"));
  const remote = "https://github.com/demo/seed.git";
  const source = join(dir, "developer copy");
  const upstream = join(dir, "upstream");
  const repos = join(dir, "repos");
  const git = (cwd: string, ...args: string[]) => execFileSync("/usr/bin/git",
    ["-c", "user.name=Test", "-c", "user.email=test@example.org", ...args], { cwd, encoding: "utf8" }).trim();
  try {
    git(dir, "init", "-q", "-b", "main", upstream);
    await writeFile(join(upstream, "file"), "original");
    git(upstream, "add", "file");
    git(upstream, "commit", "-qm", "base");
    const base = git(upstream, "rev-parse", "HEAD");
    git(dir, "clone", "-q", upstream, source);
    git(source, "switch", "-qc", "local");
    git(source, "commit", "--allow-empty", "-qm", "private");
    git(source, "tag", "local-only");
    const privateHead = git(source, "rev-parse", "HEAD");
    await writeFile(join(source, "file"), "uncommitted");
    await writeFile(join(source, "note"), "untracked");
    const before = git(source, "status", "--porcelain");
    await writeFile(join(upstream, "file"), "newer upstream");
    git(upstream, "commit", "-qam", "advance");
    const latest = git(upstream, "rev-parse", "HEAD");
    await writeFile(join(dir, "projects.json"), JSON.stringify({ demo: {
      remote, cacheFrom: source, agents: ["codex"], verify: "true",
    } }));
    await writeFile(join(dir, "git"), `#!/bin/sh
case " $* " in
 *" fetch --no-tags origin "*)
   if [ ! -e "${dir}/seeded" ]; then
     /usr/bin/git -C "${repos}"/.initializing-* rev-parse refs/remotes/origin/main >"${dir}/seeded"
     exit 1
   fi
   exec /usr/bin/git -c url.${upstream}.insteadOf=${remote} "$@" ;;
 *) exec /usr/bin/git "$@" ;;
esac`, { mode: 0o700 });
    process.env = { ...env, PATH: dir + ":" + env.PATH };
    const attempt = () => execute({
      id: "worker-" + randomUUID(), itemId: randomUUID(), projectId: "demo", branch: "main",
      agent: "codex", prompt: "fixture", remote, verify: null, issue: null, commitSha: null,
    }, async (message) => message.phase ? { cancel: message.phase === "editing" } : { settled: true }, dir);
    expect((await attempt()).reason).toBe("checkout");
    expect(await readdir(repos)).toEqual([]);
    git(source, "remote", "set-url", "origin", remote);
    expect((await attempt()).reason).toBe("checkout");
    expect(await readdir(repos)).toEqual([]);
    expect((await readFile(join(dir, "seeded"), "utf8")).trim()).toBe(base);
    const result = await attempt();
    expect(result.reason).toBe("cancelled");
    expect(await readFile(join(dir, "worktrees", String(result.id), "file"), "utf8")).toBe("newer upstream");
    const cache = join(repos, (await readdir(repos))[0]);
    expect(git(cache, "show-ref")).toBe(latest + " refs/remotes/origin/main");
    expect(git(source, "rev-parse", "HEAD")).toBe(privateHead);
    expect(git(source, "status", "--porcelain")).toBe(before);
    expect(await readFile(join(source, "file"), "utf8")).toBe("uncommitted");
    expect(await readFile(join(source, "note"), "utf8")).toBe("untracked");
    const { rename, symlink } = await import("node:fs/promises");
    for (const path of [cache, repos, join(dir, "worktrees")]) {
      await rename(path, path + ".saved");
      await symlink(path + ".saved", path);
      expect((await attempt()).reason).toBe("checkout");
      await rm(path);
      await rename(path + ".saved", path);
    }
  } finally {
    process.env = env;
    await rm(dir, { recursive: true, force: true });
  }
}, 15000);

test.skipIf(!Bun.which("flock"))("offline prune only recovers owned stale staging caches after SIGKILL", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tinker-staging-"));
  const repos = join(dir, "repos");
  const remote = "https://github.com/example/demo.git";
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const { action } = await req.json() as { action: string };
      if (action === "heartbeat") return Response.json({ ok: true });
      if (action === "claim") return Response.json({ job: {
        id: "worker-" + randomUUID(), itemId: randomUUID(), agent: "codex", projectId: "demo",
        branch: "main", commitSha: "a".repeat(40), remote, prompt: "fixture", verify: null, issue: null,
      } });
      return Response.json({ cancel: false });
    },
  });
  const cli = (...args: string[]) => Bun.spawn([process.execPath, "--no-env-file",
    join(import.meta.dir, "../../../packages/cli/src/index.ts"), "worker", ...args], {
    env: { HOME: dir, PATH: dir + ":/usr/bin", X_TINKER_WORKER_DIR: dir, X_TINKER_CODEX_AUTH: join(dir, "auth") },
    stdout: "pipe", stderr: "pipe",
  });
  const prune = async (...flags: string[]) => {
    const proc = cli("prune", "7", ...flags);
    expect(await proc.exited).toBe(0);
    return JSON.parse(await new Response(proc.stdout).text());
  };
  try {
    await writeFile(join(dir, "auth"), "{}");
    await writeFile(join(dir, "identity.json"), JSON.stringify({ id: randomUUID(), server: server.url.origin, secret: "fixture" }));
    await writeFile(join(dir, "projects.json"), JSON.stringify({ demo: { remote, verify: "true", agents: ["codex"] } }));
    await writeFile(join(dir, "codex"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    await writeFile(join(dir, "git"), `#!/bin/sh
case " $* " in
  *" fetch "*)
    touch "$HOME/fetching"
    for i in $(seq 1 100); do
      [ -f "$HOME/release" ] && break
      sleep 0.05
    done
    exit 1 ;;
  *) exec /usr/bin/git "$@" ;;
esac`, { mode: 0o700 });
    const proc = cli("start", "--once");
    try {
      const marker = Bun.file(join(dir, "fetching"));
      for (let i = 0; i < 150 && !await marker.exists(); i++) await Bun.sleep(20);
      expect(await marker.exists()).toBe(true);
      const locked = cli("prune", "7", "--apply");
      expect(await locked.exited).toBe(1);
      expect(await new Response(locked.stderr).text()).toContain("locked");
    } finally {
      proc.kill("SIGKILL");
      await proc.exited;
      await writeFile(join(dir, "release"), "");
    }
    const [name] = await readdir(repos);
    expect(name).toMatch(/^\.initializing-[a-zA-Z0-9]{6}$/);
    const path = join(repos, name);
    const tag = join(path, ".x-tinker-initializing");
    expect(await prune("--apply")).toEqual([]);
    const { cp, symlink } = await import("node:fs/promises");
    const copy = join(repos, ".initializing-foobar");
    await cp(path, copy, { recursive: true });
    await utimes(join(copy, ".x-tinker-initializing"), 1, 1);
    await utimes(copy, 1, 1);
    await symlink(path, join(repos, ".initializing-linked"));
    await utimes(tag, 1, 1);
    await utimes(path, 1, 1);
    expect(await prune()).toEqual([name]);
    expect(await Bun.file(tag).exists()).toBe(true);
    await mkdir(join(path, "worktrees", "active"), { recursive: true });
    await utimes(path, 1, 1);
    expect(await prune("--apply")).toEqual([]);
    await rm(join(path, "worktrees"), { recursive: true });
    await utimes(path, 1, 1);
    expect(await prune("--apply")).toEqual([name]);
    expect((await readdir(repos)).sort()).toEqual([".initializing-foobar", ".initializing-linked"]);
  } finally {
    server.stop(true);
    await rm(dir, { recursive: true, force: true });
  }
}, 15000);

test("Worker CLI sends namespace and reviewed phase only for the chosen attempt", async () => {
  const requests: unknown[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      requests.push([new URL(request.url).pathname, await request.json()]);
      return Response.json({ result: { data: true } });
    },
  });
  try {
    const invoke = async (...args: string[]) => {
      const proc = Bun.spawn([process.execPath, join(import.meta.dir, "../../../packages/cli/src/index.ts"), "work", ...args], {
        env: { ...process.env, X_TINKER_URL: server.url.href, X_TINKER_ADMIN_TOKEN: randomUUID() },
        stdout: "ignore", stderr: "ignore",
      });
      return proc.exited;
    };
    for (const action of ["stop", "resume", "reconcile"]) {
      const args = [action, "worker-example", "--namespace", "personal", "--if-phase", "waiting"];
      if (action !== "stop") {
        expect(await invoke(...args)).not.toBe(0);
        args.push("--confirm");
      }
      expect(await invoke(...args)).toBe(0);
      expect(requests.shift()).toEqual([`/trpc/workers.${action}`, {
        id: "worker-example", namespaceId: "personal", expectedPhase: "waiting",
        ...(action === "reconcile" ? { confirmed: true } : {}),
      }]);
    }
    expect(await invoke("stop", "worker-example", "--if-phase", "failed")).not.toBe(0);
    expect(requests).toHaveLength(0);
  } finally {
    server.stop(true);
  }
});

test("worker locate only reports worktrees for the current authorized project and remote", async () => {
  const { symlink, rename } = await import("node:fs/promises");
  const dir = await mkdtemp(join(tmpdir(), "tinker-locate-"));
  const run = (id: string) => execFileSync(process.execPath,
    ["--no-env-file", join(import.meta.dir, "../../../packages/cli/src/index.ts"), "worker", "locate", id],
    { encoding: "utf8", env: { X_TINKER_WORKER_DIR: dir }, stdio: "pipe" });
  const locate = () => JSON.parse(run("demo"));
  const policy = { remote: "https://github.com/example/private.git", verify: "private-check", agents: ["codex"] };
  const policyFile = join(dir, "projects.json");
  const cache = join(dir, "repos", createHash("sha256").update(JSON.stringify(["demo", policy.remote])).digest("hex") + ".git");
  const id = "worker-" + randomUUID();
  const path = join(dir, "worktrees", id);
  try {
    expect(locate().status).toBe("no_policy_file");
    expect(await readdir(dir)).toEqual([]);
    await writeFile(policyFile, JSON.stringify({ demo: policy, another: policy }));
    expect(JSON.parse(run("missing")).status).toBe("not_authorized");
    expect(locate()).toMatchObject({ status: "authorized", cachePath: null, worktrees: [] });
    const source = join(dir, "source");
    execFileSync("git", ["init", "-q", source]);
    execFileSync("git", ["-C", source, "-c", "user.name=Test", "-c", "user.email=test@example.org",
      "commit", "-qm", "init", "--allow-empty"]);
    execFileSync("git", ["clone", "-q", "--bare", source, cache]);
    execFileSync("git", ["-C", cache, "worktree", "add", "-q", "--detach", path, "HEAD"]);
    expect(locate()).toMatchObject({ cachePath: cache, worktrees: [{ id, path }], brokenLinks: 0 });
    expect(run("demo")).not.toContain("private");
    expect(JSON.parse(run("another")).worktrees).toEqual([]);
    await rename(join(cache, "worktrees"), join(cache, "old"));
    expect(locate()).toMatchObject({ worktrees: [], brokenLinks: 1 });
    await writeFile(policyFile, JSON.stringify({ demo: { ...policy, remote: "https://github.com/example/new.git" } }));
    expect(locate()).toMatchObject({ cachePath: null, worktrees: [], brokenLinks: 0 });
    await rename(join(dir, "repos"), join(dir, "backup"));
    await symlink(join(dir, "backup"), join(dir, "repos"));
    expect(() => locate()).toThrow();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("local policy draft preview and append never replace grants, publish or execute the verification command", async () => {
  const { symlink, stat } = await import("node:fs/promises");
  const home = await mkdtemp(join(tmpdir(), "worker-draft-"));
  const dir = join(home, "node");
  const file = join(dir, "projects.json");
  const draft = join(home, "draft.json");
  const marker = join(home, "unexpected");
  const policy = { remote: "https://github.com/example/demo.git", provider: "github",
    agents: ["codex"], verify: "touch " + marker, publish: false };
  const invoke = async (...args: string[]) => {
    const proc = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "../../../packages/cli/src/index.ts"),
      "worker", ...args], { env: { PATH: process.env.PATH, X_TINKER_WORKER_DIR: dir }, stdout: "pipe", stderr: "pipe" });
    return { code: await proc.exited, out: await new Response(proc.stdout).text(), err: await new Response(proc.stderr).text() };
  };
  const apply = () => invoke("add-policy", draft, "--apply");
  try {
    await writeFile(draft, JSON.stringify({ demo: policy }));
    expect(JSON.parse((await invoke("add-policy", draft)).out)).toMatchObject({ applied: false, projectId: "demo", publish: false });
    expect(await readdir(home)).toEqual(["draft.json"]);
    expect((await invoke("add-policy", draft, "--force")).code).toBe(1);
    expect((await apply()).code).toBe(0);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(JSON.parse((await invoke("check-policy", "demo")).out).publication).toBe("disabled");
    const before = await readFile(file, "utf8");
    await writeFile(draft, JSON.stringify({ demo: { ...policy, verify: "other" } }));
    const preview = await invoke("add-policy", draft);
    expect(JSON.parse(preview.out)).toMatchObject({ canAppend: false, differences: ["verify"], applied: false });
    expect(preview.out + preview.err).not.toContain(marker);
    await writeFile(draft, JSON.stringify({ demo: { ...policy, agents: ["pi"], remote: "https://github.com/example/other" } }));
    expect(JSON.parse((await invoke("add-policy", draft)).out).differences).toEqual(["remote", "agent"]);
    await writeFile(draft, JSON.stringify({ demo: policy }));
    expect(JSON.parse((await invoke("add-policy", draft)).out).differences).toEqual([]);
    expect(await readFile(file, "utf8")).toBe(before);
    expect((await apply()).err).toContain("already exists");
    for (const unsafe of [{ publish: true }, { agents: ["pi", "codex"] }, { cacheFrom: "/private" },
      { remote: "https://hidden-token@github.com/example/demo" }, { credential: "hidden-token" }]) {
      await writeFile(draft, JSON.stringify({ second: { ...policy, ...unsafe } }));
      const attempt = await apply();
      expect(attempt.code).toBe(1);
      expect(attempt.err).not.toContain("hidden-token");
    }
    expect(await readFile(file, "utf8")).toBe(before);
    const gitlab = { ...policy, remote: "https://git.example.org/group/sub/demo", provider: "gitlab", credential: "TEAM" };
    await writeFile(draft, JSON.stringify({ second: gitlab }));
    const attempts = await Promise.all([apply(), apply()]);
    expect(attempts.filter(a => a.code === 0)).toHaveLength(1);
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ demo: policy, second: gitlab });
    expect(await Bun.file(marker).exists()).toBe(false);
    await rm(file);
    await symlink(draft, file);
    expect((await apply()).err).toContain("regular projects.json");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
