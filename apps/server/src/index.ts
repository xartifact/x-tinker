import { startReconciliation } from "./dispatch/reconcile.js";
import {nativeRouter} from "./dispatch/worker.js";
/**
 * x-tinker server — receives runtime errors and repository events.
 *
 * Configuration via environment variables:
 *   PORT            - Server port (default: 3200)
 *   DB_DIR          - PGlite data directory (default: ".x-tinker/db")
 *   CONFIG_ROOT     - Directory containing .x-tinker/config.json
 */

import { Hono } from "hono";
import { cors } from "hono/cors";
import { logger } from "hono/logger";
import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { resumeDispatches } from "./dispatch/index.js";
import { serve } from "./serve.js";
import { resolvePort } from "./port.js";
import { runtimeEventRouter } from "./routes/runtime-events.js";
import { createTrpcRouter } from "./routes/trpc.js";
import { createWebhookRouter } from "./routes/webhooks.js";
import { createDispatchRouter } from "./routes/dispatch.js";
import { createXCartRouter } from "./routes/xcart.js";
import { loadWebhookConnections } from "./repository-events/connections.js";
import { createDb } from "@xartifact/x-tinker-db";

const app = new Hono();

// ─── Middleware ────────────────────────────────────────────────
app.use("*", logger());
app.use("*", cors());

// ─── Routes ────────────────────────────────────────────────────
app.get("/health", (c) => c.json({ status: "healthy" }));

app.route("/api/worker",nativeRouter());
app.route("/api", runtimeEventRouter);
app.route("/api/webhooks", createWebhookRouter(loadWebhookConnections(process.env)));
// The node signs its result back here; the path is what a dispatch body carries
// as `callbackUrl`, so it must stay at /api/dispatch/callback.
app.route("/api/dispatch", createDispatchRouter());
// x-cartographer posts task status changes here; the path is its configured webhook URL.
app.route("/api/xcart", createXCartRouter());
// tRPC config API
app.route("/trpc", createTrpcRouter(process.env.X_TINKER_ADMIN_TOKEN));

// ─── Start ─────────────────────────────────────────────────────
const PORT = await resolvePort(process.env);
// Dispatch callbacks must use the actual listener until the next restart.
process.env.PORT = String(PORT);
const configuredDbDir = process.env.DB_DIR;
const DB_DIR = configuredDbDir ?? resolve(process.cwd(), ".x-tinker/db");

console.log(`[x-tinker] Initializing database at ${DB_DIR}`);
if (configuredDbDir === undefined) {
  await mkdir(dirname(DB_DIR), { recursive: true });
}
await createDb(DB_DIR);
console.log(`[x-tinker] Database ready`);

serve(app, PORT);
await resumeDispatches();
startReconciliation();
