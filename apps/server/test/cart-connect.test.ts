import { test, expect } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveConfig } from "@xartifact/x-tinker-shared";
import {
  importCartTask,
  importTaskInput,
} from "../src/work-items/cart-connect";

test("x-cart import pins destination, grant, task and namespace even across an in-flight change", async () => {
  const root = await mkdtemp(join(tmpdir(), "cart-pin-"));
  const origin = "https://cart.example";
  const pin = { projectId: "app", namespaceId: "default", productId: "PROD-1" };
  const input = { ...pin, taskId: "TASK-2" };
  const settings = {
    origin,
    instance: "cart",
    connection: "pair",
    projects: [pin],
  };
  const env = {
    X_TINKER_CART_CONNECT: JSON.stringify(settings),
    X_TINKER_CART_CONNECT_TOKEN: "dedicated",
  };
  const write = (product: string) =>
    saveConfig(root, {
      server: { port: 3200 },
      projects: [
        {
          id: "app",
          name: "App",
          repo: { remote: "", projectPath: "", branchPrefix: "fix" },
          xcartProductId: product,
        },
      ],
    });
  const requests: string[] = [];
  const manifest = {
    application: "x-cartographer",
    instance: "cart",
    issuer: origin,
    api: origin + "/connect/v1",
    protocols: ["1.0"],
  };
  let mode = "swapped";
  const send = async (req: Request) => {
    const url = new URL(req.url);
    expect(url.origin).toBe(origin);
    expect(req.redirect).toBe("error");
    requests.push(url.pathname);
    if (url.pathname.startsWith("/.")) {
      expect(req.headers.has("authorization")).toBe(false);
      return Response.json(
        mode === "swapped" ? { ...manifest, instance: "other" } : manifest,
      );
    }
    expect(req.headers.get("authorization")).toBe("Bearer dedicated");
    expect(req.headers.get("x-connect-connection")).toBe("pair");
    if (url.pathname.endsWith("/capabilities"))
      return Response.json([{ capability: "task.read", versions: ["1.0"] }]);
    if (url.pathname.endsWith("/resources"))
      return Response.json(mode === "denied" ? [] : ["PROD-1"]);
    if (mode === "move") await write("PROD-3");
    return Response.json({
      taskId: mode === "wrong" ? "TASK-3" : "TASK-2",
      productId: "PROD-1",
      title: "item",
      status: "todo",
    });
  };
  try {
    await write(pin.productId);
    expect(
      importTaskInput.safeParse({ ...input, taskId: "TASK-1/../../" }).success,
    ).toBe(false);
    await expect(
      importCartTask(root, { ...input, namespaceId: "foreign" }, env, send),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(requests).toHaveLength(0);
    for (const [value, count] of [
      ["swapped", 1],
      ["denied", 3],
      ["wrong", 4],
      ["move", 4],
    ] as const) {
      mode = value;
      requests.length = 0;
      await expect(
        importCartTask(root, input, env, send),
      ).rejects.toMatchObject({
        code: mode === "move" ? "CONFLICT" : "BAD_GATEWAY",
      });
      expect(requests).toHaveLength(count);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
