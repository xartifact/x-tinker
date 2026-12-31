// node scripts/test-console.cjs <local image> with Playwright Core and Chromium installed.
// Exercise only a new disposable instance. UI_DIST can point at a separate Vite build.
const { chromium } = require(process.env.PLAYWRIGHT_CORE || "playwright-core");
const { execFileSync } = require("node:child_process");
const { randomUUID, createHmac } = require("node:crypto");
const assert = require("node:assert/strict");
const { resolve } = require("node:path");
const wait = require("node:timers/promises").setTimeout;
const docker = (...args) => execFileSync("docker", args, { encoding: "utf8" }).trim();

async function run() {
  const token = randomUUID();
  const webhookSecret = randomUUID();
  const connections = JSON.stringify([{ id: "isolated", provider: "github", secretEnv: "FIXTURE_SECRET",
    repositories: [{ repositoryId: "451", projectId: "SDK.Example-1" }] },
    { id: "secondary", provider: "github", secretEnv: "FIXTURE_SECRET",
      repositories: [{ repositoryId: "452", projectId: "SDK.Example-1" }] },
    { id: "reference", provider: "gitlab", instanceUrl: "https://gitlab.example.org", secretEnv: "FIXTURE_SECRET",
      repositories: [{ repositoryId: "17", projectId: "fleet-10" }] }]);
  const image = process.argv[2];
  assert(image && !image.startsWith("-"), "Pass a local x-tinker image");
  const mount = process.env.UI_DIST ? ["-v", resolve(process.env.UI_DIST) + ":/app/apps/ui/dist:ro"] : [];
  const id = docker("run", "--pull=never", "-d", "--rm", "-p", "127.0.0.1::3200", ...mount,
    "-e", "X_TINKER_WEBHOOK_PUBLIC_URL=https://hooks.example.org",
    "-e", "X_TINKER_WEBHOOK_CONNECTIONS=" + connections, "-e", "FIXTURE_SECRET=" + webhookSecret,
    "-e", "X_TINKER_ADMIN_TOKEN=" + token, image);
  let browser;
  try {
    const url = "http://" + docker("port", id, "3200/tcp");
    for (let i = 0; i < 60; i++) {
      if (await fetch(url + "/health").then(r => r.ok).catch(() => false)) break;
      await wait(250);
    }
    browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, reducedMotion: "reduce" });
    page.setDefaultTimeout(7500);
    const errors = [];
    async function audit(name) {
      if (!process.env.AXE_CORE) return;
      const violations = await page.evaluate(async () => {
        const result = await window.axe.run({ runOnly: {
          type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"],
        } });
        return result.violations.map(v => [v.id, v.nodes.map(n => n.target)]);
      });
      assert.deepEqual(violations, [], name + " accessibility");
    }
    page.on("pageerror", e => errors.push(e.message));
    const exact = text => page.getByText(text, { exact: true });
    const nav = path => page.locator("nav a").filter({ visible: true })
      .and(page.locator('a[href="' + path + '"], a[href^="' + path + '?"]'));
    async function check(name) {
      await page.locator("main h1").waitFor();
      await page.evaluate(() => document.fonts.ready);
      assert.equal(await page.locator("nav:first-of-type").first().locator('[aria-current="page"]').count(), 1, name);
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), name + " overflow");
      if (process.env.UI_SHOTS) await page.screenshot({ path: resolve(process.env.UI_SHOTS, "xt" + name + ".png") });
    }
    if (process.env.AXE_CORE) await page.addInitScript({ path: process.env.AXE_CORE });
    await page.goto(url);
    await audit("login");
    const input = page.locator('[name="token"]');
    await input.fill("invalid");
    await input.press("Enter");
    await page.getByRole("alert").waitFor();
    await input.fill(token);
    await input.press("Enter");
    await page.goto(url + "/old-queue");
    await input.fill(token);
    await input.press("Enter");
    await exact("找不到页面").waitFor();
    await audit("missing page");
    await exact("返回首页").click();
    const projectModule = "**/assets/projects-*.js";
    await page.route(projectModule, async route => { await wait(900); await route.abort(); });
    await exact("打开项目设置").click();
    await exact("正在加载页面…").waitFor();
    await exact("页面打开失败").waitFor();
    await audit("module failure");
    await page.unroute(projectModule);
    await exact("重新加载").click();
    await input.fill(token);
    await input.press("Enter");
    await exact("新建项目").first().click();
    await page.locator("#new-project").fill("demo");
    await audit("new project");
    await exact("创建项目").click();
    await exact("项目已创建。").waitFor();
    await check("catalog");
    await page.setViewportSize({ width: 320, height: 760 });
    const pickerInventory = "**/trpc/*credentials.list*";
    const pickerList = "**/trpc/*credentials.repositories*";
    const fixtures = ["gitlab", "gitea"].map(provider => ({
      id: randomUUID(), name: "Team", provider, host: provider + ".example.org",
      namespace: "organization-with-a-long-namespace", revision: 1, projects: [],
    }));
    let slowInventory = false;
    await page.route(pickerInventory, async route => {
      const response = await route.fetch();
      const batch = await response.json();
      const paths = new URL(route.request().url()).pathname.split("/").pop().split(",");
      batch[paths.indexOf("credentials.list")].result.data.entries = fixtures;
      if (slowInventory) await wait(750);
      await route.fulfill({ response, json: batch });
    });
    const pickedRemote = "https://gitea.example.org/organization-with-a-long-namespace/sample.git";
    const pageReads = [];
    await page.route(pickerList, async route => {
      const args = route.request().postDataJSON()[0];
      assert.equal(args.id, fixtures[1].id);
      pageReads.push(args.page);
      const data = args.page === 1 ? { status: "browsed", items: [], nextPage: 2 }
        : pageReads.length === 2 ? { status: "unavailable", items: [], nextPage: null }
        : { status: "browsed", items: [{ remote: pickedRemote, path: fixtures[1].namespace + "/sample", repositoryId: "83" }], nextPage: null };
      await route.fulfill({ json: [{ result: { data } }] });
    });
    const pickerDialog = page.getByRole("dialog");
    const seed = page.locator("#new-project");
    const sourceButton = pickerDialog.getByRole("button", { name: /Team.*gitea.example.org/ });
    await exact("新建项目").first().click();
    await seed.fill("initial");
    await sourceButton.click();
    await exact("本页没有匹配的仓库").waitFor();
    await exact("下一页").click();
    await exact("无法验证服务").waitFor();
    await pickerDialog.getByRole("button", { name: "重试" }).click();
    const candidate = pickerDialog.getByRole("button", { name: /namespace\/sample/ });
    await candidate.waitFor();
    await page.waitForFunction(() => document.activeElement?.textContent?.startsWith("第 2 页"));
    assert.deepEqual(pageReads, [1, 2, 2]);
    assert(await pickerDialog.evaluate(el => el.scrollWidth <= el.clientWidth));
    await check("picker");
    await audit("repository page recovery");
    slowInventory = true;
    await page.keyboard.press("Tab");
    assert(await candidate.evaluate(el => document.activeElement === el));
    await page.keyboard.press("Enter");
    await exact("正在核对授权…").waitFor();
    assert(await exact("创建项目").isDisabled());
    await seed.fill("manual-choice");
    await wait(950);
    assert.equal(await seed.inputValue(), "manual-choice");
    slowInventory = false;
    await candidate.click();
    await page.waitForFunction(value => document.activeElement?.value === value, pickedRemote);
    await page.keyboard.press("Escape");
    await exact("仓库地址").click();
    await sourceButton.click();
    await exact("下一页").click();
    await candidate.waitFor();
    fixtures[1].revision++;
    await candidate.click();
    await pickerDialog.getByRole("alert").filter({ hasText: "凭据已变更" }).waitFor();
    assert.equal(await pickerDialog.locator('[name="remote"]').inputValue(), "");
    await sourceButton.click();
    await exact("下一页").click();
    await candidate.click();
    await page.waitForFunction(value => document.activeElement?.value === value, pickedRemote);
    await exact("ID 83").waitFor();
    await page.keyboard.press("Escape");
    await page.unroute(pickerInventory);
    await page.unroute(pickerList);
    await page.setViewportSize({ width: 1280, height: 800 });
    const r = await page.request.post(url + "/api/events", { data: {
      projectId: "demo", errorType: "TypeError", message: "Payment view failed",
      stackTrace: "PaymentView.render (view.ts:20)", timestamp: new Date().toISOString(),
    } });
    assert.equal(r.status(), 202);
    for (let i = 0; i < 51; i++) {
      const more = await page.request.post(url + "/api/events", { data: {
        projectId: "demo", errorType: "TypeError", message: "Newer event " + i,
        stackTrace: "at render", timestamp: new Date().toISOString(),
      } });
      assert.equal(more.status(), 202);
    }
    const cli = (...args) => JSON.parse(execFileSync("bun", [resolve(__dirname, "../packages/cli/src/index.ts"), ...args], {
      encoding: "utf8", env: { ...process.env, X_TINKER_ADMIN_TOKEN: token, X_TINKER_URL: url },
    }));
    assert.equal(cli("event", "list", "runtime", "--search", "payment VIEW").length, 1);
    const searched = [];
    page.on("request", request => {
      if (/trpc\/.*(work|repositoryEvents)\.page/.test(request.url()) &&
          /private-miss|#9|%239/.test(request.url() + request.postData())) searched.push(request);
    });
    const queries = [];
    page.on("request", request => {
      if (request.url().includes("/trpc/events.page")) queries.push(request);
    });
    await nav("/").first().click();
    await exact("已加载 50 条，还有更多结果").waitFor();
    assert.equal(await exact("Payment view failed").count(), 0);
    const search = page.getByRole("searchbox");
    const session = await page.context().newCDPSession(page);
    await search.focus();
    await session.send("Input.imeSetComposition", { text: "zhong", selectionStart: 5, selectionEnd: 5 });
    await wait(400);
    assert.equal(await search.inputValue(), "zhong");
    assert(await exact("已加载 50 条，还有更多结果").isVisible());
    assert(!queries.some(q => q.postData()?.includes("zhong")));
    await session.send("Input.insertText", { text: "payment VIEW" });
    await session.detach();
    await exact("共 1 条").waitFor();
    await page.getByLabel("按修复状态筛选").selectOption("verified");
    await exact("没有符合条件的事件").waitFor();
    await page.getByLabel("按修复状态筛选").selectOption("unrecorded");
    await exact("Payment view failed").waitFor();
    assert(queries.some(q => q.postData()?.includes("payment VIEW")));
    assert(queries.every(q => q.method() === "POST" && !q.url().includes("payment")));
    await exact("按异常分组").click();
    await exact("共 1 组").waitFor();
    await page.getByRole("button", { name: /展开 1 次异常/ }).click();
    await exact("返回分组").waitFor();
    await exact("共 1 条").waitFor();
    const runtimeUrl = new URL(page.url());
    assert(runtimeUrl.searchParams.get("groupEventId"));
    assert.equal(runtimeUrl.searchParams.get("repairStatus"), "unrecorded");
    assert(!runtimeUrl.href.includes("payment"));
    assert(!await page.evaluate(() => JSON.stringify(history.state).includes("payment")));
    await exact("Payment view failed").click();
    await exact("创建待审批修复").waitFor();
    await audit("runtime detail");
    await page.keyboard.press("Escape");
    const repairFailure = "**/trpc/*events.repair*";
    await page.route(repairFailure, route => route.abort());
    await exact("Payment view failed").click();
    await exact("无法核对关联的修复工作项。").waitFor();
    assert.equal(await exact("创建待审批修复").count(), 0);
    await page.unroute(repairFailure);
    await page.getByRole("dialog").getByRole("button", { name: "重试" }).click();
    let createdId;
    await page.route("**/trpc/*events.createRepair*", async route => {
      const response = await route.fetch();
      createdId = (await response.json())[0].result.data.id;
      await route.abort();
    }, { times: 1 });
    await exact("创建待审批修复").click();
    const detailLink = exact("查看工作项");
    const address = new URL(await detailLink.getAttribute("href"), url);
    assert.match(address.pathname, /^\/work\/[a-f0-9-]{36}$/);
    assert.equal(address.pathname, "/work/" + createdId);
    assert.equal(await exact("创建待审批修复").count(), 0);
    await detailLink.click();
    await exact("批准").waitFor();
    await exact("PaymentView.render (view.ts:20)").waitFor();
    await audit("work detail");
    await exact("返回运行时错误").focus();
    await page.keyboard.press("Enter");
    await exact("返回分组").waitFor();
    await page.waitForFunction(() => document.activeElement.hasAttribute("data-event-id"));
    assert(await exact("Payment view failed").evaluate(el => document.activeElement.contains(el)));
    assert.equal(await search.inputValue(), "payment VIEW");
    assert.equal(page.url(), runtimeUrl.href);
    await page.getByLabel("按项目筛选").selectOption("default");
    await exact("没有符合条件的事件").waitFor();
    assert(!new URL(page.url()).searchParams.has("groupEventId"));
    await page.getByLabel("按项目筛选").selectOption("");
    await exact("共 1 组").waitFor();
    await page.getByRole("button", { name: /展开 1 次异常/ }).click();
    await exact("返回分组").click();
    await exact("共 1 组").waitFor();
    await check("runtimeFilters");
    await audit("runtime filters");
    await page.reload();
    await input.fill(token);
    await input.press("Enter");
    await exact("显示全部事件").waitFor();
    assert.equal(await search.inputValue(), "");
    assert.equal(await page.getByLabel("按修复状态筛选").inputValue(), "unrecorded");
    await exact("清除筛选").click();
    await page.waitForURL(url + "/");
    await exact("已加载 50 条，还有更多结果").waitFor();
    assert(await search.evaluate(el => el === document.activeElement));
    const runtimePage = "**/trpc/*events.page*";
    const pageRequests = [];
    const blockPage = route => {
      pageRequests.push(JSON.parse(route.request().postData())[0].cursor);
      return route.abort();
    };
    await page.route(runtimePage, blockPage);
    await exact("加载更多").focus();
    await page.keyboard.press("Enter");
    await exact("下一页加载失败，已保留当前结果。").waitFor();
    await exact("已加载 50 条，还有更多结果").waitFor();
    assert(pageRequests[0] && pageRequests.every(cursor => cursor === pageRequests[0]));
    assert.equal(await exact("无法加载最新事件。").count(), 0);
    await check("pagination");
    await audit("pagination recovery");
    await page.unroute(runtimePage, blockPage);
    assert(await exact("重试加载下一页").evaluate(el => el === document.activeElement));
    await page.keyboard.press("Enter");
    await exact("共 52 条").waitFor();
    assert.equal(JSON.parse(queries.at(-1).postData())[0].cursor, pageRequests[0]);
    assert.equal(await page.locator("tbody tr").count(), 52);
    assert(await page.locator("tbody tr").nth(50).locator("button").first().evaluate(el => el === document.activeElement));
    await page.setViewportSize({ width: 320, height: 760 });
    const backToFilters = exact("返回筛选区");
    await backToFilters.focus();
    await check("paginationMobile");
    await page.keyboard.press("Enter");
    assert(await search.evaluate(el => el === document.activeElement && el.getBoundingClientRect().top >= 0 &&
      el.getBoundingClientRect().bottom < innerHeight));
    assert.equal(await page.locator("tbody tr").count(), 52);
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goForward();
    await exact("批准").waitFor();
    const historyPanel = page.locator("details").filter({ has: exact("操作历史") }).first();
    await historyPanel.locator("ol li").first().waitFor();
    await exact("操作历史").click();
    const historyFailure = "**/trpc/*work.history*";
    await page.route(historyFailure, route => route.abort());
    await exact("操作历史").click();
    await exact("无法加载工作项操作历史。").waitFor();
    assert.equal(await historyPanel.locator("ol li").count(), 0);
    await page.unroute(historyFailure);
    const olderHistory = "**/trpc/*work.historyPage*";
    let failOlder = true;
    let sample;
    await page.route(olderHistory, async route => {
      const request = new URL(route.request().url());
      const index = request.pathname.split("/").pop().split(",").indexOf("work.historyPage");
      if (JSON.parse(request.searchParams.get("input"))[index].cursor === 101) {
        if (failOlder) return route.abort();
        return route.fulfill({ json: [{ result: { data: { items: [{ ...sample, id: 100 }], nextCursor: null } } }] });
      }
      const response = await route.fetch();
      const body = await response.json();
      sample = body[index].result.data.items[0];
      body[index].result.data = { items: [{ ...sample, id: 101 }], nextCursor: 101 };
      await route.fulfill({ response, json: body });
    });
    await historyPanel.getByRole("button", { name: "重试" }).click();
    await exact("加载更早记录").click();
    await exact("更早记录加载失败，已保留当前记录。").waitFor();
    assert.equal(await historyPanel.locator("ol li").count(), 1);
    failOlder = false;
    await historyPanel.getByRole("button", { name: "重试" }).press("Enter");
    await exact("最新操作在前").waitFor();
    assert(await historyPanel.locator("ol li").nth(1).evaluate(el => el === document.activeElement));
    await check("historyTimeline");
    await audit("history timeline");
    await page.unroute(olderHistory);
    for (const path of [address.pathname + "?projectId=default", "/work/not-a-uuid", "/work/" + randomUUID()]) {
      await page.goto(url + path);
      await input.fill(token);
      await input.press("Enter");
      await exact("当前范围内找不到此工作项。请核对链接或返回工作队列。").waitFor();
      assert.equal(await exact("批准").count(), 0);
    }
    await page.goto(address.href);
    await input.fill(token);
    await input.press("Enter");
    await exact("批准").waitFor();
    assert.equal(new URL(page.url()).searchParams.get("projectId"), "demo");
    await check("queue");
    const staleWork = exact("刷新失败，当前显示上次加载的状态。请重试后再操作。");
    const refreshWork = page.getByRole("button", { name: "刷新工作队列" });
    const failDetail = "**/trpc/*work.get*";
    await page.route(failDetail, route => route.abort());
    await refreshWork.click();
    await staleWork.waitFor();
    assert(await exact("批准").isDisabled());
    assert(await exact("拒绝").isDisabled());
    await page.unroute(failDetail);
    await refreshWork.click();
    await staleWork.waitFor({ state: "hidden" });
    await exact("拒绝").click();
    const rejection = page.getByRole("dialog", { name: "拒绝这条工作项？" });
    await rejection.getByText(address.pathname.split("/").pop()).waitFor();
    assert(await rejection.getByText("取消").evaluate(el => el === document.activeElement));
    await audit("reject confirmation");
    await page.keyboard.press("Escape");
    await rejection.waitFor({ state: "hidden" });
    await page.route("**/trpc/work.approve*", async route => { await wait(400); await route.continue(); });
    await exact("批准").click();
    await exact("正在提交操作…").waitFor();
    await exact("已批准，尚未派发。请查看工作项中的阻塞原因。").waitFor();
    await page.setViewportSize({ width: 320, height: 760 });
    await check("approved");
    await audit("approved");
    // Exercise diagnostic states without dispatching an agent or publishing a change.
    const runId = "worker-" + randomUUID();
    const run = { id: runId, workerId: randomUUID(), name: "Worker " + "N".repeat(72),
      agent: "codex", phase: "failed", base: "a".repeat(40), resultSha: "b".repeat(40),
      updated: new Date().toISOString(), failureReason: "verify", log: [] };
    let runState = "offline";
    const runCommands = [];
    const runFixture = async route => {
      const calls = new URL(route.request().url()).pathname.split("/").pop().split(",");
      if (calls.some(call => ["workers.stop", "workers.reconcile", "workers.resume"].includes(call))) {
        runCommands.push([calls[0], route.request().postDataJSON()[0]]);
        return route.fulfill({ json: [{ result: { data: false } }] });
      }
      if (!calls.includes("work.get") && !calls.includes("workers.history")) return route.fallback();
      if (runState === "offline" && calls.includes("workers.history")) return route.abort();
      const response = await route.fetch();
      const body = await response.json();
      calls.forEach((call, index) => {
        if (call === "work.get") Object.assign(body[index].result.data, { status: runState === "active" ? "running" : "failed", dispatchRunId: runId });
        if (call === "workers.history") body[index].result.data = runState === "missing" ? [] : [
          run, { ...run, id: "worker-prior", log: Array.from({ length: 60 }, (_, i) => "step " + i + " " + "x".repeat(100)) },
        ];
      });
      await route.fulfill({ response, json: body });
    };
    await page.route("**/trpc/**", runFixture);
    await refreshWork.click();
    const runFailure = page.getByRole("alert").filter({ hasText: "无法加载运行记录。" });
    await runFailure.waitFor();
    runState = "missing";
    await runFailure.getByRole("button", { name: "重试" }).click();
    await exact("尚未找到当前运行，请刷新核对。").waitFor();
    await exact(runId).waitFor();
    runState = "ready";
    await exact("刷新运行记录").click();
    const runDetails = exact("运行详情与日志");
    await runDetails.first().click();
    await exact("暂无运行日志。").waitFor();
    await exact(runId).waitFor();
    await exact(run.base).first().waitFor();
    await exact(run.resultSha).first().waitFor();
    await runDetails.nth(1).focus();
    await page.keyboard.press("Enter");
    const logRegion = page.getByRole("region", { name: "运行日志 worker-prior" });
    await logRegion.focus();
    await page.keyboard.press("End");
    await page.waitForFunction(() => document.activeElement.scrollTop > 0);
    assert(await logRegion.evaluate(el => el.scrollWidth <= el.clientWidth));
    await check("runLog");
    await audit("worker diagnostics");
    runState = "active";
    Object.assign(run, { phase: "waiting", failureReason: null, progressStale: true });
    await refreshWork.click();
    const stopRun = exact("终止");
    await stopRun.click();
    const controlDialog = page.getByRole("dialog");
    await controlDialog.getByText(runId, { exact: true }).waitFor();
    assert(await controlDialog.getByText("取消").evaluate(el => document.activeElement === el));
    await check("workerStop");
    await audit("worker stop");
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => document.activeElement?.textContent === "终止");
    await exact("核查后结束").click();
    await controlDialog.getByRole("button", { name: "标记为失败" }).waitFor();
    await page.keyboard.press("Escape");
    assert.equal(runCommands.length, 0);
    await exact("继续发布").click();
    const publishRun = controlDialog.getByText("确认继续发布");
    await publishRun.waitFor();
    run.phase = "editing";
    await controlDialog.getByRole("alert").waitFor({ timeout: 12000 });
    assert(await publishRun.isDisabled());
    await page.keyboard.press("Escape");
    await stopRun.click();
    await controlDialog.getByText("确认终止").click();
    await exact("未确认操作成功，请核对最新运行状态。").waitFor();
    assert.deepEqual(runCommands, [["workers.stop", { id: runId, expectedPhase: "editing" }]]);
    await page.unroute("**/trpc/**", runFixture);
    await refreshWork.click();
    await runDetails.first().waitFor({ state: "detached" });
    await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined }));
    await exact("复制链接").click();
    assert.equal(await page.getByLabel("请选择并复制链接").inputValue(), address.href);
    await check("manual");
    await page.evaluate(() => delete navigator.clipboard);
    await exact("返回工作队列").click();
    await exact("打开项目设置").waitFor();
    await page.getByRole("link", { name: /^查看工作项/ }).click();
    await exact("工作项详情").waitFor();
    await exact("返回工作队列").click();
    const status = page.getByLabel("按状态筛选");
    await status.selectOption("approved");
    await page.waitForURL(u => u.searchParams.get("status") === "approved");
    const source = page.getByLabel("按来源筛选");
    await source.selectOption("runtime");
    await page.waitForURL(u => u.searchParams.get("source") === "runtime");
    const workSearch = page.getByRole("searchbox", { name: "搜索全部工作项" });
    await workSearch.fill("private-miss");
    assert.equal(await exact("拒绝").count(), 0);
    await exact("没有符合条件的工作项").waitFor();
    assert(!page.url().includes("private-miss"));
    await page.getByRole("button", { name: "清空搜索词" }).click();
    assert(await workSearch.evaluate(el => el === document.activeElement && !el.value));
    assert.equal(await source.inputValue(), "runtime");
    assert.equal(await status.inputValue(), "approved");
    await workSearch.fill(createdId.slice(0, 12));
    assert.equal(cli("work", "list", "--search", createdId, "--page").items[0].id, createdId);
    const ledger = cli("work", "history", createdId);
    assert(ledger.length > 1);
    const latest = cli("work", "history", createdId, "--page", "--limit", "1");
    assert.deepEqual(latest.items, ledger.slice(-1));
    const previous = cli("work", "history", createdId, "--cursor", String(latest.nextCursor));
    assert.deepEqual(previous.items[0], ledger.at(-2));
    await page.getByRole("link", { name: /^查看工作项/ }).click();
    await exact("返回工作队列").click();
    await status.waitFor();
    assert.equal(await workSearch.inputValue(), createdId.slice(0, 12));
    assert.equal(await source.inputValue(), "runtime");
    assert.equal(await status.inputValue(), "approved");
    await check("filtered");
    await exact("已批准，尚未派发。请查看工作项中的阻塞原因。").waitFor({ state: "hidden" });
    await status.selectOption("");
    await exact("打开项目设置").waitFor();
    assert.equal(await exact("已批准，尚未派发。请查看工作项中的阻塞原因。").count(), 0);
    await exact("打开项目设置").click();
    await page.locator('button[aria-pressed=true]').filter({ hasText: "demo" }).waitFor();
    const projectWork = page.getByRole("navigation", { name: "按状态查看工作项" });
    const approvedShortcut = projectWork.getByRole("link", { name: /已批准.*1/ });
    await approvedShortcut.waitFor();
    await check("selected");
    await audit("project work shortcuts");
    const failOverview = "**/trpc/*projects.overview*";
    await page.route(failOverview, route => route.abort());
    await page.getByRole("button", { name: "刷新项目统计" }).click();
    await exact("无法加载项目活动统计。").waitFor();
    assert.equal(await projectWork.count(), 0);
    await page.unroute(failOverview);
    await exact("重试").click();
    const catalogQuery = page.getByRole("searchbox", { name: "搜索项目" });
    await catalogQuery.fill("DeMo");
    await approvedShortcut.focus();
    await page.keyboard.press("Enter");
    await page.waitForURL(u => u.pathname === "/work" && u.searchParams.get("projectId") === "demo" &&
      u.searchParams.get("status") === "approved");
    await exact("打开项目设置").waitFor();
    assert.equal(await status.inputValue(), "approved");
    assert.equal(await page.getByLabel("按项目筛选").inputValue(), "demo");
    assert.equal(await page.locator("main [data-page-row]").count(), 1);
    await page.goBack();
    await approvedShortcut.waitFor();
    await page.waitForFunction(() => document.activeElement?.dataset.metric === "status-approved");
    assert.equal(await catalogQuery.inputValue(), "DeMo");
    assert(!page.url().includes("DeMo") && !await page.evaluate(() => JSON.stringify(history.state).includes("DeMo")));
    const workMetric = page.locator('[data-metric="work"]');
    await approvedShortcut.click();
    await status.waitFor();
    // The catalog and metrics may share a batch. Fail only the metrics call.
    await page.route(failOverview, async route => {
      const response = await route.fetch();
      const batch = await response.json();
      const paths = new URL(route.request().url()).pathname.split("/").pop().split(",");
      batch[paths.indexOf("projects.overview")] = { error: {
        message: "Unavailable", code: -32603, data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500 },
      } };
      await route.fulfill({ response, json: batch });
    });
    await page.goBack();
    await exact("无法加载项目活动统计。").waitFor();
    await page.waitForFunction(() => document.activeElement?.dataset.metric === "work");
    await page.unroute(failOverview);
    await exact("重试").click();
    await approvedShortcut.waitFor();
    await workMetric.click();
    await status.waitFor();
    await page.goBack();
    await page.waitForFunction(() => document.activeElement?.dataset.metric === "work");
    assert.equal(await catalogQuery.inputValue(), "DeMo");
    await catalogQuery.fill("");
    await page.locator("header").getByRole("link", { name: "工作队列" }).click();
    await status.waitFor();
    await page.goBack();
    await catalogQuery.waitFor();
    assert.equal(await catalogQuery.inputValue(), "");
    const workerFailure = "**/trpc/*workers.list*";
    let saves = 0;
    page.on("request", r => { if (r.url().includes("projects.update")) saves++; });
    await page.route(workerFailure, route => route.abort());
    const dialog = page.getByRole("dialog");
    const connectionFailure = "**/trpc/*projects.connections*";
    await page.route(connectionFailure, route => route.abort());
    await exact("仓库地址").click();
    const unavailable = dialog.getByText("无法获取连接状态。");
    await unavailable.waitFor();
    const remote = dialog.getByLabel("仓库地址", { exact: true });
    await remote.fill("https://github.com/example/draft");
    await page.unroute(connectionFailure);
    await dialog.getByRole("alert").filter({ hasText: "无法获取连接状态。" }).getByRole("button").click();
    await unavailable.waitFor({ state: "hidden" });
    assert.equal(await remote.inputValue(), "https://github.com/example/draft");
    await dialog.getByText("取消", { exact: true }).click();
    await exact("执行环境").click();
    const retryWorkers = dialog.getByRole("alert").filter({ hasText: "无法加载 Worker 列表。" }).getByRole("button");
    await retryWorkers.waitFor();
    await page.unroute(workerFailure);
    await retryWorkers.click();
    await dialog.getByText("请先配对 Worker，再选择可用的 Agent。").waitFor();
    assert.equal(await dialog.locator("details[open]").count(), 0);
    await check("execution");
    await audit("execution");
    assert.equal(saves, 0, "retry must not save project settings");
    await exact("管理 Worker").click();
    await page.getByLabel("节点名称").waitFor();
    await check("workers");
    await audit("worker settings");
    const workerPanel = page.locator("details").filter({ has: page.getByLabel("节点名称") }).first();
    await page.getByLabel("节点名称").fill("Local verification");
    await exact("生成配对码").click();
    const pairing = page.getByLabel("配对码", { exact: true });
    await pairing.waitFor();
    assert.equal(await pairing.getAttribute("type"), "password");
    await exact("x-tinker worker register " + url).waitFor();
    await audit("pairing prompt");
    await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined }) && true);
    await exact("复制配对码").click();
    await exact("已选中配对码，请手动复制。").waitFor();
    await page.evaluate(() => delete navigator.clipboard);
    await page.waitForFunction(() => {
      const input = document.activeElement;
      return input instanceof HTMLInputElement && input.selectionStart === 0 &&
        input.selectionEnd === input.value.length && input.value.length > 0;
    });
    await exact("Worker 管理").click();
    await pairing.waitFor({ state: "detached" });
    await exact("Worker 管理").click();
    await pairing.waitFor();
    await exact("显示").click();
    await exact("隐藏").click();
    assert.equal(await pairing.getAttribute("type"), "password");
    execFileSync("python3", [resolve(__dirname, "test-worker-terminal.py"), url], {
      input: await pairing.inputValue(), timeout: 30000,
    });
    await workerPanel.getByRole("button", { name: "刷新" }).click();
    await exact("x-tinker worker start").waitFor();
    await pairing.waitFor({ state: "detached" });
    await exact("Local verification").waitFor();
    await check("paired");
    const refreshNodes = workerPanel.getByRole("button", { name: "刷新" });
    const workerId = await workerPanel.locator("code[title]").first().getAttribute("title");
    await page.route(workerFailure, route => route.abort());
    await refreshNodes.click();
    await exact("无法加载节点或配对请求。").waitFor();
    assert.equal(await workerPanel.getByText("撤销", { exact: true }).count(), 0);
    await page.unroute(workerFailure);
    const setDraftRemote = async remote => {
      const saved = await page.request.post(url + "/trpc/projects.update", {
        headers: { authorization: "Bearer " + token }, data: { id: "demo", repo: { remote } },
      });
      assert(saved.ok());
    };
    await setDraftRemote("https://github.com/example/demo.git");
    // Simulate heartbeat changes for the real paired node and a same-name peer.
    let paused = false, nodesDown = false, agentGone = false;
    await page.route(workerFailure, async route => {
      if (nodesDown) return route.abort();
      const response = await route.fetch();
      const batch = await response.json();
      const paths = new URL(route.request().url()).pathname.split("/").pop().split(",");
      const rows = batch[paths.indexOf("workers.list")].result.data;
      const node = rows.find(item => item.id === workerId);
      if (node) {
        rows.push({ ...node, id: randomUUID(), online: true, agents: ["codex"], policy: { codex: "matched" } });
        rows.push({ ...node, id: randomUUID(), name: "Policy check", online: true, agents: ["codex"], policy: { codex: "mismatch" } });
        Object.assign(node, { online: false, agents: paused || agentGone ? [] : ["codex"], pauseReason: paused ? "worker_storage_low" : null });
      }
      await route.fulfill({ response, json: batch });
    });
    await refreshNodes.click();
    const shortId = workerId.slice(0, 8);
    const revokeWorker = workerPanel.getByRole("button", { name: "撤销 Local verification · " + shortId });
    await revokeWorker.waitFor();
    await exact("← 返回项目 demo").click();
    await exact("执行环境").click();
    const agent = dialog.getByRole("radio", { name: "Local verification · " + shortId + " · codex" });
    const deniedAgent = dialog.getByRole("radio", { name: /Policy check/ });
    assert(await deniedAgent.isDisabled());
    await dialog.getByText("x-tinker worker check-policy demo").waitFor();
    await dialog.getByText("本机项目授权匹配").waitFor();
    await dialog.getByText(/节点未上报项目授权/).waitFor();
    const policyHelper = dialog.getByText("生成本机授权草稿", { exact: true });
    await policyHelper.click();
    const localVerify = dialog.getByLabel("节点验证命令", { exact: true });
    await localVerify.fill("pnpm test");
    await localVerify.press("Enter");
    const downloadPolicy = dialog.getByRole("link", { name: "下载授权草稿" });
    await downloadPolicy.scrollIntoViewIfNeeded();
    await check("workerPolicyDraft");
    await audit("worker policy draft");
    const [policyFile] = await Promise.all([page.waitForEvent("download"), downloadPolicy.click()]);
    assert.match(policyFile.suggestedFilename(), /^worker-demo-[a-f0-9]{8}\.json$/);
    const previewCopy = dialog.getByRole("button", { name: /复制命令 1/ });
    const applyCopy = dialog.getByRole("button", { name: /复制命令 2/ });
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: url });
    await previewCopy.click();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "x-tinker worker add-policy " + policyFile.suggestedFilename());
    await localVerify.fill("pnpm test --changed");
    assert.equal(await previewCopy.count(), 0);
    const [secondFile] = await Promise.all([page.waitForEvent("download"), downloadPolicy.click()]);
    assert.notEqual(secondFile.suggestedFilename(), policyFile.suggestedFilename());
    await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined }) && true);
    await applyCopy.click();
    await dialog.getByText("请手动复制下方命令").waitFor();
    assert.equal(await page.evaluate(() => window.getSelection().toString()), "x-tinker worker add-policy " + secondFile.suggestedFilename() + " --apply");
    await page.evaluate(() => delete navigator.clipboard);
    await page.context().clearPermissions();
    await check("workerCommands");
    await audit("worker commands");
    await secondFile.delete();
    const policyData = JSON.parse(require("node:fs").readFileSync(await policyFile.path(), "utf8"));
    assert.deepEqual(policyData, { demo: { remote: "https://github.com/example/demo.git", provider: "github",
      agents: ["codex"], verify: "pnpm test", publish: false } });
    await policyFile.delete();
    await policyHelper.click();
    // The simulated peer is absent on the server, just like a node revoked after the list loaded.
    await dialog.getByRole("radio", { name: /Local verification/ }).last().check();
    await dialog.getByText("保存更改").click();
    await dialog.getByText(/已选 Worker 或 Agent 当前不可用/).waitFor();
    assert(await dialog.getByText("保存更改").isDisabled());
    await agent.check();
    assert.equal(await dialog.getByRole("radio", { name: /Local verification/ }).count(), 2);
    await check("sameName");
    await audit("worker selection");
    await dialog.getByText("保存更改").click();
    await dialog.waitFor({ state: "hidden" });
    await exact("离线 · 任务需等待节点重新连接 · Local verification · " + shortId + " · codex").waitFor();
    const executor = page.getByRole("group", { name: "执行状态与操作" });
    const recheck = executor.getByRole("button", { name: "重新检查" });
    const initialSaves = saves;
    nodesDown = true;
    await recheck.click();
    await executor.getByText(/无法加载 Worker 列表/).waitFor();
    assert.equal(await executor.getByText(/离线/).count(), 0);
    nodesDown = false;
    agentGone = true;
    await recheck.click();
    await executor.getByText(/Agent 不可用/).waitFor();
    await executor.scrollIntoViewIfNeeded();
    await check("executor");
    await audit("executor recovery");
    agentGone = false;
    await recheck.click();
    await executor.getByText(/离线/).waitFor();
    await executor.getByRole("link", { name: "节点管理" }).focus();
    await page.keyboard.press("Enter");
    await page.waitForURL(u => u.searchParams.get("section") === "workers" && u.searchParams.get("projectId") === "demo");
    await refreshNodes.waitFor();
    await exact("← 返回项目 demo").click();
    assert.equal(saves, initialSaves);
    await exact("执行环境").click();
    await agent.waitFor();
    const otherWindow = async executionMode => {
      const response = await page.request.post(url + "/trpc/projects.update", {
        headers: { authorization: "Bearer " + token }, data: { id: "demo", executionMode },
      });
      assert(response.ok());
    };
    await otherWindow("off");
    await dialog.getByText("保存更改").click();
    await dialog.getByText(/执行配置已被其他窗口修改/).waitFor();
    assert(await dialog.getByText("保存更改").isDisabled());
    await dialog.getByText("取消", { exact: true }).click();
    await exact("执行环境").click();
    await agent.check();
    await dialog.getByText("保存更改").click();
    await dialog.waitFor({ state: "hidden" });
    paused = true;
    await exact("执行环境").click();
    await dialog.getByText(/Worker 磁盘空间不足/).waitFor();
    assert(await dialog.getByText("保存更改").isDisabled());
    await exact("管理 Worker").click();
    await page.unroute(workerFailure);
    await setDraftRemote("");
    await refreshNodes.click();
    await workerPanel.getByText(/^codex ·/).waitFor();
    let confirmed = "";
    page.once("dialog", async dialog => { confirmed = dialog.message(); await dialog.accept(); });
    await revokeWorker.click();
    assert(confirmed.includes(workerId));
    await exact("Local verification").waitFor({ state: "detached" });
    await page.getByLabel("节点名称").fill("Discard fixture");
    await exact("生成配对码").click();
    await pairing.waitFor();
    page.once("dialog", dialog => dialog.accept());
    await exact("作废配对码").click();
    await pairing.waitFor({ state: "detached" });
    await exact("配对码已失效或已使用，请核对节点列表。").waitFor();
    const credentials = page.locator("details").filter({ has: exact("凭据管理") }).first();
    await credentials.locator("summary").first().click();
    await credentials.getByRole("button", { name: "添加凭据" }).click();
    const draft = credentials.locator('input[name="name"]');
    await draft.fill("Unsaved credential");
    const readFailure = "**/trpc/*credentials.list*";
    await page.route(readFailure, route => route.abort());
    await exact("刷新凭据").click();
    await exact("无法更新凭据列表，已暂停保存和权限检测。").waitFor();
    assert(await exact("保存凭据").isDisabled());
    await check("credentials");
    await audit("credential recovery");
    await page.unroute(readFailure);
    await credentials.getByRole("button", { name: "重试" }).click();
    await exact("无法更新凭据列表，已暂停保存和权限检测。").waitFor({ state: "hidden" });
    assert.equal(await draft.inputValue(), "Unsaved credential");
    assert(await exact("保存凭据").isEnabled());
    await credentials.locator('[name="expires"]').fill("2020-01-01");
    await exact("保存凭据").click();
    await exact("已过期").waitFor();
    assert(await exact("验证账号").isDisabled());
    await credentials.locator("summary").filter({ hasText: "操作记录" }).click();
    const searchAudit = page.getByRole("searchbox", { name: "搜索凭据操作记录" });
    await searchAudit.fill("UNSAVED 已添加");
    await exact("匹配 1 条").waitFor();
    await check("audit");
    await audit("credential history");
    await searchAudit.fill("missing");
    await exact("没有匹配的操作").waitFor();
    await searchAudit.press("Tab");
    await page.keyboard.press("Enter");
    assert.equal(await searchAudit.inputValue(), "");
    assert(await searchAudit.evaluate(el => el === document.activeElement));
    await exact("匹配 1 条").waitFor();
    const grantRows = Array.from({ length: 201 }, (_, i) => ({
      projectId: "app-" + i, path: "org/repo-" + i, name: "Duplicate", repositoryId: String(10000 + i),
    }));
    const grantFixture = async route => {
      const response = await route.fetch();
      const batch = await response.json();
      const paths = new URL(route.request().url()).pathname.split("/").pop().split(",");
      const inventory = batch[paths.indexOf("credentials.list")].result.data;
      inventory.hosts.find(h => h.host === "github.com").projects = grantRows;
      inventory.hosts.push({ host: "git.example.org", provider: "gitlab", projects: [] });
      inventory.entries.push({
        ...inventory.entries[0], id: randomUUID(), name: "Grant fixture", expiry: null, expiresAt: null,
        projects: [...grantRows.slice(0, 200).map(row => ({ ...row, valid: true })),
          { projectId: "retired", path: "org/old", valid: false }],
      });
      await route.fulfill({ response, json: batch });
    };
    await page.route(readFailure, grantFixture);
    await exact("刷新凭据").click();
    const grantCard = credentials.getByRole("article").filter({ hasText: "Grant fixture" });
    await grantCard.getByRole("button", { name: "管理", exact: true }).click();
    const grantSearch = credentials.getByRole("searchbox", { name: "搜索授权项目" });
    const review = credentials.getByRole("button", { name: "只看已选" });
    const grant = i => credentials.locator('input[name="projects"][value="app-' + i + '"]');
    await credentials.getByText(/1 项旧授权已失效/).click();
    await exact("retired · org/old").first().waitFor();
    await grantSearch.fill("10200");
    assert(await grant(200).isDisabled());
    await grantSearch.fill("APP-199");
    await grant(199).uncheck();
    await grantSearch.fill("ORG/REPO-200");
    await grant(200).check();
    await grantSearch.fill("private-zero");
    await grantSearch.press("Enter");
    await exact("没有匹配的项目").waitFor();
    assert(!page.url().includes("private-zero"));
    await exact("显示全部项目").click();
    assert(await grantSearch.evaluate(el => document.activeElement === el));
    await review.click();
    assert.equal(await credentials.locator('input[name="projects"]').count(), 200);
    assert.equal(await grant(199).count(), 0);
    await grantSearch.fill("app-200");
    await grantSearch.scrollIntoViewIfNeeded();
    await check("grantReview");
    await audit("credential grant review");
    let grantPayload;
    const grantWrite = "**/trpc/*credentials.save*";
    await page.route(grantWrite, async route => {
      grantPayload = route.request().postDataJSON()[0].projects;
      await route.fulfill({ json: [{ result: { data: { id: randomUUID(), revision: 2 } } }] });
    });
    await exact("保存凭据").click();
    await grantSearch.waitFor({ state: "detached" });
    assert.deepEqual(grantPayload, grantRows.filter((_, i) => i !== 199).map(({ name, ...row }) => row));
    await page.unroute(grantWrite);
    await credentials.getByRole("button", { name: "添加凭据" }).click();
    await grant(0).check();
    const hostSelector = credentials.getByLabel("代码托管实例");
    await hostSelector.selectOption("git.example.org");
    await exact("用本机 glab 检查 GitLab").click();
    const labPath = credentials.getByLabel("GitLab 项目路径");
    await labPath.fill("team/project;echo");
    assert.equal(await credentials.getByLabel("只读检查命令").count(), 0);
    await labPath.fill("team/sub/project.git");
    await labPath.press("Enter");
    const labCommand = credentials.getByLabel("只读检查命令");
    assert.equal(await labCommand.inputValue(), "x-tinker connection check-gitlab git.example.org/team/sub/project");
    await exact("复制检查命令").click();
    await credentials.getByText(/命令已复制|已选中命令/).waitFor();
    await check("gitlabCheck");
    await audit("GitLab CLI helper");
    await credentials.getByText(/此实例暂无可授权的项目/).waitFor();
    await hostSelector.selectOption("github.com");
    await labCommand.waitFor({ state: "detached" });
    assert(!await grant(0).isChecked());
    await credentials.getByRole("button", { name: "取消", exact: true }).click();
    await page.unroute(readFailure, grantFixture);
    let recheckReason;
    const accessFixture = async route => {
      const response = await route.fetch();
      const batch = await response.json();
      const paths = new URL(route.request().url()).pathname.split("/").pop().split(",");
      const inventory = batch[paths.indexOf("credentials.list")].result.data;
      const time = new Date().toISOString();
      inventory.entries.push({
        ...inventory.entries[0], id: randomUUID(), name: "Shared fixture", expiry: null, expiresAt: null,
        last: { time, status: "connected" }, accountCheck: { time, status: "connected" },
        projects: [
          { projectId: "demo", valid: true, path: "example/elsewhere", lastCheck: { time, status: "pull" } },
          { projectId: "second", valid: true, path: "example/second", lastCheck: { time, status: "push" } },
        ],
      });
      if (recheckReason) {
        const entry = inventory.entries.at(-1);
        entry.projects[0] = { projectId: "demo", valid: true, path: "example/elsewhere", recheck: recheckReason };
        if (recheckReason === "account") {
          entry.accountCheck.status = "denied";
          entry.projects[1].lastCheck.status = "denied";
        }
      }
      await route.fulfill({ response, json: batch });
    };
    await page.route(readFailure, accessFixture);
    await exact("刷新凭据").click();
    const scoped = credentials.getByRole("article").filter({ hasText: "Shared fixture" });
    await scoped.getByText("平台报告可推送").waitFor();
    await scoped.getByText("平台报告可拉取").waitFor();
    await scoped.getByText("账号验证通过").waitFor();
    assert.equal(await scoped.locator("time").count(), 3);
    await scoped.scrollIntoViewIfNeeded();
    await check("scoped");
    await audit("per-repository credential results");
    recheckReason = "account";
    await exact("刷新凭据").click();
    await scoped.getByText("账号访问被拒绝").waitFor();
    await scoped.getByText(/此前账号验证失败/).waitFor();
    assert.equal(await scoped.getByText(/平台报告可/).count(), 0);
    recheckReason = "identity";
    await exact("刷新凭据").click();
    await scoped.getByText(/账号身份已变化/).waitFor();
    assert.equal(await scoped.getByText("平台报告可拉取").count(), 0);
    await scoped.getByRole("button", { name: /检测仓库权限 · demo/ }).focus();
    await check("accountChange");
    await audit("changed account scope");
    recheckReason = undefined;
    await page.unroute(readFailure, accessFixture);
    await exact("刷新凭据").click();
    await scoped.waitFor({ state: "detached" });
    await exact("数据保留与清理").click();
    const retention = page.locator("details").filter({ has: page.locator("#retention-days") }).first();
    const days = retention.locator("#retention-days");
    const preview = retention.getByRole("button", { name: "预览清理" });
    const saveDays = retention.getByRole("button", { name: "保存更改" });
    await preview.click();
    await exact("清理已禁用。").waitFor();
    await days.fill("14");
    assert.equal(await preview.count(), 0);
    const newPolicy = await page.request.post(url + "/trpc/appConfig.updateSettings", {
      headers: { authorization: "Bearer " + token }, data: { server: { retentionDays: 30 } },
    });
    assert(newPolicy.ok());
    await saveDays.click();
    await exact("加载最新值").waitFor();
    assert.equal(await days.inputValue(), "14");
    assert(await saveDays.isDisabled());
    await exact("加载最新值").click();
    await preview.waitFor();
    assert.equal(await days.inputValue(), "30");
    await days.fill("7");
    await saveDays.click();
    await retention.getByText("设置已保存。").waitFor();
    const previewRoute = "**/trpc/*retention.preview*";
    await page.route(previewRoute, route => route.abort());
    await preview.click();
    await exact("无法加载清理预览，请重试。").waitFor();
    await page.unroute(previewRoute);
    await preview.click();
    await exact("没有可清理的过期事件。").waitFor();
    // Only the preview is simulated. The real purge must reject these stale counts.
    await page.route(previewRoute, async route => {
      const response = await route.fetch();
      const json = await response.json();
      json[0].result.data.runtime = 12;
      await route.fulfill({ response, json });
    });
    await preview.click();
    const purge = retention.getByRole("button", { name: "删除过期事件 · 12" });
    await purge.waitFor();
    await purge.scrollIntoViewIfNeeded();
    await check("retention");
    await audit("retention");
    let warning = "";
    page.once("dialog", async dialog => { warning = dialog.message(); await dialog.accept(); });
    await purge.click();
    await retention.getByText(/保留期或事件数量已变更/).waitFor();
    assert(warning.includes("所有项目") && warning.includes("12"));
    assert.equal(await purge.count(), 0);
    await page.unroute(previewRoute);
    await preview.click();
    await exact("没有可清理的过期事件。").waitFor();
    await exact("共享执行环境").click();
    const shared = page.locator("details").filter({ has: page.locator("#shared-url") }).first();
    const sharedUrl = shared.locator("#shared-url");
    const sharedRoot = shared.locator("#shared-root");
    await sharedUrl.fill("https://example.org");
    await sharedRoot.fill("/first");
    await shared.locator("#shared-agent").selectOption("codex");
    await shared.getByRole("button", { name: "保存更改" }).click();
    await shared.getByText("设置已保存。").waitFor();
    const replaceExecution = await page.request.post(url + "/trpc/appConfig.updateSettings", {
      headers: { authorization: "Bearer " + token },
      data: { server: { execution: { arbiterUrl: "https://example.org", runRoot: "/second", harness: "pi" } } },
    });
    assert(replaceExecution.ok());
    page.once("dialog", dialog => dialog.accept());
    await shared.getByRole("button", { name: "清除配置" }).click();
    await shared.getByText("加载最新值").click();
    await page.waitForFunction(() => document.querySelector("#shared-root")?.value === "/second");
    assert.equal(await shared.locator("#shared-agent").inputValue(), "pi");
    page.once("dialog", dialog => dialog.accept());
    await shared.getByRole("button", { name: "清除配置" }).click();
    await shared.getByText("设置已保存。").waitFor();
    assert.equal(await sharedUrl.inputValue(), "");
    await exact("← 返回项目 demo").click();
    const revoked = exact("节点未配对或已撤销 · " + shortId + " · codex");
    await revoked.waitFor();
    await executor.getByRole("link", { name: "节点管理" }).click();
    const mockShared = "**/trpc/*projects.list*";
    await page.route(mockShared, async route => {
      const response = await route.fetch();
      const batch = await response.json();
      const paths = new URL(route.request().url()).pathname.split("/").pop().split(",");
      const project = batch[paths.indexOf("projects.list")].result.data.find(p => p.id === "demo");
      project.executionMode = "shared";
      delete project.worker;
      await route.fulfill({ response, json: batch });
    });
    await exact("← 返回项目 demo").click();
    await executor.getByText("尚未配置共享执行环境").waitFor();
    await page.unroute(mockShared);
    await executor.getByRole("link", { name: "共享环境设置" }).click();
    await page.waitForURL(u => u.searchParams.get("section") === "execution" && u.searchParams.get("projectId") === "demo");
    await sharedUrl.waitFor();
    await exact("← 返回项目 demo").click();
    await revoked.waitFor();
    const checkout = exact("源码与验证");
    await checkout.click();
    const command = dialog.getByLabel("验证命令", { exact: true });
    const externalPath = dialog.locator("#project-path");
    await command.fill("pnpm build\npnpm test");
    assert(await externalPath.isHidden());
    const locateCommand = dialog.getByLabel("查询 Worker 源码位置");
    assert.equal(await locateCommand.inputValue(), "x-tinker worker locate demo");
    assert(await locateCommand.evaluate(field => field.readOnly));
    await locateCommand.focus();
    assert(await locateCommand.evaluate(field => field.selectionEnd - field.selectionStart === field.value.length));
    await check("checkout");
    await audit("verification command");
    await dialog.getByText("外部执行端路径").click();
    await externalPath.fill("/example");
    await dialog.getByText("保存更改").click();
    await dialog.waitFor({ state: "hidden" });
    await checkout.click();
    assert.equal(await command.inputValue(), "pnpm build\npnpm test");
    assert.equal(await externalPath.inputValue(), "/example");
    const changedCommand = await page.request.post(url + "/trpc/projects.update", {
      headers: { authorization: "Bearer " + token }, data: { id: "demo", verifyCommand: "pnpm check" },
    });
    assert(changedCommand.ok());
    await dialog.getByText("保存更改").click();
    await dialog.getByText(/仓库、执行环境或源码验证设置已变更/).waitFor();
    assert(await dialog.getByText("保存更改").isDisabled());
    await dialog.getByText("取消", { exact: true }).click();
    await exact("pnpm check").waitFor();
    const issuePolicy = exact("GitHub Issue 审批");
    const automatic = dialog.getByRole("checkbox", { name: "自动批准可信 Issue" });
    const savePolicy = dialog.getByText("保存更改");
    await issuePolicy.click();
    assert(await automatic.isDisabled());
    await dialog.getByText("取消", { exact: true }).click();
    await exact("仓库地址").click();
    const draftRepo = "https://github.com/example/draft";
    const savedRepo = "https://github.com/example/elsewhere";
    await remote.fill(draftRepo);
    const changedRepo = await page.request.post(url + "/trpc/projects.update", {
      headers: { authorization: "Bearer " + token }, data: { id: "demo", repo: { remote: savedRepo } },
    });
    assert(changedRepo.ok());
    await savePolicy.click();
    await dialog.getByText(/其他窗口已更换仓库/).waitFor();
    assert(await savePolicy.isDisabled());
    await remote.fill(draftRepo + "-2");
    assert(await savePolicy.isDisabled());
    const reloadRepo = dialog.getByRole("button", { name: "加载最新配置" });
    const failRepoRead = "**/trpc/*projects.get*";
    await page.route(failRepoRead, route => route.abort());
    await reloadRepo.click();
    await dialog.getByText(/无法加载最新仓库配置/).waitFor();
    assert.equal(await remote.inputValue(), draftRepo + "-2");
    assert(await savePolicy.isDisabled());
    await page.unroute(failRepoRead);
    await reloadRepo.click();
    await dialog.getByText("已保存的仓库 · github.com/example/elsewhere").waitFor();
    assert.equal(await remote.inputValue(), draftRepo + "-2");
    const access = dialog.getByRole("heading", { name: "已保存仓库的访问权限" });
    assert.equal(await access.count(), 0);
    await check("repoDraft");
    await audit("repository draft");
    await page.route(readFailure, accessFixture);
    await dialog.getByRole("button", { name: "恢复已保存地址" }).click();
    await access.waitFor();
    await dialog.getByText("平台报告可拉取").waitFor();
    assert.equal(await dialog.getByText("平台报告可推送").count(), 0);
    await page.unroute(readFailure, accessFixture);
    assert.equal(await remote.inputValue(), savedRepo);
    assert(await remote.evaluate(el => document.activeElement === el));
    await remote.fill(draftRepo);
    await access.waitFor({ state: "detached" });
    await savePolicy.click();
    await dialog.waitFor({ state: "hidden" });
    await issuePolicy.click();
    await automatic.check();
    const author = dialog.locator('[name="authorId"]');
    await author.fill("invalid");
    await dialog.getByRole("alert").waitFor();
    assert(await savePolicy.isDisabled());
    await author.fill("1234");
    await automatic.uncheck();
    await automatic.check();
    assert.equal(await author.inputValue(), "1234");
    await check("issuePolicy");
    await audit("issue approval");
    await savePolicy.click();
    await dialog.waitFor({ state: "hidden" });
    await page.getByText(/自动批准可信 Issue · #1234 · auto-dev/).waitFor();
    const disableRule = async () => {
      const r = await page.request.post(url + "/trpc/projects.update", {
        headers: { authorization: "Bearer " + token }, data: { id: "demo", issueRule: null },
      });
      assert(r.ok());
    };
    await exact("CI 失败策略").click();
    assert.equal(await automatic.count(), 0);
    await disableRule();
    await dialog.getByText("进入待批准").click();
    await savePolicy.click();
    await dialog.waitFor({ state: "hidden" });
    await exact("人工批准").first().waitFor();
    await issuePolicy.click();
    assert(!await automatic.isChecked());
    await automatic.check();
    await author.fill("1234");
    await savePolicy.click();
    await dialog.waitFor({ state: "hidden" });
    await issuePolicy.click();
    await disableRule();
    await savePolicy.click();
    await dialog.getByText(/规则、仓库或执行配置已变更/).waitFor();
    assert(await savePolicy.isDisabled());
    await dialog.getByText("取消", { exact: true }).click();
    await page.locator('button[aria-pressed=true]').filter({ hasText: "demo" }).waitFor();
    // Use a disposable project to exercise stale dialogs and actual removal.
    await exact("新建项目").first().click();
    await page.locator("#new-project").fill("catalog-test");
    await exact("创建项目").click();
    await exact("项目已创建。").waitFor();
    const changeCatalog = async fields => {
      const response = await page.request.post(url + "/trpc/projects.update", {
        headers: { authorization: "Bearer " + token }, data: { id: "catalog-test", ...fields },
      });
      assert(response.ok());
    };
    await page.getByRole("button", { name: "重命名项目" }).click();
    await dialog.getByLabel("显示名称").fill("Old draft");
    await changeCatalog({ name: "Renamed elsewhere" });
    await savePolicy.click();
    await dialog.getByText(/项目已变更/).waitFor();
    assert(await savePolicy.isDisabled());
    await page.keyboard.press("Escape");
    await page.getByRole("heading", { name: "Renamed elsewhere" }).waitFor();
    const projectSearch = page.getByRole("searchbox", { name: "搜索项目" });
    await projectSearch.fill("demo");
    await exact("匹配 1 个项目").waitFor();
    assert.equal(new URL(page.url()).searchParams.get("projectId"), "catalog-test");
    assert.equal(await page.locator("button[aria-pressed=true]").count(), 0);
    await projectSearch.press("Enter");
    await page.waitForURL(u => u.searchParams.get("projectId") === "demo");
    assert.equal(await projectSearch.inputValue(), "");
    await projectSearch.fill("no-match-fixture");
    await exact("没有符合条件的项目。").waitFor();
    await page.getByRole("button", { name: "清空项目搜索" }).click();
    assert(await projectSearch.evaluate(el => document.activeElement === el));
    await projectSearch.fill("catalog-test");
    await projectSearch.press("Enter");
    await page.waitForURL(u => u.searchParams.get("projectId") === "catalog-test");
    await page.getByRole("button", { name: "重命名项目" }).click();
    await dialog.getByLabel("显示名称").fill("demo");
    await savePolicy.click();
    await dialog.waitFor({ state: "hidden" });
    const namesakes = page.locator("button[aria-pressed]").filter({ hasText: "demo" });
    assert.equal(await namesakes.count(), 2);
    await namesakes.filter({ hasText: "ID · catalog-test" }).waitFor();
    await namesakes.filter({ hasText: "ID · demo" }).waitFor();
    assert(await namesakes.and(page.locator("[aria-pressed=true]")).evaluate(el => {
      const bounds = el.closest("ul").getBoundingClientRect();
      const rect = el.getBoundingClientRect();
      return rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1;
    }));
    await projectSearch.press("ArrowDown");
    const rows = page.locator("ul button[aria-pressed]");
    assert(await rows.first().evaluate(el => el === document.activeElement));
    await page.keyboard.press("End");
    assert(await rows.last().evaluate(el => el === document.activeElement));
    await page.keyboard.press("Home");
    assert(await rows.first().evaluate(el => el === document.activeElement));
    await page.keyboard.press("Escape");
    assert(await projectSearch.evaluate(el => el === document.activeElement));
    assert.equal(new URL(page.url()).searchParams.get("projectId"), "catalog-test");
    await check("catalogNames");
    await audit("same name projects");
    for (const path of ["/", "/repository-events", "/work"]) {
      await nav(path).first().click();
      const filter = page.getByLabel("按项目筛选");
      await filter.locator('option[value="catalog-test"]').waitFor({ state: "attached" });
      assert.equal(await filter.inputValue(), "catalog-test");
      assert.equal(await filter.locator('option[value="catalog-test"]').textContent(), "demo · catalog-test");
      assert.equal(await filter.locator('option[value="demo"]').textContent(), "demo");
    }
    await nav("/projects").first().click();
    await namesakes.filter({ hasText: "ID · catalog-test" }).waitFor();
    const openRemoval = page.locator("main").getByRole("button", { name: "移除项目" });
    const confirmRemoval = dialog.getByRole("button", { name: "移除项目" });
    await openRemoval.click();
    await dialog.getByText("catalog-test", { exact: true }).waitFor();
    assert(await dialog.getByText("取消", { exact: true }).evaluate(el => el === document.activeElement));
    await changeCatalog({ repo: { remote: "https://github.com/example/rebound" } });
    await confirmRemoval.click();
    await dialog.getByText(/项目已变更/).waitFor();
    assert(await confirmRemoval.isDisabled());
    await page.keyboard.press("Escape");
    await openRemoval.click();
    await dialog.getByText("github.com/example/rebound").waitFor();
    await check("remove");
    await audit("project removal");
    await confirmRemoval.click();
    await exact("项目已移除。").waitFor();
    await page.locator("button[aria-pressed]").filter({ hasText: "demo" }).click();
    await page.waitForURL(u => u.searchParams.get("projectId") === "demo");
    await nav("/work").first().focus();
    await page.keyboard.press("Enter");
    await page.locator('main h1').filter({ hasText: "工作队列" }).waitFor();
    assert.equal(new URL(page.url()).searchParams.get("projectId"), "demo");
    assert(await page.locator("main").evaluate(node => node === document.activeElement));
    await exact("拒绝").waitFor();
    const failQueue = "**/trpc/*work.page*";
    // Synthesize a page boundary without adding dozens of pending decisions.
    let queueOffline = true;
    const queueBoundary = async route => {
      const request = new URL(route.request().url());
      const index = request.pathname.split("/").pop().split(",").indexOf("work.page");
      const next = JSON.parse(request.searchParams.get("input"))[index].cursor === "fixture-next";
      if (next && queueOffline) return route.abort();
      if (next) {
        assert.equal(index, 0);
        return route.fulfill({ json: [{ result: { data: { items: [], nextCursor: null } } }] });
      }
      const response = await route.fetch();
      const body = await response.json();
      body[index].result.data.nextCursor = "fixture-next";
      await route.fulfill({ response, json: body });
    };
    await page.route(failQueue, queueBoundary);
    await refreshWork.click();
    await exact("加载更多").click();
    await exact("下一页加载失败，工作队列恢复前暂时无法审批。").waitFor();
    assert(await exact("拒绝").isDisabled());
    queueOffline = false;
    await exact("重试加载下一页").click();
    await exact("重试加载下一页").waitFor({ state: "hidden" });
    await page.waitForFunction(() => document.activeElement.getAttribute("role") === "status");
    assert(await exact("拒绝").isEnabled());
    await page.unroute(failQueue, queueBoundary);
    await page.route(failQueue, route => route.abort());
    await refreshWork.click();
    await staleWork.waitFor();
    assert(await exact("拒绝").isDisabled());
    await check("staleWork");
    await page.unroute(failQueue);
    await refreshWork.click();
    await staleWork.waitFor({ state: "hidden" });
    await exact("拒绝").click();
    await rejection.waitFor();
    await check("rejectWork");
    const competing = await page.request.post(url + "/trpc/work.reject", {
      headers: { authorization: "Bearer " + token }, data: { id: address.pathname.split("/").pop() },
    });
    assert(competing.ok());
    await rejection.getByText("确认拒绝").click();
    const conflict = exact("这条工作项已经变化，请刷新后再试。");
    await conflict.waitFor();
    assert(await conflict.evaluate(el => !!el.closest("[data-page-row]")));
    await page.waitForFunction(() => document.activeElement.getAttribute("role") === "alert");
    await page.locator("li").getByText("已拒绝", { exact: true }).first().waitFor();
    assert.equal(await exact("拒绝").count(), 0);
    const failure = "**/trpc/*repositoryEvents*";
    await page.route(failure, route => route.abort());
    await nav("/repository-events").first().click();
    await page.getByRole("status").first().waitFor();
    await page.getByRole("alert").first().waitFor();
    await check("failed");
    await page.unroute(failure);
    await exact("重试").click();
    await page.getByRole("alert").first().waitFor({ state: "hidden" });
    const kind = page.getByLabel("按事件类型筛选");
    await kind.selectOption("issue");
    await page.waitForURL(u => u.searchParams.get("kind") === "issue");
    await page.getByLabel("按事件结果筛选").selectOption("attention");
    await page.waitForURL(u => u.searchParams.get("attention") === "attention");
    await page.reload();
    await input.fill(token);
    await input.press("Enter");
    await kind.waitFor();
    assert.equal(await kind.inputValue(), "issue");
    assert.equal(await page.getByLabel("按事件结果筛选").inputValue(), "attention");
    await exact("清除筛选").click();
    await page.waitForURL(url + "/repository-events");
    await exact("打开项目设置").waitFor();
    const longMessage = "SDK registration fixture " + "x".repeat(1800);
    const fixture = await page.request.post(url + "/api/events", { data: {
      projectId: "SDK.Example-1", errorType: "RangeError", message: longMessage,
      stackTrace: "at example (sdk.ts:12:3)\n".repeat(60), timestamp: new Date().toISOString(),
    } });
    assert.equal(fixture.status(), 202);
    await nav("/").first().click();
    await exact(longMessage).click();
    const registerProject = dialog.getByRole("button", { name: "登记项目" });
    const fullMessage = dialog.locator("summary").filter({ hasText: "完整错误消息" });
    await fullMessage.focus();
    assert.equal(await dialog.getByText(longMessage, { exact: true }).isVisible(), false);
    await page.keyboard.press("Enter");
    await dialog.getByText(longMessage, { exact: true }).waitFor();
    await page.keyboard.press("Space");
    await dialog.getByText(longMessage, { exact: true }).waitFor({ state: "hidden" });
    await registerProject.scrollIntoViewIfNeeded();
    assert(await dialog.getByRole("button", { name: "关闭事件详情" }).evaluate(el =>
      el.getBoundingClientRect().top >= 0 && el.getBoundingClientRect().bottom <= innerHeight));
    assert(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth));
    await check("registration");
    await audit("long error registration");
    await registerProject.click();
    await dialog.getByText("项目已创建。").waitFor();
    const registeredProject = await page.request.get(url + "/trpc/projects.get", {
      headers: { authorization: "Bearer " + token }, params: { input: JSON.stringify({ id: "SDK.Example-1" }) },
    });
    const registered = (await registeredProject.json()).result.data;
    assert.equal(registered.executionMode, "off");
    assert.equal(registered.repo.remote, "");
    await dialog.getByRole("button", { name: "创建待审批修复" }).click();
    await dialog.getByText("查看工作项").waitFor();
    const stack = dialog.getByRole("region", { name: "堆栈跟踪" });
    await stack.focus();
    await page.keyboard.press("End");
    await page.waitForFunction(() => document.activeElement.scrollTop > 0);
    await page.keyboard.press("Escape");
    async function sendIssue(action, description) {
      const body = JSON.stringify({ action, repository: { id: 451, full_name: "local/demo" },
        issue: { id: 75, number: 9, title: "Browser fixture " + action, body: description,
          html_url: "https://github.com/local/demo/issues/9", updated_at: new Date().toISOString() } });
      const delivery = await page.request.post(url + "/api/webhooks/isolated", {
        headers: { "content-type": "application/json", "X-GitHub-Delivery": randomUUID(),
          "X-GitHub-Event": "issues", "X-Hub-Signature-256": "sha256=" + createHmac("sha256", webhookSecret).update(body).digest("hex") },
        data: body,
      });
      assert.equal(delivery.status(), 202);
    }
    await sendIssue("opened", "Initial request");
    await sendIssue("edited", "Review snapshot");
    const byNumber = cli("work", "list", "--search", "#9", "--page");
    assert(byNumber.items.some(item => item.url === "https://github.com/local/demo/issues/9"));
    await nav("/repository-events").first().click();
    await kind.selectOption("issue");
    await exact("Browser fixture edited").waitFor();
    const repoSearch = page.getByRole("searchbox", { name: "搜索全部仓库事件" });
    await repoSearch.fill("private-miss");
    await exact("没有符合条件的仓库事件").waitFor();
    await repoSearch.press("Escape");
    assert.equal(await repoSearch.inputValue(), "");
    assert.equal(await kind.inputValue(), "issue");
    await repoSearch.fill("#9");
    await repoSearch.press("Enter");
    await exact("Browser fixture edited").waitFor();
    assert.equal(cli("event", "list", "repository", "--search", "#9").length, 2);
    assert(searched.length >= 3 && searched.every(r => r.method() === "POST" && !r.url().includes("private-miss")));
    await exact("更早 1 条状态").click();
    const related = page.getByRole("link", { name: /查看工作项 · 待批准/ });
    await related.nth(1).waitFor();
    assert.equal(await related.first().getAttribute("href"), await related.nth(1).getAttribute("href"));
    await check("linkedIssue");
    await audit("linked issue and history");
    await related.nth(1).click();
    await exact("批准").waitFor();
    assert.equal(new URL(page.url()).searchParams.get("projectId"), "SDK.Example-1");
    await exact("Browser fixture edited").waitFor();
    await page.route(failDetail, route => route.abort());
    await exact("拒绝").click();
    await rejection.getByText("无法核对工作项，已暂停拒绝操作。").waitFor();
    assert(await rejection.getByText("确认拒绝").isDisabled());
    await page.unroute(failDetail);
    await rejection.getByText("重试").click();
    await rejection.getByText("无法核对工作项，已暂停拒绝操作。").waitFor({ state: "hidden" });
    await sendIssue("edited", "Changed while reviewing");
    await rejection.getByText("查看最新内容").waitFor({ timeout: 12000 });
    await rejection.getByText("Review snapshot").waitFor();
    assert.equal(await rejection.getByText("确认拒绝").count(), 0);
    await check("changedDecision");
    await audit("changed decision");
    await rejection.getByText("查看最新内容").click();
    await exact("Changed while reviewing").waitFor();
    await exact("拒绝").click();
    await rejection.getByText("Changed while reviewing").waitFor();
    await rejection.getByText("确认拒绝").click();
    await exact("已拒绝这条工作项。").waitFor();
    await page.route(failure, route => route.abort());
    await exact("返回仓库事件").focus();
    await page.keyboard.press("Enter");
    await kind.waitFor();
    assert.equal(await kind.inputValue(), "issue");
    await exact("无法加载仓库事件。").waitFor();
    assert.equal(await repoSearch.inputValue(), "#9");
    const offlineLinks = page.getByRole("link", { name: /查看工作项 · 状态未确认/ });
    await offlineLinks.nth(1).waitFor();
    assert(await offlineLinks.nth(1).evaluate(el => document.activeElement === el));
    assert.equal(await related.count(), 0);
    await check("staleRelated");
    await page.unroute(failure);
    await exact("重试").click();
    await page.getByRole("link", { name: /查看工作项 · 已拒绝/ }).first().waitFor();
    const rejectedLinks = page.getByRole("link", { name: /查看工作项 · 已拒绝/ });
    await exact("更早 2 条状态").click();
    assert.equal(await rejectedLinks.count(), 3);
    await rejectedLinks.first().click();
    await exact("返回仓库事件").waitFor();
    await page.goBack();
    await rejectedLinks.first().waitFor();
    assert(await rejectedLinks.first().evaluate(el => document.activeElement === el));
    await exact("清除筛选").click();
    await page.waitForURL(url + "/repository-events");
    assert.equal(await repoSearch.inputValue(), "");
    assert(await repoSearch.evaluate(el => document.activeElement === el));
    await nav("/work").first().click();
    await status.selectOption("received");
    await source.selectOption("runtime");
    await page.getByLabel("按项目筛选").selectOption("SDK.Example-1");
    const pendingItem = page.locator("[data-page-row]").filter({ has: exact("拒绝") });
    const pendingUrl = await pendingItem.getByRole("link", { name: /^查看工作项/ }).getAttribute("href");
    await pendingItem.getByRole("button", { name: "拒绝" }).click();
    await rejection.getByText("确认拒绝").click();
    await exact("没有符合条件的工作项").waitFor();
    const outcome = page.getByRole("status").filter({ hasText: "已拒绝这条工作项。" });
    await outcome.waitFor();
    await page.waitForFunction(() => document.activeElement.getAttribute("role") === "status");
    const resultLink = outcome.getByRole("link", { name: "查看工作项" });
    assert.equal(await resultLink.getAttribute("href"), pendingUrl);
    await check("filteredOutcome");
    await audit("filtered decision result");
    await resultLink.click();
    await exact("工作项详情").waitFor();
    await page.locator("[data-page-row]").getByText("已拒绝", { exact: true }).waitFor();
    await exact("返回工作队列").click();
    await exact("没有符合条件的工作项").waitFor();
    assert.equal(await status.inputValue(), "received");
    await exact("清除筛选").click();
    await page.waitForURL(url + "/work");
    await page.setViewportSize({ width: 320, height: 760 });
    await nav("/projects").first().click();
    await projectSearch.fill("SDK.Example-1");
    await projectSearch.press("Enter");
    const partial = exact("已验证 1/2 · 等待投递");
    await partial.waitFor();
    await partial.click();
    const bindings = dialog.getByRole("region", { name: "Webhook 连接" });
    await bindings.getByText("等待投递", { exact: true }).waitFor();
    const copySecond = bindings.getByRole("button", { name: "复制 Webhook 地址 · secondary · 452" });
    await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined }) && true);
    await copySecond.click();
    await page.evaluate(() => delete navigator.clipboard);
    const secondUrl = bindings.getByRole("textbox", { name: "Webhook 地址 · secondary · 452", exact: true });
    assert.equal(await secondUrl.inputValue(), "https://hooks.example.org/api/webhooks/secondary");
    await page.waitForFunction(el => document.activeElement === el && el.selectionStart === 0 &&
      el.selectionEnd === el.value.length, await secondUrl.elementHandle());
    await check("bindings");
    await audit("individual webhook bindings");
    assert(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth));
    await remote.fill("https://github.com/local/draft");
    const ping = JSON.stringify({ repository: { id: 452, full_name: "local/secondary" } });
    const receipt = await page.request.post(url + "/api/webhooks/secondary", {
      headers: { "content-type": "application/json", "X-GitHub-Delivery": randomUUID(),
        "X-GitHub-Event": "ping", "X-Hub-Signature-256": "sha256=" + createHmac("sha256", webhookSecret).update(ping).digest("hex") },
      data: ping,
    });
    assert.equal(receipt.status(), 204);
    await bindings.getByRole("button", { name: "刷新投递状态" }).click();
    await bindings.getByText("已验证", { exact: true }).nth(1).waitFor();
    assert.equal(await remote.inputValue(), "https://github.com/local/draft");
    await page.keyboard.press("Escape");
    await exact("已验证 2/2").waitFor();
    await page.goBack();
    await page.waitForURL(url + "/work");
    await page.locator("header select").first().selectOption("en");
    await page.emulateMedia({ colorScheme: "dark" });
    for (const width of [320, 768, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      for (const path of ["/projects", "/settings", "/", "/repository-events", "/work"]) {
        await nav(path).first().click();
        await page.waitForURL(url + path);
        await page.locator("main h1").waitFor();
        await page.waitForFunction(() => !document.querySelector('main [aria-busy="true"]'));
        const name = width + (path.slice(1) || "runtime");
        await check(name);
        if (width === 320) {
          if (path === "/settings") {
            await page.locator("main details").evaluateAll(nodes => nodes.forEach(n => { n.open = true; }));
            await page.getByLabel("Worker name").waitFor();
            assert(await page.evaluate(() => [...document.querySelectorAll("main details > div")].every(n => n.scrollWidth <= n.clientWidth)));
          }
          await audit(name);
        }
      }
    }
    await page.locator("header select").first().selectOption("zh-CN");
    // Save through the actual server using a reference only. No outbound permission probe.
    for (const id of ["scope-one", "scope-two"]) {
      const response = await page.request.post(url + "/trpc/projects.create", {
        headers: { authorization: "Bearer " + token },
        data: { id, name: "Access fixture", repo: { remote: "https://github.com/fixtures/" + id, projectPath: "" } },
      });
      assert(response.ok());
    }
    await page.goto(url + "/settings");
    await input.fill(token);
    await input.press("Enter");
    const panel = page.locator("details").filter({ has: exact("凭据管理") }).first();
    await panel.locator("summary").first().click();
    await panel.getByRole("button", { name: "添加凭据" }).click();
    await panel.locator('input[name="name"]').fill("Saved grants");
    const findGrant = panel.getByRole("searchbox", { name: "搜索授权项目" });
    for (const id of ["scope-one", "scope-two"]) {
      await findGrant.fill(id);
      await panel.locator('input[name="projects"][value="' + id + '"]').check();
    }
    await exact("保存凭据").click();
    const savedCard = panel.getByRole("article").filter({ hasText: "Saved grants" });
    await savedCard.getByRole("button", { name: "管理", exact: true }).click();
    assert.equal(await panel.locator('input[name="projects"]:checked').count(), 2);
    await findGrant.fill("scope-two");
    await panel.locator('input[name="projects"][value="scope-two"]').uncheck();
    await exact("保存凭据").click();
    await findGrant.waitFor({ state: "detached" });
    const inventoryRead = await page.request.get(url + "/trpc/credentials.list", {
      headers: { authorization: "Bearer " + token },
    });
    const persisted = (await inventoryRead.json()).result.data.entries.find(e => e.name === "Saved grants");
    assert.deepEqual(persisted.projects.map(g => [g.projectId, g.path, g.valid]), [["scope-one", "fixtures/scope-one", true]]);
    await page.setViewportSize({ width: 320, height: 760 });
    await savedCard.getByRole("button", { name: "管理", exact: true }).click();
    const grantName = panel.locator('input[name="name"]');
    await grantName.fill("Local edit");
    const otherEdit = await page.request.post(url + "/trpc/credentials.save", {
      headers: { authorization: "Bearer " + token },
      data: { id: persisted.id, revision: persisted.revision, name: "Other edit", source: { kind: "gh" },
        host: "github.com", expiresAt: null, projects: [{ projectId: "scope-two", path: "fixtures/scope-two" }] },
    });
    assert(otherEdit.ok());
    const nextRevision = (await otherEdit.json()).result.data.revision;
    const scopeSave = panel.getByRole("button", { name: "保存凭据" });
    await scopeSave.click();
    const restoreEditor = panel.getByRole("button", { name: "放弃草稿并重新加载" });
    await restoreEditor.waitFor();
    assert(await scopeSave.isDisabled());
    assert(await grantName.isDisabled());
    await check("credentialConflict");
    await audit("credential conflict");
    const reloadRoute = "**/trpc/*credentials.list*";
    await page.route(reloadRoute, route => route.abort());
    await restoreEditor.click();
    await panel.getByText("读取失败，草稿已保留。请重试。").waitFor();
    assert.equal(await grantName.inputValue(), "Local edit");
    assert(await scopeSave.isDisabled());
    await page.unroute(reloadRoute);
    await restoreEditor.click();
    await panel.getByText(/已加载最新配置/).waitFor();
    assert.equal(await grantName.inputValue(), "Other edit");
    assert.deepEqual(await panel.locator('input[name="projects"]:checked').evaluateAll(nodes => nodes.map(n => n.value)), ["scope-two"]);
    await page.waitForFunction(() => document.activeElement?.textContent?.startsWith("管理凭据"));
    // The repository can move without bumping the credential revision.
    const movedGrant = await page.request.post(url + "/trpc/projects.update", {
      headers: { authorization: "Bearer " + token },
      data: { id: "scope-two", repo: { remote: "https://github.com/fixtures/replacement" } },
    });
    assert(movedGrant.ok());
    await scopeSave.click();
    await restoreEditor.waitFor();
    assert(await scopeSave.isDisabled());
    await restoreEditor.click();
    await panel.getByText(/1 项旧授权已失效/).waitFor();
    assert.equal(await panel.locator('input[name="projects"]:checked').count(), 0);
    assert.equal(await panel.locator('input[name="projects"][value="scope-two"]').isChecked(), false);
    const revokeGrant = await page.request.post(url + "/trpc/credentials.revoke", {
      headers: { authorization: "Bearer " + token }, data: { id: persisted.id, revision: nextRevision },
    });
    assert(revokeGrant.ok());
    await panel.getByRole("button", { name: "刷新凭据" }).click();
    await panel.getByText(/此凭据已撤销/).waitFor();
    assert(await scopeSave.isDisabled());
    assert.equal(await restoreEditor.count(), 0);
    await panel.getByRole("button", { name: "取消", exact: true }).click();
    await page.waitForFunction(() => document.activeElement?.textContent === "添加凭据");
    // A deep link into a long catalog must reveal the selected row even on a narrow screen.
    for (let i = 0; i < 22; i++) {
      const response = await page.request.post(url + "/trpc/projects.create", {
        headers: { authorization: "Bearer " + token },
        data: { id: "fleet-" + i, name: "Zebra service " + String(i).padStart(2, "0"), repo: { remote: "", projectPath: "" } },
      });
      assert(response.ok());
    }
    await page.setViewportSize({ width: 320, height: 760 });
    await page.goto(url + "/projects?projectId=fleet-21");
    await input.fill(token);
    await input.press("Enter");
    const active = page.locator('ul button[aria-pressed=true]').filter({ hasText: "fleet-21" });
    await active.waitFor();
    assert(await active.evaluate(el => {
      const list = el.closest("ul");
      const bounds = list.getBoundingClientRect(), rect = el.getBoundingClientRect();
      return list.scrollTop > 0 && list.scrollWidth <= list.clientWidth &&
        rect.top >= bounds.top - 1 && rect.bottom <= bounds.bottom + 1;
    }));
    await check("catalogMobile");
    await audit("mobile project catalog");
    const fleetSearch = page.getByRole("searchbox", { name: "搜索项目" });
    await fleetSearch.fill("fleet-10");
    await fleetSearch.press("Enter");
    await page.waitForURL(u => u.searchParams.get("projectId") === "fleet-10");
    await page.locator('ul button[aria-pressed=true]').filter({ hasText: "fleet-10" }).waitFor();
    for (const iid of [9, 90]) {
      const response = await page.request.post(url + "/api/webhooks/reference", {
        headers: { "X-Gitlab-Token": webhookSecret, "X-Gitlab-Event": "Merge Request Hook", "Idempotency-Key": randomUUID() },
        data: {
          project: { id: 17, path_with_namespace: "a/b", web_url: "https://gitlab.example.org/a/b" },
          object_attributes: { id: iid, iid, action: "open", title: "Merge fixture " + iid,
            url: "https://gitlab.example.org/a/b/-/merge_requests/" + iid },
        },
      });
      assert.equal(response.status(), 202);
    }
    await nav("/repository-events").first().click();
    await exact("Merge fixture 90").waitFor();
    await repoSearch.fill("!9");
    await exact("合并请求 !9").waitFor();
    await exact("Merge fixture 90").waitFor({ state: "hidden" });
    await check("gitlabReference");
    await audit("GitLab MR search");
    const settingsCalls = [];
    page.on("request", request => {
      if (/trpc\/.*(workers\.(list|pending)|projects\.connections)/.test(request.url())) settingsCalls.push(request.url());
    });
    await page.goto(url + "/settings?section=retention");
    await input.fill(token);
    await input.press("Enter");
    const retentionInput = page.locator("#retention-days");
    await retentionInput.waitFor();
    await retentionInput.fill("17");
    await exact("数据保留与清理").click();
    await page.waitForURL(u => !u.searchParams.has("section"));
    await exact("数据保留与清理").click();
    await page.waitForURL(u => u.searchParams.get("section") === "retention");
    assert.equal(await retentionInput.inputValue(), "17");
    assert.equal(settingsCalls.length, 0);
    const workerToggle = exact("Worker 管理");
    await workerToggle.click();
    await page.waitForURL(u => u.searchParams.get("section") === "workers");
    await page.getByLabel("节点名称").fill("Node draft");
    await exact("暂无节点。输入节点名称即可开始配对。").or(page.locator("main details[open] code[title]")).first().waitFor();
    await workerToggle.click();
    await page.waitForURL(u => !u.searchParams.has("section"));
    const beforeIdle = settingsCalls.length;
    assert(beforeIdle > 0);
    await wait(10500);
    assert.equal(settingsCalls.length, beforeIdle);
    await workerToggle.click();
    assert.equal(await page.getByLabel("节点名称").inputValue(), "Node draft");
    await exact("接收实例").click();
    await page.waitForURL(u => u.searchParams.get("section") === "instance");
    await page.waitForFunction(() => document.querySelector("main details[open] article b"));
    assert(settingsCalls.some(call => call.includes("projects.connections")));
    const connectionSearch = page.getByLabel("筛选 Webhook 连接");
    await connectionSearch.fill("no-such-host");
    await exact("没有匹配的连接。").waitFor();
    await exact("清除筛选").click();
    await connectionSearch.fill("secondary");
    await page.getByLabel("Webhook 地址 · secondary · 452", { exact: true }).waitFor();
    await page.route("**/trpc/*projects.connections*", route => route.abort());
    await exact("刷新投递状态").click();
    await exact("无法加载 Webhook 连接。").waitFor();
    await page.unroute("**/trpc/*projects.connections*");
    await page.getByRole("button", { name: "重试", exact: true }).click();
    await page.getByLabel("Webhook 地址 · secondary · 452", { exact: true }).waitFor();
    assert.equal(await connectionSearch.inputValue(), "secondary");
    await check("settingsNavigation");
    await audit("settings navigation");
    await page.goto(url + "/projects");
    await input.fill(token);
    await input.press("Enter");
    await page.setViewportSize({ width: 320, height: 760 });
    const nsSelect = page.getByLabel("命名空间", { exact: true });
    await exact("管理空间").click();
    await page.getByLabel("空间名称").fill("个人");
    await exact("创建并切换").click();
    await exact("命名空间已保存").waitFor();
    const personalId = await nsSelect.inputValue();
    assert(personalId && personalId !== "default");
    const moveFilter = page.getByLabel("筛选待移动项目");
    await moveFilter.fill("Default Project");
    await exact("全选匹配项").click();
    await moveFilter.fill("no-such-project-3394");
    await exact("另有 1 个已选项目被筛选隐藏，也会移动。").waitFor();
    await exact("核对已选").click();
    await check("reviewSelection");
    await audit("review selection");
    await exact("返回筛选").click();
    await moveFilter.fill("Default Project");
    await exact("取消选择匹配项").click();
    assert(await exact("移动所选项目（0）").isDisabled());
    await page.getByRole("checkbox", { name: /Default Project/ }).check();
    await exact("移动所选项目（1）").click();
    await exact("已移动 1 个项目").waitFor();
    await check("moveNamespace");
    await audit("move namespace");
    await page.keyboard.press("Escape");
    await page.locator('button[aria-pressed=true]').filter({ hasText: "Default Project" }).waitFor();
    // A scoped list cannot detect IDs owned by another namespace.
    cli("project", "create", "cross-sample", "--namespace", "default");
    const creationPanel = page.getByRole("dialog");
    const creationSeed = page.locator("#new-project");
    const customProjectId = creationPanel.locator("input#project-id");
    const createButton = creationPanel.getByRole("button", { name: "创建项目", exact: true });
    await page.route("**/trpc/*namespaces.list*", route => route.abort());
    await exact("新建项目").first().click();
    await creationSeed.fill("cross-sample");
    await creationPanel.getByText("无法核对项目 ID，请重试后再创建。").waitFor();
    assert(await createButton.isDisabled());
    await page.unroute("**/trpc/*namespaces.list*");
    await creationPanel.getByRole("button", { name: "重试" }).first().click();
    await creationPanel.getByText("所属空间 · 个人").waitFor();
    await creationPanel.getByText("「默认」已使用 cross-sample，已自动添加后缀。").waitFor();
    await creationPanel.getByRole("button", { name: "自定义项目 ID · cross-sample-2" }).click();
    await customProjectId.fill("cross-sample");
    assert(await createButton.isDisabled());
    assert.equal(await customProjectId.getAttribute("aria-invalid"), "true");
    await check("projectIdConflict");
    await audit("project ID conflict");
    await exact("使用 cross-sample-2").click();
    assert.equal(await customProjectId.inputValue(), "cross-sample-2");
    assert(await customProjectId.evaluate(el => document.activeElement === el));
    await exact("恢复自动生成").click();
    const raceRepo = "https://github.com/example/concurrent-app.git";
    await creationSeed.fill(raceRepo);
    await creationPanel.getByRole("button", { name: "自定义项目 ID · concurrent-app", exact: true }).waitFor();
    cli("project", "create", "concurrent-app", "--namespace", "default");
    await createButton.click();
    await creationPanel.getByText(/「默认」已使用此 ID/).waitFor();
    assert.equal(await creationSeed.inputValue(), raceRepo);
    assert.equal(await customProjectId.inputValue(), "concurrent-app");
    assert(await createButton.isDisabled());
    await exact("使用 concurrent-app-2").click();
    assert(await createButton.isEnabled());
    await page.keyboard.press("Escape");
    await creationPanel.waitFor({ state: "hidden" });
    await exact("新建项目").first().click();
    await creationSeed.fill("personal-test");
    const createRoute = "**/trpc/*projects.create*";
    let creationWrites = 0;
    await page.route(createRoute, async route => {
      creationWrites++;
      if (creationWrites === 2) {
        // The server commits, but both the response and the first lookup are lost.
        assert((await route.fetch()).ok());
        await page.route("**/trpc/*namespaces.list*", read => read.abort());
      }
      await route.abort();
    });
    await createButton.click();
    await creationPanel.getByText(/暂未查到此 ID/).waitFor();
    assert.equal(await creationSeed.inputValue(), "personal-test");
    assert.equal(await customProjectId.inputValue(), "personal-test");
    assert.equal(creationWrites, 1);
    await createButton.click();
    await creationPanel.getByText(/重试只核对 ID/).waitFor();
    await page.unroute("**/trpc/*namespaces.list*");
    await creationPanel.getByRole("button", { name: "重试" }).click();
    await creationPanel.getByText(/「个人」中的「personal-test」已使用此 ID/).waitFor();
    await check("creationRecovery");
    await audit("creation recovery");
    const moveDuringRecovery = async (from, to) => {
      const moved = await page.request.post(url + "/trpc/namespaces.move", {
        headers: { authorization: "Bearer " + token },
        data: { from, to, ids: ["personal-test"] },
      });
      assert(moved.ok());
    };
    await moveDuringRecovery(personalId, "default");
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange", { bubbles: true })));
    await creationPanel.getByText(/目标空间中已找不到此 ID/).waitFor();
    assert.equal(await creationPanel.getByRole("button", { name: "查看项目" }).count(), 0);
    await moveDuringRecovery("default", personalId);
    await creationPanel.getByRole("button", { name: "重试" }).click();
    await exact("查看项目").click();
    await exact("请核对当前项目的仓库地址是否符合预期。").waitFor();
    await page.locator('button[aria-pressed=true]').filter({ hasText: "personal-test" }).waitFor();
    assert.equal(creationWrites, 2);
    await page.unroute(createRoute);
    assert.deepEqual(cli("project", "list", "--namespace", personalId).map(p => p.id).sort(), ["default", "personal-test"]);
    assert(!cli("project", "list", "--namespace", "default").some(p => p.id === "personal-test"));
    await nav("/work").first().click();
    assert.equal(await nsSelect.inputValue(), personalId);
    await nav("/projects").first().click();
    await check("personalSpace");
    await audit("personal space");
    const manager = page.getByRole("dialog");
    await page.route("**/trpc/*namespaces.list*", route => route.abort());
    await exact("管理空间").click();
    await manager.getByText("无法读取命名空间").waitFor();
    await page.unroute("**/trpc/*namespaces.list*");
    await manager.getByRole("button", { name: "重试" }).click();
    await page.getByLabel("空间名称").fill("个人");
    await exact("创建并切换").click();
    await manager.getByText("名称已使用或为保留名称，请换一个名称。").waitFor();
    await exact("全选匹配项").click();
    await page.getByLabel("目标空间").selectOption("default");
    const otherTabMove = await page.request.post(url + "/trpc/namespaces.move", {
      headers: { authorization: "Bearer " + token },
      data: { from: personalId, to: "default", ids: ["default"] },
    });
    assert(otherTabMove.ok());
    await exact("移动所选项目（2）").click();
    await manager.getByText("空间或项目归属已变更，请重新选择。").waitFor();
    assert(await exact("移动所选项目（0）").isDisabled());
    assert.deepEqual(cli("project", "list", "--namespace", personalId).map(p => p.id), ["personal-test"]);
    await page.keyboard.press("Escape");
    await nsSelect.selectOption("default");
    await page.waitForFunction(() => !document.querySelector("button[aria-pressed]")?.textContent.includes("personal-test"));
    await nsSelect.selectOption("");
    await page.getByRole("button", { name: /personal-test/ }).first().waitFor();
    await nsSelect.selectOption(personalId);
    await nav("/work").first().click();
    const scopedSearch = page.getByRole("searchbox", { name: "搜索全部工作项" });
    await scopedSearch.fill("personal-only-search");
    await nav("/projects").first().click();
    await nsSelect.selectOption("default");
    await page.waitForFunction(() => document.querySelector('select[aria-label="命名空间"]').value === "default");
    await page.goBack();
    await scopedSearch.waitFor();
    assert.equal(await scopedSearch.inputValue(), "");
    assert.equal(await nsSelect.inputValue(), "default");
    assert(!page.url().includes("personal-only-search"));
    await nav("/projects").first().click();
    await page.route("**/trpc/*namespaces.list*", async route => {
      const response = await route.fetch();
      const batch = await response.json();
      const inventory = batch.find(r => r.result?.data?.spaces)?.result.data;
      assert(inventory);
      inventory.projects = Array.from({ length: 501 }, (_, index) => ({
        id: "sample-" + index, name: index ? "Group" : "Single", namespaceId: "default",
      }));
      await route.fulfill({ response, json: batch });
    });
    await exact("管理空间").click();
    await exact("每次最多移动 500 项，请缩小筛选范围。").waitFor();
    assert(await exact("全选匹配项").isDisabled());
    await moveFilter.fill("Group");
    await exact("全选匹配项").click();
    await moveFilter.fill("Single");
    assert(await manager.getByRole("checkbox", { name: /Single/ }).isDisabled());
    assert(await exact("全选匹配项").isDisabled());
    await exact("清空选择").click();
    assert(await exact("全选匹配项").isEnabled());
    await page.keyboard.press("Escape");
    await page.unroute("**/trpc/*namespaces.list*");
    async function openScopedLink(path) {
      await page.goto(url + path);
      await input.fill(token);
      await input.press("Enter");
    }
    await openScopedLink("/projects?projectId=personal-test");
    await exact("项目位于其他空间").waitFor();
    assert.equal(await nsSelect.inputValue(), "default");
    await check("outsideNamespace");
    await audit("outside namespace");
    await exact("留在当前空间").click();
    await page.getByRole("searchbox", { name: "搜索项目" }).waitFor();
    assert.equal(new URL(page.url()).search, "");
    assert.equal(await nsSelect.inputValue(), "default");
    await openScopedLink("/work?projectId=personal-test&status=failed");
    await exact("切换并打开").click();
    await scopedSearch.waitFor();
    assert.equal(await nsSelect.inputValue(), personalId);
    assert.equal(new URL(page.url()).searchParams.get("projectId"), "personal-test");
    assert.equal(new URL(page.url()).searchParams.get("status"), "failed");
    await scopedSearch.fill("space-private");
    await page.getByLabel("按来源筛选", { exact: true }).selectOption("unbound");
    const openUnbound = exact("在全部项目中查看");
    await openUnbound.waitFor();
    assert.equal(new URL(page.url()).searchParams.has("projectId"), false);
    assert.equal(await nsSelect.inputValue(), personalId);
    await check("unboundNamespace");
    await audit("unbound namespace");
    await openUnbound.focus();
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.querySelector('select[aria-label="命名空间"]').value === "");
    assert.equal(await scopedSearch.inputValue(), "");
    assert.equal(new URL(page.url()).searchParams.get("source"), "unbound");
    assert.equal(new URL(page.url()).searchParams.get("status"), "failed");
    await nsSelect.selectOption(personalId);
    await openScopedLink("/work?source=unbound&projectId=default");
    await openUnbound.waitFor();
    assert.equal(await exact("项目位于其他空间").count(), 0);
    await openScopedLink("/work/" + createdId);
    await exact("在全部项目中重试").click();
    await page.locator("li[data-page-row]").first().waitFor();
    assert.equal(new URL(page.url()).pathname, "/work/" + createdId);
    assert.equal(await nsSelect.inputValue(), "");
    await nsSelect.selectOption(personalId);
    await scopedSearch.waitFor();
    const unknownDetail = "/work/" + randomUUID();
    await openScopedLink(unknownDetail);
    await exact("在全部项目中重试").click();
    await exact("当前范围内找不到此工作项。请核对链接或返回工作队列。").waitFor();
    assert.equal(new URL(page.url()).pathname, unknownDetail);
    assert.equal(await nsSelect.inputValue(), "");
    assert.equal(await exact("在全部项目中重试").count(), 0);
    const scopedEvent = await page.request.post(url + "/api/events", { data: {
      projectId: "personal-test", errorType: "TypeError", message: "Private runtime group",
      stackTrace: "at private", timestamp: new Date().toISOString(),
    } });
    assert.equal(scopedEvent.status(), 202);
    const groupAnchor = cli("event", "list", "runtime", "--namespace", personalId)[0].event.id;
    assert.equal(cli("project", "show", "personal-test", "--namespace", personalId).id, "personal-test");
    assert.equal(cli("event", "show", "runtime", groupAnchor, "--namespace", personalId).projectId, "personal-test");
    const scopedRepair = cli("event", "repair", groupAnchor, "--namespace", personalId);
    assert.equal(cli("event", "result", groupAnchor, "--namespace", personalId).id, scopedRepair.id);
    assert.equal(cli("work", "show", scopedRepair.id, "--namespace", personalId).id, scopedRepair.id);
    assert.deepEqual(cli("work", "attempts", scopedRepair.id, "--namespace", personalId), []);
    assert(Array.isArray(cli("work", "history", scopedRepair.id, "--namespace", personalId, "--page").items));
    await nsSelect.selectOption("default");
    await scopedSearch.waitFor();
    const groupPath = "/?groupEventId=" + groupAnchor;
    await openScopedLink(groupPath);
    await exact("在全部项目中重试").waitFor();
    assert.equal(await exact("Private runtime group").count(), 0);
    assert(await exact("在全部项目中重试").evaluate(button => {
      const box = button.getBoundingClientRect();
      return box.top >= 0 && box.bottom < innerHeight &&
        button.contains(document.elementFromPoint(box.x + box.width / 2, box.bottom - 2));
    }), "Group recovery button must clear the mobile navigation");
    await check("groupNamespace");
    await audit("group namespace");
    await exact("在全部项目中重试").click();
    await exact("Private runtime group").waitFor();
    assert.equal(new URL(page.url()).searchParams.get("groupEventId"), groupAnchor);
    await openScopedLink("/?groupEventId=" + randomUUID());
    await exact("此分组链接对应的事件已不可用。请返回分组查看最新记录。").waitFor();
    await exact("返回分组").click();
    await exact("显示全部事件").waitFor();
    await nsSelect.selectOption(personalId);
    await nav("/work").first().click();
    await exact("批准").waitFor();
    const oldHistory = cli("work", "history", scopedRepair.id);
    const moveBeforeDecision = await page.request.post(url + "/trpc/namespaces.move", {
      headers: { authorization: "Bearer " + token },
      data: { from: personalId, to: "default", ids: ["personal-test"] },
    });
    assert(moveBeforeDecision.ok());
    await exact("批准").click();
    await exact("操作未执行。当前空间已找不到此工作项，请先核对项目归属。").waitFor();
    await exact("查看工作项").waitFor();
    assert.equal(await exact("批准").count(), 0);
    assert.equal(cli("work", "show", scopedRepair.id).status, "received");
    assert.deepEqual(cli("work", "history", scopedRepair.id), oldHistory);
    await check("movedBeforeApproval");
    await audit("moved before approval");
    await exact("查看工作项").click();
    await exact("切换并打开").click();
    await exact("批准").waitFor();
    assert.equal(await nsSelect.inputValue(), "default");
    assert.equal(new URL(page.url()).pathname, "/work/" + scopedRepair.id);
    const rejectedInScope = cli("work", "reject", scopedRepair.id, "--namespace", "default",
      "--if-version", scopedRepair.decisionVersion);
    assert.equal(rejectedInScope.status, "rejected");
    await openScopedLink("/projects?projectId=personal-test");
    await page.getByRole("button", { name: "重命名项目" }).click();
    await manager.getByLabel("显示名称").fill("Draft before transfer");
    const movedDuringEdit = await page.request.post(url + "/trpc/namespaces.move", {
      headers: { authorization: "Bearer " + token },
      data: { from: "default", to: personalId, ids: ["personal-test"] },
    });
    assert(movedDuringEdit.ok());
    await manager.getByText("保存更改").click();
    await manager.getByText(/项目已移出当前空间/).waitFor();
    assert(await manager.getByText("保存更改").isDisabled());
    assert.equal(await manager.getByLabel("显示名称").inputValue(), "Draft before transfer");
    assert.equal(cli("project", "show", "personal-test", "--namespace", personalId).name, "personal-test");
    await check("movedDuringEdit");
    await audit("moved during edit");
    await manager.getByText("查看最新内容").click();
    await exact("切换并打开").click();
    await page.getByRole("button", { name: "重命名项目" }).waitFor();
    assert.equal(await nsSelect.inputValue(), personalId);
    const renamedProject = cli("project", "update", "personal-test", "--namespace", personalId, "--name", "Personal");
    assert.equal(renamedProject.namespaceId, personalId);
    assert.equal(renamedProject.name, "Personal");
    assert.deepEqual(renamedProject, cli("project", "show", "personal-test", "--namespace", personalId));
    const snapshot = cli("project", "create", "snapshot-test", "--namespace", personalId);
    assert.deepEqual(snapshot, cli("project", "show", "snapshot-test", "--namespace", personalId));
    const removeSnapshot = await page.request.post(url + "/trpc/projects.delete", {
      headers: { authorization: "Bearer " + token },
      data: { id: snapshot.id, namespaceId: personalId, expectedProject: snapshot },
    });
    assert(removeSnapshot.ok());
    assert(!cli("project", "list", "--namespace", personalId).some(p => p.id === snapshot.id));
    await openScopedLink("/projects?projectId=personal-test");
    await page.getByRole("heading", { name: "Personal", exact: true }).waitFor();
    const refreshStats = page.getByRole("button", { name: "刷新项目统计" });
    await page.locator('button[aria-label="刷新项目统计"][aria-disabled=false]').waitFor();
    const moveBeforeRefresh = await page.request.post(url + "/trpc/namespaces.move", {
      headers: { authorization: "Bearer " + token },
      data: { from: personalId, to: "default", ids: ["personal-test"] },
    });
    assert(moveBeforeRefresh.ok());
    await refreshStats.click();
    const reloadProjects = exact("刷新项目列表");
    await reloadProjects.waitFor();
    assert.equal(await page.getByRole("button", { name: "重命名项目" }).count(), 0);
    await check("movedOverview");
    await audit("moved overview");
    await reloadProjects.click();
    await exact("切换并打开").click();
    await refreshStats.waitFor();
    assert.equal(await nsSelect.inputValue(), "default");
    assert.equal(new URL(page.url()).searchParams.get("projectId"), "personal-test");
    assert.deepEqual(errors, []);
    console.log("PASS lost creation response, namespace changes during recovery, stale scoped decisions and edits, namespace bulk limits, concurrent move, scoped history, login, missing route, module recovery, project, authorized picker page recovery and draft race, pagination recovery, CLI and console list searches, cross-page search, runtime group navigation and private search recovery, lost repair response, SDK registration, repair status, work detail, read-only recovery, targeted decision feedback and filtered result links, reject conflict, live issue edits during rejection, project identity, overview filters, private catalog restoration, keyboard return and recovery, approval, filter restoration, worker diagnostic retries and log navigation, hidden terminal pairing, same-name worker selection, paused and revoked worker, project executor recovery and system links, partial and complete signed webhook coverage, repository conflict, draft recovery, saved access, repository retry, signed issue history links, decision recovery after disconnect, revocation, code discard, form retry, multiline checkout and stale command, independent approval policies and conflict, guarded rename and removal, catalog search, credential recovery, filtered grant selection and persistence, credential conflict and revocation, scoped permissions, account invalidation, expiry and audit search, retention conflict and stale preview, shared executor reload, English dark mode, three widths");
  } finally {
    try { await browser?.close(); } finally { docker("rm", "-f", id); }
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
