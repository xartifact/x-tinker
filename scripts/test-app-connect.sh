#!/usr/bin/env bash
# Run from x-tinker. No external network, real project, token or Agent is used.
set -euo pipefail
arbiter=${1:-../x-arbiter}
connect=${2:-../x-connect}
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
(cd "$connect" && npm run check && npm test)
cat >"$tmp/test.mjs" <<'JS'
import assert from 'node:assert/strict';
import {createHash,createHmac,randomUUID} from 'node:crypto';
const [dir,sdk,arbiter,base] = process.argv.slice(2);
const {createDb,workItems}=await import(base+'/packages/db/src/index.ts');
const {updateConfig}=await import(base+'/packages/shared/src/config-store.ts');
const {dispatchWorkItem}=await import(base+'/apps/server/src/dispatch/index.ts');
const {reconcileDispatches}=await import(base+'/apps/server/src/dispatch/reconcile.ts');
const {getWorkItem}=await import(base+'/apps/server/src/work-items/store.ts');
const {repairConnection} = await import(base+'/apps/server/src/dispatch/connect.ts');
const {RepairConnect} = await import(arbiter+'/packages/arbiterd/src/repair-connect.ts');
const {discover,connectRepair} = await import(sdk+'/dist/src/index.js');
const origin='https://arbiter.example', provider='node-a', instance='tinker-a', resource='repo_demo';
const token=randomUUID(), tokenEnv='X_TINKER_CONNECT_TOKEN_TEST';
const {runLocalRepair}=await import(arbiter+'/packages/arbiterd/src/repair-local.ts');
const {writeFileSync}=await import('node:fs');
const reviewToken=randomUUID();
const policyFile=dir+'/policy.json',source=dir+'/source',bare=dir+'/bare';
function git(...args){
  const cmd=Bun.spawnSync({cmd:['git',...args],cwd:dir,env:{PATH:'/usr/bin:/bin',HOME:dir,GIT_CONFIG_NOSYSTEM:'1',GIT_ALLOW_PROTOCOL:'file'}});
  if(!cmd.success) throw Error(cmd.stderr.toString());
  return cmd.stdout.toString().trim();
}
git('init','-b','main',source);
git('init','--bare',bare);
writeFileSync(source+'/file','before');
git('-C',source,'add','file');
git('-C',source,'-c','user.name=test','-c','user.email=test@localhost','commit','-m','initial');
const sha=git('-C',source,'rev-parse','HEAD');
const local={source,branch:'main',harness:'codex',agent:dir+'/agent',verify:dir+'/verify',
  approvalOrigin:'https://review.example',approvalTokenFile:dir+'/approval'};
writeFileSync(local.approvalTokenFile,reviewToken,{mode:0o600});
writeFileSync(local.agent,'#!/bin/sh\nset -eu\ncat >/dev/null\ntest ! -e .git\necho fixed >file\n',{mode:0o700});
writeFileSync(local.verify,'#!/bin/sh\ntest "$(cat file)" = fixed\n',{mode:0o700});
const config={
  rollout:{nodeId:provider,resource,harness:'codex',mode:'active'},
  issuer:origin, provider, repositories:[{id:resource,harnesses:['codex'],publish:true,local}],
  registrations:[{instance,subject:'fixture',client:'tinker',resources:[resource],
    tokenSha256:createHash('sha256').update(token).digest('hex'),expiresAtMs:Date.now()+60000,
    scopes:['invocations.references.read','repository.repair.publish','repository.repair.invoke','invocations.read']}],
};
writeFileSync(policyFile,JSON.stringify(config),{mode:0o600});
const start=()=>new RepairConnect(config,provider,[],['codex'],dir+'/repair-connect.sqlite');
let node=start(), submits=0, offline=false;
const transport=async (url,init)=>{
  const request=new Request(url,init);
  if(request.url==='https://review.example/api/dispatch/approval')
    return router.request('/approval',init);
  assert.equal(new URL(request.url).origin,origin);
  assert.equal(request.redirect,'error');
  if(offline) throw Error('offline');
  if(request.method==='POST' && request.url.endsWith('/invocations')){
    submits++;
    const result=await node.handle(request,new Headers());
    assert.equal(result.status,202);
    if(submits>1) return result;
    offline=true;
    throw Error('response lost');
  }
  if(request.url.includes('.well-known')) assert(!request.headers.has('authorization'));
  const result=await node.handle(request,new Headers());
  return result;
};
const remote='https://github.com/example/demo';
const target={projectId:'demo',namespaceId:'default',remote,origin,provider,instance,resource,harness:'codex',publish:true,tokenEnv};
const env={[tokenEnv]:token,X_TINKER_CONNECT_TARGETS:JSON.stringify([target])};
const project={id:'demo',repo:{remote}};
const client=await repairConnection(project,env,transport);
project.repairConnection=await client.enable();
assert.equal(project.repairConnection.resource,resource);
assert(!JSON.stringify(project).includes(token));
assert.deepEqual(await client.preflight(),project.repairConnection);
await assert.rejects(repairConnection({...project,namespaceId:'other'},env,transport));
await assert.rejects(repairConnection({...project,repo:{remote:'other'}},env,transport));
const session={origin,application:'x-arbiter',instance:provider,caller:instance,resource,token,active:()=>true};
const manifest=await discover(session,transport);
const second=await connectRepair(manifest,session,transport);
assert.equal((await second.preflight('codex',false)).allowed,true);
await assert.rejects(second.preflight('omp',true));
const db=await createDb(dir+'/db');
env.CONFIG_ROOT=dir;
await updateConfig(dir,config=>config.projects.push({...project,name:'demo',executionMode:'connect'}));
const [item]=await db.insert(workItems).values({projectId:'demo',title:'test',source:'ci_run',
  status:'approved',policy:'approve',remote,branch:'main',commitSha:'a'.repeat(40),repositoryId:'101',
  url:remote+'/actions/runs/1',idempotencyKey:'ci:101:1'}).returning();
