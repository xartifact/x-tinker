import type { Hono } from "hono";
import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";

/**
 * Start the Hono server.
 * In production with UI_DIST_PATH set, serves the built UI as a SPA fallback.
 */
export function serve(app: Hono, port: number): void {
  const hostname = process.env.X_TINKER_HOST ?? "0.0.0.0";
  console.log(`[x-tinker] Starting on http://${hostname}:${port}`);

  const uiDist = process.env.UI_DIST_PATH;
  const indexPath = uiDist && resolve(uiDist, "index.html");
  if (uiDist && indexPath && existsSync(indexPath)) {
    const indexHtml = readFileSync(indexPath, "utf-8");

    app.get("/", (c) => c.html(indexHtml));
    app.get("/*", (c) => {
      const url = new URL(c.req.url);
      const filePath = resolve(uiDist, url.pathname.slice(1));
      if (existsSync(filePath) && !filePath.endsWith(".html")) {
        const content = readFileSync(filePath);
        const ext = filePath.split(".").pop() ?? "";
        const mime: Record<string, string> = {
          js: "application/javascript",
          css: "text/css",
          svg: "image/svg+xml",
          png: "image/png",
          ico: "image/x-icon",
          json: "application/json",
          html: "text/html",
        };
        return c.body(content, 200, { "Content-Type": mime[ext] ?? "application/octet-stream" });
      }
      // SPA fallback
      return c.html(indexHtml);
    });

    console.log(`[x-tinker] Serving UI from ${uiDist}`);
  } else {
    app.get("/", (c) => c.json({ service: "x-tinker", status: "ok" }));
  }

  Bun.serve({
    hostname,
    port,
    fetch: app.fetch,
  });

  if (process.env.X_TINKER_LOOPBACK === "1" && !["0.0.0.0", "::", "localhost", "127.0.0.1"].includes(hostname)) {
    Bun.serve({ hostname: "127.0.0.1", port, fetch: app.fetch });
  }

  console.log(`[x-tinker] Ready at http://${hostname}:${port}`);
}
