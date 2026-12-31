#!/usr/bin/env bash
# Reuse arbiterd's isolated git remote, fake harness, gh stub and callback sink.
set -euo pipefail
export TINKER_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "${1:-$TINKER_ROOT/../x-arbiter}/packages/arbiterd"
testfile=$(mktemp tests/tinker-XXXXXXXX.test.ts)
trap 'rm -f "$testfile"' EXIT
sed "s/kind: 'fake'/kind: 'codex'/" tests/dispatch.test.ts >"$testfile"
cat >>"$testfile" <<'TS'

test('tinker reconciles a dropped callback', async () => {
  const base = process.env.TINKER_ROOT!;
  const { createDb, workItems } = await import(base + '/packages/db/src/index.ts');
  const { appRouter } = await import(base + '/apps/server/src/trpc/router.ts');
  const { dispatchWorkItem } = await import(base + '/apps/server/src/dispatch/index.ts');
  const { reconcileDispatches } = await import(base + '/apps/server/src/dispatch/reconcile.ts');
  const harness = fakeHarness(cwd => writeFileSync(join(cwd, 'app.txt'), 'fixed\n'));
  // Only local file transport is available to the test, including pushes.
  const remote = 'https://github.com/example/repo';
  process.env.GIT_ALLOW_PROTOCOL = 'file';
  process.env.GIT_CONFIG_COUNT = '1';
  process.env.GIT_CONFIG_KEY_0 = 'url.' + fixture.remote + '.insteadOf';
  process.env.GIT_CONFIG_VALUE_0 = remote;
  const node = await startNode(fixture, harness);
  process.env.CONFIG_ROOT = fixture.dir;
  const token = join(fixture.dir, 'node.token');
  const secret = join(fixture.dir, 'callback.key');
  const env = { CONFIG_ROOT: fixture.dir, X_TINKER_ARBITER_TOKEN_FILE: token, X_TINKER_DISPATCH_SECRET_FILE: secret };
  const { renameSync } = await import('node:fs');
  const caller = appRouter.createCaller({});
  const db = await createDb(join(fixture.dir, 'tinker-db'));
  try {
    await caller.projects.create({ id: 'project-a', name: 'Demo', repo: { projectPath: '', remote: 'https://github.com/example/repo' },
      arbiterUrl: node.base, runRoot: fixture.dir, harness: 'codex', verifyCommand: 'true' });
    const webhookEnv = {
      GITHUB_WEBHOOK_SECRET: 'fixture-webhook',
      X_TINKER_WEBHOOK_CONNECTIONS: JSON.stringify([{ id: 'local', provider: 'github', secretEnv: 'GITHUB_WEBHOOK_SECRET',
        repositories: [{ repositoryId: '101', projectId: 'project-a' }] }]),
    };
    let id: string;
    const runtime = process.env.TINKER_SOURCE === 'runtime';
    const ci = process.env.TINKER_SOURCE === 'ci';
    const { applyCiOutcome } = await import(base + '/apps/server/src/work-items/store.ts');
    const report = (passed: boolean) => db.transaction(tx => applyCiOutcome(tx, {
      projectId: 'project-a', repositoryId: '101', workflowName: 'Tests', title: 'Tests',
      runId: passed ? '2' : '1', conclusion: passed ? 'success' : 'failure', needsAttention: !passed,
      url: remote + '/actions/runs/1', branch: fixture.branch, commitSha: fixture.head, remote,
      policy: 'draft_pr', dispatchBlocker: null,
    }));
    if (ci) {
      id = (await report(false)).dispatchId!;
    } else if (runtime) {
      const { createErrorEvent } = await import(base + '/packages/shared/src/index.ts');
      const { recordEvent } = await import(base + '/apps/server/src/runtime-events/store.ts');
      const { receiptBinding, recordVerifiedWebhook } = await import(base + '/apps/server/src/repository-events/store.ts');
      Object.assign(process.env, env, webhookEnv);
      delete process.env.X_TINKER_ARBITER_TOKEN;
      delete process.env.X_TINKER_DISPATCH_SECRET;
      const event = createErrorEvent({
        projectId: 'project-a', errorType: 'Fixture', message: 'Test', stackTrace: 'app.txt:1',
        sourceContext: { filePath: 'app.txt', line: 1, before: [], lineContent: '', after: [] },
        frames: [], severity: 'medium',
        repository: { owner: 'example', name: 'repo', branch: fixture.branch, commitSha: fixture.head },
      });
      await recordEvent(event);
      const item = await caller.events.createRepair({ id: event.id });
      expect(item.repositoryId).toBeNull();
      id = item.id;
      await recordVerifiedWebhook({ connectionId: 'local', repositoryId: '101', eventName: 'push',
        deliveryId: crypto.randomUUID(), binding: receiptBinding('github', 'https://github.com', 'project-a', remote) });
      await caller.work.approve({ id });
    } else {
      const [item] = await db.insert(workItems).values({ projectId: 'project-a', title: 'Test', url: 'https://github.com/example/repo/issues/1',
        source: 'issue', status: 'approved', policy: 'approve', remote, branch: fixture.branch, idempotencyKey: 'issue:101:1', repositoryId: '101' }).returning();
      id = item.id;
    }
    writeFileSync(secret, SECRET + '\n', { mode: 0o600 });
    const context = { env, callbackUrl: callbackUrlFor(callbackMarker) };
    expect((await dispatchWorkItem(id, context)).dispatched).toBe(false);
    expect(await caller.work.get({ id })).toMatchObject({ status: 'approved', dispatchRunId: null });
    expect(harness.calls).toHaveLength(0);
    writeFileSync(token, SERVICE_TOKEN + '\n', { mode: 0o600 });
    if (!runtime) {
      await caller.projects.update({ id: 'project-a', repo: { remote: 'https://github.com/example/other' } });
      expect(await dispatchWorkItem(id, context)).toMatchObject({ dispatched: false, reason: 'The selected repository binding has changed.' });
      expect(await caller.work.get({ id })).toMatchObject({ status: 'approved', dispatchRunId: null });
      expect(harness.calls).toHaveLength(0);
      await caller.projects.update({ id: 'project-a', repo: { remote } });
    }
    const { updateConfig } = await import(base + '/packages/shared/src/config-store.ts');
    const pin = (nodeId: string) => updateConfig(fixture.dir, config => {
      config.projects.find(p => p.id === 'project-a')!.arbiterNodeId = nodeId;
    });
    await pin('original-node');
    expect(await dispatchWorkItem(id, context)).toMatchObject({ dispatched: false, reason: expect.stringContaining('node changed') });
    expect(harness.calls).toHaveLength(0);
    await pin('node-a');
    const result = await dispatchWorkItem(id, { env, callbackUrl: callbackUrlFor(callbackMarker) });
    expect(result).toMatchObject({ dispatched: true });
    if (runtime) expect((await caller.work.get({ id })).repositoryId).toBe('101');
    if (ci) {
      await report(true);
      expect((await caller.work.get({ id })).status).toBe('running');
    } else if (!runtime) {
      const { applyIssueEvent } = await import(base + '/apps/server/src/work-items/store.ts');
      await db.transaction(tx => applyIssueEvent(tx, {
        projectId: 'project-a', repositoryId: '101', number: 1, action: 'edited',
        title: 'Changed during execution', url: 'https://github.com/example/repo/issues/1', remote,
      }));
      expect(await caller.work.get({ id })).toMatchObject({ status: 'running', title: 'Changed during execution' });
    }
    const outcome = await callbackFor(callbackMarker);
    expect(outcome).toMatchObject({ nodeId: 'node-a', workItemId: id, attemptId: expect.any(String), runId: result.runId });
    // The forge can close a draft before Tinker learns its URL.
    const { createHmac } = await import('node:crypto');
    const { createWebhookRouter } = await import(base + '/apps/server/src/routes/webhooks.ts');
    const { loadWebhookConnections } = await import(base + '/apps/server/src/repository-events/connections.ts');
    const webhook = createWebhookRouter(loadWebhookConnections(webhookEnv));
    const body = JSON.stringify({ action: 'closed', repository: { id: 101, full_name: 'example/repo' },
      pull_request: { id: 88, number: 1, merged: false, title: 'Draft', html_url: outcome.prUrl,
        head: { ref: 'x-tinker/fix/' + id, sha: outcome.commitSha } } });
    const receipt = await webhook.request('/local', { method: 'POST', body, headers: {
      'Content-Type': 'application/json', 'X-GitHub-Delivery': crypto.randomUUID(), 'X-GitHub-Event': 'pull_request',
      'X-Hub-Signature-256': 'sha256=' + createHmac('sha256', 'fixture-webhook').update(body).digest('hex'),
    } });
    expect(receipt.status).toBe(202);
    expect((await caller.work.get({ id })).status).toBe('running');
    writeFileSync(token + '.new', 'expired');
    renameSync(token + '.new', token);
    await reconcileDispatches(env);
    expect(await caller.work.get({ id })).toMatchObject({ status: 'running', error: expect.stringContaining('Cannot confirm') });
    writeFileSync(token + '.new', SERVICE_TOKEN);
    renameSync(token + '.new', token);
    await reconcileDispatches(env);
    expect(await caller.work.get({ id })).toMatchObject({ status: 'pr_closed', resultSha: outcome.commitSha, prUrl: 'https://github.com/example/repo/pull/1' });
    expect(harness.calls).toHaveLength(1);
  } finally { await db.$client.close(); }
}, 30000);
TS
for source in issue runtime ci; do
  echo "Checking $source dispatch and recovery"
  TINKER_SOURCE="$source" bun test --conditions=source "./$testfile" -t 'tinker reconciles'
done