globalThis.fetch=transport;
const context={env,callbackUrl:'https://unused.example'};
const outcome=await dispatchWorkItem(item.id,context);
assert.equal(submits,1,JSON.stringify(outcome));
const pending=await getWorkItem(item.id);
assert.equal(pending.status,'running');
assert.equal(pending.connectRun.invocationId,null);
node.close();
node=start();
offline=false;
await reconcileDispatches(env);
const recovered=await getWorkItem(item.id);
assert.ok(recovered.dispatchRunId, JSON.stringify(recovered));
assert.equal(recovered.connectRun.invocationId,recovered.dispatchRunId);
assert.equal(recovered.connectRun.attemptId,pending.connectRun.attemptId);
await dispatchWorkItem(item.id,context);
await reconcileDispatches(env);
assert.equal(submits,1);
console.log('PASS lost response and restart, original invocation recovered without second POST');
const {createDispatchRouter}=await import(base+'/apps/server/src/routes/dispatch.ts');
env.X_TINKER_CONNECT_APPROVAL_TOKEN=reviewToken;
const router=createDispatchRouter(env);
const review=(patch={},auth=reviewToken)=>router.request('/approval',{
  method:'POST', headers:{authorization:'Bearer '+auth,'content-type':'application/json'},
  body:JSON.stringify({provider,resource,harness:'codex',publish:true,stage:'execute',
    connection:recovered.connectRun.connection,approvalId:recovered.connectRun.approvalId,
    workItemId:item.id,attemptId:recovered.connectRun.attemptId,invocationId:recovered.dispatchRunId,
    revision:item.commitSha,...patch})
});
assert.equal((await review({},token)).status,401);
assert.equal((await review()).status,200);
for(const patch of [{connection:'other'},{revision:'b'.repeat(40)},{provider:'other'},{approvalId:'other'}])
  assert.equal((await review(patch)).status,403);
await updateConfig(dir,c=>{c.projects.find(p=>p.id==='demo').namespaceId='other'});
assert.equal((await review()).status,403);
await updateConfig(dir,c=>{delete c.projects.find(p=>p.id==='demo').namespaceId});
assert.equal((await review()).status,200);
const candidate={branch:'x-tinker/fix/'+item.id,commitSha:'e'.repeat(40)};
assert.equal((await review({...candidate,stage:'draft'})).status,403);
assert.equal((await review({...candidate,stage:'push',branch:'main'})).status,403);
assert.equal((await review({...candidate,stage:'push'})).status,200);
assert.equal((await review({...candidate,stage:'draft',commitSha:'f'.repeat(40)})).status,403);
assert.equal((await review({...candidate,stage:'draft'})).status,200);
assert.equal((await review({...candidate,stage:'push'})).status,403);
await db.update(workItems).set({title:'edited'});
await db.update(workItems).set({title:'test'});
assert.equal((await review({...candidate,stage:'draft'})).status,403);
console.log('PASS approval check, token separation, scope and irreversible edit invalidation');
// Only the forge API and agent executable are simulated. Use a temporary bare Git remote.
const [canary]=await db.insert(workItems).values({projectId:'demo',title:'canary',source:'ci_run',
  status:'approved',policy:'approve',remote,branch:'main',commitSha:sha,repositoryId:'101',
  url:remote+'/actions/runs/2',idempotencyKey:'ci:101:2'}).returning();
