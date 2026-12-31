import { createHmac, randomUUID } from "node:crypto";
import { integrationSecret } from "../apps/server/src/secret-source";

const prefix = "X_CARTOGRAPHER_TASK_WEBHOOK_";

// Verify the dedicated bridge before sending even a signed binding probe.
// These requests contain no task, signature, cookie or management credential.
async function checkGateway(origin: string) {
  const checks = [
    ["/trpc/session", "GET", 404],
    ["/trpc/projects.list", "GET", 404],
    ["/api/worker", "POST", 404],
    ["/api/worker/poll", "POST", 404],
    ["/health", "GET", 404],
    ["/api/xcart/tasks?extra=1", "POST", 404],
    ["/api/xcart/tasks", "GET", 405],
    ["/api/xcart/tasks", "POST", 401],
  ] as const;
  for (const [path, method, expected] of checks) {
    const res = await fetch(origin + path, {
      method, redirect: "error", signal: AbortSignal.timeout(5000),
    }).catch(() => null);
    if (!res) throw Error(`Gateway ${method} ${path} unavailable or redirected`);
    await res.body?.cancel();
    if (res.status !== expected)
      throw Error(`Gateway ${method} ${path} expected HTTP ${expected}, got ${res.status}`);
  }
}

export async function checkXCartWebhook(args: string[], env: NodeJS.ProcessEnv) {
  const gateway = args[0] === "--gateway";
  if (gateway) args = args.slice(1);
  const expected = new Map<string, string>();
  const products = new Set<string>();
  if (!args.length) throw Error("Specify each approved WS-id:PROD-id=project binding");
  for (const arg of args) {
    const match = /^(WS-[0-9]+:(PROD-[0-9]+))=([a-zA-Z0-9][a-zA-Z0-9._-]{0,79})$/.exec(arg);
    if (!match || products.has(match[2])) throw Error("Invalid binding or duplicate product");
    expected.set(match[1], match[3]);
    products.add(match[2]);
  }
  const scope = env[prefix + "SCOPE"]?.split(",").map(s => s.trim()) ?? [];
  if (scope.length !== expected.size || new Set(scope).size !== scope.length || scope.some(s => !expected.has(s)))
    throw Error("Sender scope differs from the approved bindings");

  const raw = env[prefix + "URL"]?.trim() ?? "";
  const url = new URL(raw);
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/api/xcart/tasks" ||
      !(url.protocol === "https:" || (url.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname))))
    throw Error("Use the HTTPS /api/xcart/tasks endpoint or loopback HTTP");
  const key = await integrationSecret(env, prefix + "SECRET");
  if (!key) throw Error("Sender key missing, unreadable or configured twice");

  if (gateway) await checkGateway(url.origin);
  for (const [binding, projectId] of expected) {
    const nonce = randomUUID();
    const body = JSON.stringify({ operation: "check-binding-v1", nonce, productId: binding.split(":")[1], projectId });
    const sign = (text: string) => createHmac("sha256", key).update(text).digest("hex");
    const probe = async (signature: string) => {
      const res = await fetch(url, {
        method: "POST", body, redirect: "error", signal: AbortSignal.timeout(5000),
        headers: { "content-type": "application/json", "X-XCart-Signature-256": signature },
      }).catch(() => null);
      if (!res) throw Error("Endpoint unavailable or redirected");
      return res;
    };
    const negative = await probe(sign(body + " "));
    await negative.body?.cancel();
    if (negative.status !== 401) throw Error("Expected HTTP 401 for invalid signature, got " + negative.status);
    const response = await probe(sign(body));
    const reply = await response.json().catch(() => null) as Record<string, unknown> | null;
    if (response.status !== 200 || reply?.status !== "binding_verified" || reply.nonce !== nonce) {
      const reason = ["unbound", "ambiguous", "wrong_project"].find(s => s === reply?.error);
      throw Error(binding + " failed verification, " + (reason ?? "HTTP " + response.status));
    }
  }
  return expected.size;
}

if (import.meta.main) {
  try {
    console.log("Verified x-cart bindings", await checkXCartWebhook(process.argv.slice(2), process.env));
  } catch (error) {
    // Never print parser diagnostics containing an operator-supplied URL.
    console.error(error instanceof Error && error.constructor === Error ? error.message : "Invalid configuration or response");
    process.exitCode = 1;
  }
}
