const { chromium } = require(process.env.PLAYWRIGHT_CORE || "playwright-core");
const assert = require("node:assert/strict");
(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM,
  });
  try {
    const p = await browser.newPage();
    p.setDefaultTimeout(8000);
    for (const width of [320, 1280]) {
      await p.setViewportSize({ width, height: 800 });
      await p.goto(process.env.TEST_ORIGIN + "/work");
      await p.fill("[name=token]", process.env.TEST_ADMIN);
      await p.press("[name=token]", "Enter");
      await p.getByText("从 x-cart 导入", { exact: true }).click();
      const field = p.getByLabel("任务编号", { exact: true });
      await field.fill("wrong");
      assert(await p.getByRole("button", { name: "导入任务" }).isDisabled());
      await field.fill(process.env.TEST_TASK);
      await field.press("Enter");
      await p
        .getByText(width === 320 ? /已导入，等待审批/ : /工作项已存在/)
        .waitFor();
      assert(
        await p.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      );
      await p.getByRole("link", { name: "查看工作项", exact: true }).click();
      await p.getByText("Test task", { exact: true }).first().waitFor();
      console.log("PASS Chromium cart import", width);
    }
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
