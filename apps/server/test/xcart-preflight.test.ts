import { test, expect } from "bun:test";
import { checkXCartWebhook } from "../../../scripts/check-xcart-webhook";

test("x-cart preflight rejects excessive scopes, redirects, unsigned acceptance and stale responses", async () => {
  let calls = 0;
  let mode = "redirect";
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(req) {
      calls++;
      if (mode === "redirect") return Response.redirect(new URL("/other", req.url), 307);
      if (mode === "stale" && calls === 1) return new Response(null, { status: 401 });
      return Response.json({ status: "binding_verified", nonce: crypto.randomUUID() });
    },
  });
  const pair = "WS-000:PROD-004";
  const env = {
    X_CARTOGRAPHER_TASK_WEBHOOK_SECRET: "test",
    X_CARTOGRAPHER_TASK_WEBHOOK_SCOPE: pair,
    X_CARTOGRAPHER_TASK_WEBHOOK_URL: server.url.origin + "/api/xcart/tasks",
  };
  const args = [pair + "=x-tinker"];
  try {
    for (const scope of ["", pair + "," + pair, pair + ",WS-000:PROD-005", "WS-001:PROD-004"]) {
      await expect(checkXCartWebhook(args, { ...env, X_CARTOGRAPHER_TASK_WEBHOOK_SCOPE: scope })).rejects.toThrow("scope");
    }
    await expect(checkXCartWebhook(args, { ...env, X_CARTOGRAPHER_TASK_WEBHOOK_URL: "http://example.org/api/xcart/tasks" })).rejects.toThrow("HTTPS");
    expect(calls).toBe(0);
    await expect(checkXCartWebhook(args, env)).rejects.toThrow("redirected");
    expect(calls).toBe(1);
    mode = "unsigned";
    await expect(checkXCartWebhook(args, env)).rejects.toThrow("Expected HTTP 401");
    mode = "stale";
    calls = 0;
    await expect(checkXCartWebhook(args, env)).rejects.toThrow("failed verification");
    expect(calls).toBe(2);
  } finally {
    server.stop(true);
  }
});

test("dedicated x-cart gateway checks isolation before signing any binding probe", async () => {
  const pair = "WS-000:PROD-004";
  const args = ["--gateway", pair + "=x-tinker"];
  const seen: string[] = [];
  let signed = 0;
  let wrong = "";
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const key = req.method + " " + url.pathname + url.search;
      if (req.headers.has("X-XCart-Signature-256")) {
        signed++;
        if (signed % 2) return new Response(null, { status: 401 });
        const { nonce } = await req.json() as { nonce: string };
        return Response.json({ status: "binding_verified", nonce });
      }
      seen.push(key);
      if (key === wrong) return new Response(null, { status: 200 });
      const status = key === "GET /api/xcart/tasks" ? 405 : key === "POST /api/xcart/tasks" ? 401 : 404;
      return new Response(null, { status });
    },
  });
  const env = {
    X_CARTOGRAPHER_TASK_WEBHOOK_SECRET: "test",
    X_CARTOGRAPHER_TASK_WEBHOOK_SCOPE: pair,
    X_CARTOGRAPHER_TASK_WEBHOOK_URL: server.url.origin + "/api/xcart/tasks",
  };
  try {
    await expect(checkXCartWebhook(["--gateway"], env)).rejects.toThrow("binding");
    expect(seen).toEqual([]);
    for (wrong of ["GET /trpc/projects.list", "POST /api/worker/poll", "GET /health",
      "POST /api/xcart/tasks?extra=1", "GET /api/xcart/tasks", "POST /api/xcart/tasks"]) {
      await expect(checkXCartWebhook(args, env)).rejects.toThrow(wrong + " expected HTTP");
      expect(signed).toBe(0);
    }
    wrong = "";
    seen.length = 0;
    expect(await checkXCartWebhook(args, env)).toBe(1);
    expect(seen).toHaveLength(8);
    expect(signed).toBe(2);
    seen.length = 0;
    expect(await checkXCartWebhook(args.slice(1), env)).toBe(1);
    expect(seen).toEqual([]);
  } finally {
    server.stop(true);
  }
});
