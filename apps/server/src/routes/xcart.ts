import { createHmac, timingSafeEqual } from "node:crypto";
import { integrationSecret } from "../secret-source.js";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import type { AppConfig } from "@xartifact/x-tinker-shared";
import { loadConfig } from "@xartifact/x-tinker-shared";
import { applyXCartStatus } from "../work-items/store.js";

const maxPayloadBytes = 64 * 1024;

/** Header carrying the HMAC-SHA256 of the raw body, as bare lowercase hex. */
export const XCART_SIGNATURE_HEADER = "X-XCart-Signature-256";

// Use the actual delivery endpoint and signature without fabricating a task.
// A legacy receiver rejects this body because it has no task ID or status.
const preflight = z.object({
  operation: z.literal("check-binding-v1"),
  nonce: z.string().uuid(),
  productId: z.string().regex(/^PROD-[0-9]+$/).max(200),
  projectId: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/),
}).strict();

const taskEvent = z.object({
  taskId: z.string().min(1).max(200),
  // x-cart does not cap title or reason by character count. The raw body
  // limit bounds both, and only the title is persisted.
  title: z.string().min(1),
  // A task whose product cannot be resolved arrives as JSON null; that is a valid unbound task.
  productId: z.string().min(1).max(200).nullable().optional(),
  previousStatus: z.string().max(80).optional(),
  status: z.string().min(1).max(80),
  reason: z.string().optional(),
  url: z.string().url().optional(),
});

function signatureMatches(header: string | undefined, raw: Uint8Array, secret: string): boolean {
  if (!header || !/^[0-9a-f]{64}$/i.test(header)) return false;
  const supplied = Buffer.from(header, "hex");
  const expected = createHmac("sha256", secret).update(raw).digest();
  return timingSafeEqual(expected, supplied);
}

/**
 * Receives one x-cart status change.
 *
 * The sender commits the task and its ledger row first, then posts; a failed delivery is logged on
 * its side and never retried from here. So a bad signature is the only refusal: an unknown or
 * unclaimed product is not an error, it just means the row has no project to belong to.
 */
export function createXCartRouter(env: NodeJS.ProcessEnv = process.env) {
  const router = new Hono();

  router.post(
    "/tasks",
    bodyLimit({ maxSize: maxPayloadBytes, onError: (c) => c.json({ error: "Payload too large" }, 413) }),
    async (c) => {
      const secret = await integrationSecret(env, "X_TINKER_XCART_WEBHOOK_SECRET");
      if (!secret) return c.json({ error: "x-cart webhooks are not configured" }, 503);

      const raw = new Uint8Array(await c.req.arrayBuffer());
      if (!signatureMatches(c.req.header(XCART_SIGNATURE_HEADER), raw, secret)) {
        return c.json({ error: "Invalid x-cart signature" }, 401);
      }

      let payload: unknown;
      try {
        payload = JSON.parse(new TextDecoder().decode(raw));
      } catch {
        return c.json({ error: "Invalid x-cart payload" }, 400);
      }
      if (payload && typeof payload === "object" && "operation" in payload) {
        const check = preflight.safeParse(payload);
        if (!check.success) return c.json({ error: "Invalid preflight" }, 400);
        const { nonce, productId, projectId } = check.data;
        const config = await loadConfig(process.env.CONFIG_ROOT ?? process.cwd());
        const matches = config.projects.filter(p => p.xcartProductId === productId);
        if (!matches.length) return c.json({ error: "unbound" }, 409);
        if (matches.length !== 1) return c.json({ error: "ambiguous" }, 409);
        if (matches[0].id !== projectId) return c.json({ error: "wrong_project" }, 409);
        return c.json({ status: "binding_verified", nonce }, 200, { "Cache-Control": "no-store" });
      }
      const parsed = taskEvent.safeParse(payload);
      if (!parsed.success) return c.json({ error: "Invalid x-cart payload" }, 400);

      const event = parsed.data;
      // The secret comes from the injected env so a test can supply it; the project binding is the
      // service's own configuration and is read the same way every other route reads it.
      const matched = resolveProject(
        await loadConfig(process.env.CONFIG_ROOT ?? process.cwd()),
        event.productId,
      );
      const projectId = await applyXCartStatus({
        taskId: event.taskId,
        productId: event.productId,
        title: event.title,
        url: event.url ?? "",
        status: event.status,
        projectId: matched,
      });
      // The product matched zero or many projects: the row is kept, unbound. The sender cannot
      // repair a binding, so this is a notice rather than a client error.
      return c.json({ status: "accepted", projectId }, projectId === "" ? 202 : 200);
    },
  );

  router.all("/tasks", (c) => c.json({ error: "Use POST to deliver an x-cart status change" }, 405));
  return router;
}

/**
 * The single project bound to this product, or `""`.
 *
 * A product bound to more than one project is ambiguous, and guessing one of them would file the
 * task against the wrong repository. Both that and no binding at all leave the row unbound.
 */
function resolveProject(config: AppConfig, productId: string | null | undefined): string {
  if (!productId) return "";
  const matches = config.projects.filter((project) => project.xcartProductId === productId);
  return matches.length === 1 ? matches[0].id : "";
}
