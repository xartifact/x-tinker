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
  const fixture = `
 let failed=false, overflow=true;
 const updated_at = new Date().toISOString();
 globalThis.fetch=async (url,init)=>{
 const u=new URL(url);
 if(u.host!=="api.github.com")throw Error("Unexpected request");
 if(u.pathname==="/user")return Response.json({id:1});
 if(u.pathname==="/repos/team/demo")return Response.json({id:70,full_name:"team/demo",default_branch:"main"});
 const row={id:22,number:7,updated_at,state:"open",title:"Queue recovery",html_url:"https://github.com/team/demo/issues/7"};
 if(u.pathname==="/repos/team/demo/issues/7")return Response.json(row);
 if(u.pathname==="/repos/team/demo/issues"){
 if(overflow && init.headers.Authorization==="Bearer second-fixture"){
  if(u.searchParams.get("page")==="20")overflow=false;
  return Response.json([row],{headers:{"x-next-page":"1"}})
 }
 if(!failed){failed=true;return new Response(null,{status:429})}
 return Response.json([row,{...row,id:23,number:8,title:"Review changes",state:"closed",html_url:"https://github.com/team/demo/pull/8",pull_request:{merged_at:updated_at}}])
 }
 throw Error("Unexpected path");
 };
 await import("./src/index.ts");`;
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
    browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
    const p = await browser.newPage({ viewport: { width: 320, height: 800 } });
    p.setDefaultTimeout(6000);
    const exact = (text) => p.getByText(text, { exact: true });
    await p.goto(origin + "/repository-events");
    await p.fill("[name=token]", token);
    await p.press("[name=token]", "Enter");
    await exact("从仓库同步").click();
    await p.getByLabel("同步项目").selectOption("demo");
    await exact("管理项目凭据").waitFor();
    const { id, revision } = await post("credentials.save", {
      host: "github.com",
      name: "Demo",
      source: { kind: "managed", token: "fixture-only" },
      projects: [{ projectId: "demo", path: "team/demo" }],
      expiresAt: null,
    });
    await post("credentials.check", { id, projectId: "demo" });
    await p.reload();
    await wait(700);
    if (await p.locator("[name=token]").count()) {
      await p.fill("[name=token]", token);
      await p.press("[name=token]", "Enter");
    }
    await exact("从仓库同步").click();
    await p.getByLabel("同步项目").selectOption("demo");
    await exact("立即同步").click();
    await exact("平台已限流，请稍后重试。").waitFor();
    await exact("重试同步").click();
    await exact("新增 2 · 更新 0 · 跳过 0").first().waitFor();
    await p.getByText("Queue recovery").first().waitFor();
    await p.getByText("Review changes").first().waitFor();
    const mode = p.getByLabel("同步范围");
    await mode.selectOption("issue");
    const ref = p.getByLabel("编号或本仓库链接");
    await ref.fill("https://github.com/other/demo/issues/7");
    assert(await exact("立即同步").isDisabled());
    await ref.fill("https://github.com/team/demo/issues/7");
    await exact("立即同步").click();
    await exact("新增 0 · 更新 0 · 跳过 1").first().waitFor();
    await mode.selectOption("history");
    await p.getByText(/最近同步/).click();
    for (const width of [320, 768, 1280]) {
      await p.setViewportSize({ width, height: 850 });
      assert(
        await p.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      );
      if (process.env.UI_SHOTS)
        await p.screenshot({
          path: process.env.UI_SHOTS + "/sync" + width + ".png",
        });
    }
    if (process.env.AXE_CORE) {
      await p.addScriptTag({ path: process.env.AXE_CORE });
      const errors = await p.evaluate(async () =>
        (
          await window.axe.run({
            runOnly: {
              type: "tag",
              values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"],
            },
          })
        ).violations.map((v) => [v.id, v.nodes.map((n) => n.target)]),
      );
      assert.deepEqual(errors, []);
    }
    const other = await post("credentials.save", {
      host: "github.com",
      name: "Extra",
      source: { kind: "managed", token: "second-fixture" },
      projects: [{ projectId: "demo", path: "team/demo" }],
      expiresAt: null,
    });
    await post("credentials.check", { id: other.id, projectId: "demo" });
    await post("credentials.revoke", { id, revision });
    await mode.selectOption("incremental");
    await exact("立即同步").click();
    await exact("原授权已变化，请重新选择凭据。").waitFor();
    assert(await exact("立即同步").isDisabled());
    assert.equal(await p.getByText(/最近同步/).count(), 0);
    const grantSelect = p.getByLabel("仓库凭据");
    assert.equal(await grantSelect.inputValue(), "");
    await grantSelect.selectOption({ index: 1 });
    await p.getByText(/首次同步最近 30 天/).waitFor();
    await exact("立即同步").click();
    await p.getByText(/超过分页上限/).waitFor();
    const segment = p.getByLabel("每次同步时长");
    await segment.selectOption("1440");
    await exact("立即同步").click();
    await exact("本段已完成，仍有后续时间段。").waitFor();
    await exact("继续同步").click();
    await p.getByText(/增量已同步至/).waitFor();
    await segment.selectOption("0");
    await exact("立即同步").click();
    await exact("新增 0 · 更新 0 · 跳过 2").first().waitFor();
    await p.getByText(/最近同步 · Extra/).waitFor();
    console.log(
      "PASS empty, rate limit, retry, import, scoped URL, duplicate, history and responsive sync",
    );
  } finally {
    await browser?.close();
    docker("rm", "-f", container);
  }
}
run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
