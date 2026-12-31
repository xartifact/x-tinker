// Run only against a disposable local Docker image. All forge requests stay inside the fixture.
const { chromium } = require(process.env.PLAYWRIGHT_CORE || "playwright-core");
const { execFileSync } = require("node:child_process");
const { randomUUID, randomBytes } = require("node:crypto");
const assert = require("node:assert/strict");
const wait = require("node:timers/promises").setTimeout;
const docker = (...args) =>
  execFileSync("docker", args, { encoding: "utf8" }).trim();

async function run() {
  const token = randomUUID();
  const itemId = randomUUID();
  const otherId = randomUUID();
  const attemptId = randomUUID();
  const fixture = `
 let probes=0, connected=false, unavailable=true;
 const issuer="https://connect.example", provider="node-a", instance="tinker-a";
 globalThis.fetch=async (url,init)=>{
   const u=new URL(url);
   if(u.origin===issuer) {
     if(u.pathname==="/.well-known/x-artifact.json" && !init.headers.authorization)
       return Response.json({application:"x-arbiter",instance:provider,issuer,protocols:["1.0"],api:issuer+"/connect/v1"});
     if(init.headers.authorization!=="Bearer connect-fixture") throw Error("Missing auth");
     const capability="repository.repair";
     switch(u.pathname){
       case "/connect/v1/invocations/inv_1/references":
         if(init.headers["X-Connect-Connection"]!=="binding" || await Bun.file("/tmp/denied").exists())
           return new Response(null,{status:403});
         return Response.json({provider,connection:"binding",invocationId:"inv_1",
           references:[{kind:"trace",id:"trace-demo"}]});
       case "/connect/v1/capabilities":
         if(unavailable){ unavailable=false; return new Response(null,{status:503}); }
         return Response.json([{capability,versions:["1.0"]}]);
       case "/connect/v1/resources": return Response.json(["repo"]);
       case "/connect/v1/connections":
         connected=true;
         return Response.json({provider,instance,capability,id:"binding",version:"1.0",protocol:"1.0",
           scopes:["repository.repair.invoke","invocations.read","repository.repair.publish"],resources:["repo"]},{status:201});
       case "/connect/v1/repair/preflight":
         if(await Bun.file("/tmp/no-publish").exists()) return new Response(null,{status:403});
         if(connected) return Response.json({provider,...JSON.parse(init.body),allowed:true});
         throw Error("Disconnected");
       case "/connect/v1/connections/binding":
         if(init.method!=="DELETE") throw Error("Unexpected method");
         connected=false;
         return new Response(null,{status:204});
     }
   }
   if(u.origin!=="https://node.example" || u.pathname!=="/v1/dispatch/capabilities" ||
      init.headers.authorization!=="Bearer fixture-token") throw Error("Unexpected request");
   return Response.json({nodeId:await Bun.file("/tmp/replacement").exists()?"node-2":"node-1",dispatchVersion:1,
     features: ++probes===1 ? [] : ["node-binding","durable-idempotency","attempt-lookup","run-lookup"]});
 };
 await import("./src/index.ts");
 const {getDb,workItems} = await import("@xartifact/x-tinker-db");
 await getDb().insert(workItems).values({
   id:"${itemId}",projectId:"demo",source:"ci_run",status:"running",policy:"approve",
   idempotencyKey:"fixture",title:"Recover build",url:"",dispatchAttemptId:"${attemptId}",
   connectRun:{provider,instance,origin:issuer,connection:"binding",resource:"repo",harness:"codex",
     approvalId:"a".repeat(64),namespaceId:"default",remote:"https://github.com/team/demo",sourceSha:"d".repeat(40),
     revision:0,phase:"pending",attemptId:"${attemptId}",invocationId:null}
 });
 await getDb().insert(workItems).values({
   id:"${otherId}",projectId:"readonly",source:"ci_run",status:"failed",policy:"approve",
   idempotencyKey:"fixture2",title:"Reference",url:"",dispatchAttemptId:"${attemptId}",dispatchRunId:"inv_1",
   connectRun:{provider,instance,origin:issuer,connection:"binding",resource:"repo",harness:"codex",
     approvalId:"b".repeat(64),namespaceId:"default",remote:"https://github.com/team/demo",sourceSha:"d".repeat(40),
     revision:3,phase:"failed",attemptId:"${attemptId}",invocationId:"inv_1"}
 });`;
  const container = docker(
    "run",
    "--pull=never",
    "--rm",
    "-d",
    "-p",
    "127.0.0.1::3200",
    "-e",
    "X_TINKER_CREDENTIAL_KEY=" + randomBytes(32).toString("hex"),
    "-e",
    "X_TINKER_ADMIN_TOKEN=" + token,
    "-e", "X_TINKER_ARBITER_TOKEN=fixture-token",
    "-e", "X_TINKER_DISPATCH_SECRET=fixture-secret",
    "-e", "X_TINKER_CONNECT_TOKEN_DEMO=connect-fixture",
    "-e", "X_TINKER_CONNECT_TARGETS=" + JSON.stringify(["demo", "readonly"].map(projectId => ({
      projectId,namespaceId:"default",origin:"https://connect.example",provider:"node-a",
      instance:"tinker-a",remote:"https://github.com/team/demo",resource:"repo",harness:"codex",publish:projectId === "demo",
      tokenEnv:"X_TINKER_CONNECT_TOKEN_DEMO",
    }))),
    process.argv[2],
    "bun",
    "-e",
    fixture,
  );
  let browser;
  try {
    const origin = "http://" + docker("port", container, "3200/tcp");
    for (let n = 0; n < 60; n++) {
      if (
        await fetch(origin + "/health")
          .then((r) => r.ok)
          .catch(() => false)
      )
        break;
      await wait(250);
    }
    const post = async (method, input) => {
      const response = await fetch(origin + "/trpc/" + method, {
        method: "POST",
        headers: {
          Authorization: "Bearer " + token,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(input),
      });
      assert(response.ok, method);
      return (await response.json()).result.data;
    };
    await post("projects.create", {
      id: "demo",
      name: "Demo",
      repo: { remote: "https://github.com/team/demo", projectPath: "" },
    });
    await post("projects.create", {
      id: "readonly",
      name: "Read only",
      repo: { remote: "https://github.com/team/demo", projectPath: "" },
    });
    browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
    const p = await browser.newPage({ viewport: { width: 320, height: 800 } });
    p.setDefaultTimeout(6000);
    const exact = (text) => p.getByText(text, { exact: true });
    await post("appConfig.updateSettings", {server:{execution:{
      arbiterUrl:"https://node.example",runRoot:"/jobs",harness:"codex",
    }}});
    await p.goto(origin + "/projects?projectId=demo");
    await p.fill("[name=token]", token);
    await p.press("[name=token]", "Enter");
    await exact("可选集成").click();
    const panel = p.getByRole("region", {name:"App Connect"});
    await panel.getByText("连接并检查").click();
    await panel.getByRole("alert").waitFor();
    await panel.getByText("连接并检查").click();
    await panel.getByText("权限检查通过。").waitFor();
    await panel.getByText(/node-a · repo · codex/).waitFor();
    assert(await panel.evaluate(el => el.scrollWidth <= el.clientWidth));
    await panel.getByText("检查权限",{exact:true}).click();
    await panel.getByText("权限检查通过。").waitFor();
    const dialog = p.getByRole("dialog");
    const save = dialog.getByRole("button", {name:"保存更改"});
    docker("exec", container, "touch", "/tmp/no-publish");
    const deniedSwitch = await fetch(origin + "/trpc/projects.update", {
      method:"POST", headers:{authorization:"Bearer " + token, "content-type":"application/json"},
      body:JSON.stringify({id:"demo", executionMode:"connect", selectedConnectionId:"binding"}),
    });
    assert.equal(deniedSwitch.status, 412);
    docker("exec", container, "rm", "/tmp/no-publish");
    await exact("执行环境").click();
    const app = dialog.getByRole("radio", {name:"App Connect"});
    assert(await dialog.getByRole("radio", {name:"不派发"}).isChecked());
    assert(!(await app.isChecked()));
    await app.focus();
    await p.keyboard.press("Space");
    assert(await app.isChecked());
    await save.press("Enter");
    await dialog.waitFor({state:"hidden"});
    await exact("App Connect · node-a · repo · codex").waitFor();
    await panel.getByText("断开并停止派发",{exact:true}).click();
    await panel.getByText("已断开连接。").waitFor();
    console.log("PASS App Connect unavailability, binding, preflight and revocation");
    await exact("执行环境").click();
    assert(await dialog.getByRole("radio", {name:"不派发"}).isChecked());
    await dialog.getByText("可选 · x-arbiter").click();
    await dialog.getByRole("radio", {name:"共享执行环境"}).check();
    await dialog.getByText(/节点缺少持久化/).waitFor();
    assert(await save.isDisabled());
    await dialog.getByText("重新检查节点").click();
    await dialog.getByText(/支持运行查询和重复派发保护 · node-1/).waitFor();
    assert(await save.isEnabled());
    assert(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth));
    await save.click();
    await dialog.waitFor({state:"hidden"});
    await p.reload();
    await p.fill("[name=token]", token);
    await p.press("[name=token]", "Enter");
    await exact("执行环境").click();
    await dialog.getByText(/支持运行查询和重复派发保护 · node-1/).waitFor();
    docker("exec", container, "touch", "/tmp/replacement");
    await dialog.getByText("重新检查节点").click();
    await dialog.getByText(/保存将替换原节点 · node-1/).waitFor();
    await dialog.getByText(/支持运行查询和重复派发保护 · node-2/).waitFor();
    console.log("PASS 320px incompatible node, retry, save and reload");
    await p.goto(origin + "/projects?projectId=readonly");
    await p.fill("[name=token]", token);
    await p.press("[name=token]", "Enter");
    await exact("可选集成").click();
    await panel.getByText("连接并检查").click();
    await panel.getByText("权限检查通过。").waitFor();
    await exact("执行环境").click();
    await dialog.getByText(/需要发布权限/).waitFor();
    assert(await app.isDisabled());
    assert(await dialog.getByRole("radio", {name:"不派发"}).isChecked());
    console.log("PASS App Connect without publishing permission cannot become executor");
    await p.goto(origin + "/work/" + otherId);
    await p.fill("[name=token]", token);
    await p.press("[name=token]", "Enter");
    await exact("查看协作标识").click();
    await exact("trace-demo").waitFor();
    await exact("收起协作标识").click();
    docker("exec", container, "touch", "/tmp/denied");
    await exact("查看协作标识").click();
    await panel.getByText(/无法读取协作标识/).waitFor();
    assert.equal(await exact("trace-demo").count(), 0);
    console.log("PASS reference disclosure rechecks permission");
    await p.goto(origin + "/work/" + itemId);
    await p.fill("[name=token]", token);
    await p.press("[name=token]", "Enter");
    await panel.getByText(/按尝试 ID 核对/).waitFor();
    await panel.getByText(attemptId).waitFor();
    await panel.getByText("尚未收到").waitFor();
    for (const width of [320,768,1440]) {
      await p.setViewportSize({width,height:800});
      assert(await panel.evaluate(el => el.scrollWidth <= el.clientWidth), "Run details overflow at " + width);
      assert(await p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "Page overflow at " + width);
    }
    console.log("PASS App Connect keyboard selection, unknown invocation and identifiers at three widths");
  } finally {
    await browser?.close();
    docker("rm", "-f", container);
  }
}
run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
