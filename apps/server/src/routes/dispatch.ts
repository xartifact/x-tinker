import { authorizedReviewer, reviewRepair } from "../dispatch/approval.js";
import { dispatchDiagnostic } from "../dispatch/diagnostic.js";
import { integrationSecret } from "../secret-source.js";
import { createHmac, timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { settleDispatch } from "../work-items/store.js";

const maxPayloadBytes = 64 * 1024;

/** Header carrying the HMAC-SHA256 of the raw callback body, as `sha256=<hex>`. */
export const DISPATCH_SIGNATURE_HEADER = "X-XTinker-Signature-256";

export function signDispatchBody(raw: Uint8Array | string, secret: string): string {
  return `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`;
}

function signatureMatches(header: string | undefined, raw: Uint8Array, secret: string): boolean {
  if (!header || !/^sha256=[0-9a-f]{64}$/i.test(header)) return false;
  const supplied = Buffer.from(header.slice(7), "hex");
  const expected = createHmac("sha256", secret).update(raw).digest();
  return timingSafeEqual(expected, supplied);
}

/**
 * Receives the result of a dispatched fix.
 *
 * The node signs the exact bytes it sent, so the body is verified before it is
 * parsed: a callback for a run this service did not dispatch must not be able
 * to name a work item. Only the stored run id settles an item, and a repeat of
 * the result that is already stored is answered with 200 without a transition,
 * because the node retries until it gets one.
 */
export function createDispatchRouter(env: NodeJS.ProcessEnv = process.env) {
  const router = new Hono();

  router.post("/approval", bodyLimit({ maxSize: 8192 }), async c => {
    c.header("Cache-Control", "no-store");
    if (!await authorizedReviewer(env, c.req.header("authorization")))
      return c.json({ allowed: false }, 401);
    try {
      return c.json(await reviewRepair(env, await c.req.json()));
    } catch {
      return c.json({ allowed: false }, 403);
    }
  });

  router.post(
    "/callback",
    bodyLimit({ maxSize: maxPayloadBytes, onError: (c) => c.json({ error: "Payload too large" }, 413) }),
    async (c) => {
      const secret = await integrationSecret(env, "X_TINKER_DISPATCH_SECRET");
      if (!secret) return c.json({ error: "Dispatch callbacks are not configured" }, 503);

      const raw = new Uint8Array(await c.req.arrayBuffer());
      if (!signatureMatches(c.req.header(DISPATCH_SIGNATURE_HEADER), raw, secret)) {
        return c.json({ error: "Invalid dispatch signature" }, 401);
      }

      let payload: unknown;
      try {
        payload = JSON.parse(new TextDecoder().decode(raw));
      } catch {
        return c.json({ error: "Invalid callback payload" }, 400);
      }
      if (typeof payload !== "object" || payload === null) {
        return c.json({ error: "Invalid callback payload" }, 400);
      }
      const fields = payload as Record<string, unknown>;
      if (typeof fields.runId !== "string" || fields.runId === "" || fields.runId.startsWith("worker-")) {
        return c.json({ error: "Invalid callback payload: runId is required" }, 400);
      }

      if (["prUrl", "commitSha", "error"].some(key => fields[key] != null && typeof fields[key] !== "string"))
        return c.json({ error: "Invalid dispatch result" }, 400);
      if (fields.prUrl == null && (fields.commitSha != null || typeof fields.error !== "string" || !fields.error.trim()))
        return c.json({ error: "Expected a PR result or an explicit failure" }, 400);
      const error = typeof fields.error === "string"
        ? dispatchDiagnostic(fields.error, await integrationSecret(env, "X_TINKER_ARBITER_TOKEN"), secret)
        : undefined;
      const settlement = await settleDispatch({
        runId: fields.runId,
        callbackIdentity: { nodeId: fields.nodeId, workItemId: fields.workItemId, attemptId: fields.attemptId },
        prUrl: typeof fields.prUrl === "string" ? fields.prUrl : undefined,
        commitSha: typeof fields.commitSha === "string" ? fields.commitSha : undefined,
        error,
      });
      if (settlement.result === "pending") {
        c.header("Retry-After", "2");
        return c.json({ status: "pending" }, 425);
      }
      if (settlement.result === "invalid") return c.json({ error: "Invalid dispatch result" }, 400);
      if (settlement.result === "ignored") return c.json({ status: "ignored" });
      return c.json({ status: settlement.result, item: settlement.item });
    },
  );

  router.all("/callback", (c) => c.json({ error: "Use POST to deliver a dispatch result" }, 405));
  return router;
}
