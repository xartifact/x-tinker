import { Hono } from "hono";
import { bearerAuth } from "hono/bearer-auth";
import { trpcServer } from "@hono/trpc-server";
import { appRouter } from "../trpc/router.js";

export function createTrpcRouter(adminToken: string | undefined) {
  const router = new Hono();
  const token = adminToken?.trim();
  router.use("/*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    if (!token) return c.json({ error: { message: "Set X_TINKER_ADMIN_TOKEN to enable management." } }, 503);
    await next();
  });
  if (token) router.use("/*", bearerAuth({ token }));
  router.get("/session", (c) => c.json({ authenticated: true }));
  router.use("/*", trpcServer({ router: appRouter, allowMethodOverride: true, createContext: () => ({}) }));
  return router;
}