const accepted=await dispatchWorkItem(canary.id,context);
assert.ok(accepted.runId);
assert.equal(submits,2);
let draft=null,pushes=0;
const publisher={
  target:'temporary-repo',
  async head(branch){return git('--git-dir='+bare,'for-each-ref','--format=%(objectname)','refs/heads/'+branch)||null;},
  async push(row){
    pushes++;
    git('--git-dir='+dir+'/repairs/'+accepted.runId+'/git','push',bare,row.commitSha+':refs/heads/'+row.branch);
    throw Error('lost push response');
  },
  async findDraft(){return draft;},
  async createDraft(row){
    assert.equal(draft,null);
    draft={invocationId:accepted.runId,head:row.branch,base:row.base,commitSha:row.commitSha,draft:true,url:remote+'/pull/1'};
  },
};
const run=()=>runLocalRepair({stateDir:dir,policyFile,nodeId:provider,invocationId:accepted.runId,reserved:[]},publisher);
assert.equal((await run()).status,'paused');
assert.equal(pushes,1);
node.close();
config.rollout.mode='drain';
writeFileSync(policyFile,JSON.stringify(config),{mode:0o600});
node=start();
await assert.rejects(connectRepair(manifest,session,transport));
assert.equal((await run()).status,'succeeded');
assert.equal(pushes,1);
assert.equal(git('--git-dir='+bare,'show',draft.commitSha+':file'),'fixed');
console.log('PASS isolated Agent, approval checks, local Git push, lost response and simulated draft');
await updateConfig(dir,c=>{c.projects.find(p=>p.id==='demo').executionMode='off'});
const [blocked]=await db.insert(workItems).values({projectId:'demo',title:'stopped',source:'ci_run',
  status:'approved',policy:'approve',remote,branch:'main',commitSha:'c'.repeat(40),repositoryId:'101',
  url:remote+'/actions/runs/3',idempotencyKey:'ci:101:3'}).returning();
assert.equal((await dispatchWorkItem(blocked.id,context)).dispatched,false);
assert.equal(submits,2);
const {createWebhookRouter}=await import(base+'/apps/server/src/routes/webhooks.ts');
const {loadWebhookConnections}=await import(base+'/apps/server/src/repository-events/connections.ts');
const webhookEnv={TEST_SECRET:randomUUID(),X_TINKER_WEBHOOK_CONNECTIONS:JSON.stringify([{
  id:'local',provider:'github',secretEnv:'TEST_SECRET',repositories:[{repositoryId:'101',projectId:'demo'}]
}])};
const webhook=createWebhookRouter(loadWebhookConnections(webhookEnv));
const output={prUrl:draft.url,commitSha:draft.commitSha};
const body=JSON.stringify({action:'closed',repository:{id:101,full_name:'example/demo'},
  pull_request:{id:88,number:1,merged:false,title:'Draft',html_url:output.prUrl,
  head:{ref:'x-tinker/fix/'+canary.id,sha:output.commitSha}}});
const receipt=await webhook.request('/local',{method:'POST',headers:{
  'Content-Type':'application/json','X-GitHub-Delivery':randomUUID(),'X-GitHub-Event':'pull_request',
  'X-Hub-Signature-256':'sha256='+createHmac('sha256',webhookEnv.TEST_SECRET).update(body).digest('hex'),
},body});
assert.equal(receipt.status,202);

await reconcileDispatches(env);
const closed=await getWorkItem(canary.id);
assert.equal(closed.status,'pr_closed');
assert.equal(closed.prUrl,output.prUrl);
assert.equal(closed.resultSha,output.commitSha);
assert.equal(submits,2);
console.log('PASS disable prevents new work and reconciles existing run with simulated draft closure');
const references=await client.references(accepted.runId);
assert.deepEqual(references.map(r=>r.kind).sort(),['trace','workspace']);
assert(!JSON.stringify(references).includes(dir));
node.close();
config.registrations[0].scopes=config.registrations[0].scopes.filter(s=>s!=='invocations.references.read');
node=start();
await assert.rejects(client.references(accepted.runId));
console.log('PASS drain and live reference permission revocation');
await client.disable();
await assert.rejects(client.preflight());
assert.equal((await second.preflight('codex',false)).allowed,true);
node.close();
await db.$client.close();
console.log('PASS x-tinker + x-connect SDK + x-arbiter preflight, isolation and revocation');
JS
bun --conditions=source "$tmp/test.mjs" "$tmp" "$(realpath "$connect")" "$(realpath "$arbiter")" "$PWD"
