import { expect, test } from "bun:test";
import { ErrorReporter } from "../src/reporter";

test("sampling, transient retry with identical body, and permanent failure", async () => {
  const bodies: string[] = [];
  const statuses = [503, 202, 400, 429, 503];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      bodies.push(await req.text());
      return new Response(null, { status: statuses.shift() });
    },
  });
  try {
    const config = { serverUrl: server.url.href, projectId: "demo", maxRetries: 1 };
    const error = new Error("sdk");
    expect(await new ErrorReporter({ ...config, sampleRate: 0 }).report(error)).toBeNull();
    expect(bodies).toHaveLength(0);
    const reporter = new ErrorReporter(config);
    const result = await reporter.report(error);
    expect(result).toEqual({ eventId: JSON.parse(bodies[0]).id, status: 202 });
    expect(bodies[1]).toBe(bodies[0]);
    expect((await reporter.report(error))?.status).toBe(400);
    expect((await reporter.report(error))?.status).toBe(503);
    expect(bodies).toHaveLength(5);
  } finally {
    await server.stop(true);
  }
});

test("timeouts are bounded and reporting errors do not escape", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch() {
      await Bun.sleep(300);
      return new Response();
    },
  });
  try {
    const config = { serverUrl: server.url.href, projectId: "demo", timeoutMs: 30, maxRetries: 0 };
    expect(await new ErrorReporter(config).report(new Error("slow"))).toBeNull();
    expect(await new ErrorReporter({ ...config, serverUrl: "invalid" }).report(new Error())).toBeNull();
  } finally {
    await server.stop(true);
  }
});
