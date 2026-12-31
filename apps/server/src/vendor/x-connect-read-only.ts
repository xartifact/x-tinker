/** Standalone 1.0 clients. No runtime dependencies beyond the Fetch and URL APIs. */
export type ReadOnlyBinding = Readonly<{
  origin: string;
  instance: string;
  connection: string;
  token: string;
}>;
export type ReadOnlyTransport = (request: Request) => Promise<Response>;
export type TaskView = { taskId: string; productId: string; title: string; status: string };

const id = /^[A-Za-z0-9_-]{1,128}$/;
const product = /^PROD-[0-9]+$/;
const task = /^TASK-[0-9]+$/;

function requireValue(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Error(reason);
}

function matches(value: unknown, pattern: RegExp): value is string {
  return typeof value === "string" && pattern.test(value);
}

function text(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function exact(value: unknown, keys: string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function v1(value: unknown) {
  return Array.isArray(value) && value.length === 1 && value[0] === "1.0";
}

const maxResponseBytes = 64 * 1024;

// Count the decoded HTTP body bytes, independent of Content-Length and chunk boundaries.
async function readJson(response: Response, url: string): Promise<unknown> {
  const stream = response.body?.getReader();
  try {
    requireValue(!response.redirected && (!response.url || response.url === url), "unexpected destination");
    requireValue(response.status === 200, "HTTP " + response.status);
    requireValue(stream, "missing response body");
    const length = response.headers.get("content-length");
    if (length !== null && !response.headers.has("content-encoding") && /^[0-9]+$/.test(length)) {
      requireValue(Number(length) <= maxResponseBytes, "response exceeds 64 KiB");
    }
    const bytes = new Uint8Array(maxResponseBytes);
    let used = 0;
    for (;;) {
      const part = await stream.read();
      if (part.done) break;
      requireValue(part.value.byteLength <= maxResponseBytes - used, "response exceeds 64 KiB");
      bytes.set(part.value,used);
      used += part.value.byteLength;
    }
    try {
      return JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(bytes.subarray(0,used)));
    } catch {
      throw new Error("invalid JSON response");
    }
  } catch (error) {
    // Cancellation can outlive this call, e.g. when a transport tees a response.
    if (stream) void stream.cancel().catch(() => {});
    throw error;
  } finally {
    stream?.releaseLock();
  }
}

function reader(binding: ReadOnlyBinding, transport: ReadOnlyTransport,
                application: "x-herald" | "x-cartographer") {
  const { origin, instance, connection, token } = binding;
  requireValue(typeof origin === "string" && origin.startsWith("https://") &&
    URL.canParse(origin) && new URL(origin).origin === origin, "invalid HTTPS origin");
  requireValue(matches(instance,id) && matches(connection,id), "invalid binding ID");
  requireValue(matches(token,/^[a-zA-Z0-9._~+/-]+=*$/), "invalid bearer token");
  const api = origin + "/connect/v1";
  const catalog = application === "x-herald";
  const capability = catalog ? "model.catalog" : "task.read";

  async function get(path?: string): Promise<unknown> {
    const url = path === undefined ? origin + "/.well-known/x-artifact.json" : api + path;
    const headers = new Headers({ Accept: "application/json" });
    if (path !== undefined) {
      headers.set("Authorization","Bearer " + token);
      headers.set("X-Connect-Connection",connection);
    }
    const request = new Request(url, {
      method:"GET", headers, redirect:"error", credentials:"omit", cache:"no-store", referrerPolicy:"no-referrer"
    });
    return readJson(await transport(request),url);
  }

  async function resources(): Promise<string[]> {
    const manifest = await get();
    requireValue(exact(manifest,["application","instance","issuer","api","protocols"]) &&
      manifest.application === application && manifest.instance === instance &&
      manifest.issuer === origin && manifest.api === api && v1(manifest.protocols), "invalid manifest");
    const capabilities = await get("/capabilities");
    requireValue(Array.isArray(capabilities) && capabilities.every(entry =>
      exact(entry,["capability","versions"]) && text(entry.capability) && v1(entry.versions)) &&
      capabilities.some(entry => entry.capability === capability), "missing or invalid capability");
    const list = await get("/resources");
    requireValue(Array.isArray(list) && list.every(item => catalog ? text(item) : matches(item,product)),
      "invalid resources");
    return list;
  }
  return { resources, get };
}

export function createHeraldClient(binding: ReadOnlyBinding, transport: ReadOnlyTransport = fetch) {
  const { resources } = reader(binding,transport,"x-herald");
  return { listModels: resources };
}

export function createCartClient(binding: ReadOnlyBinding, transport: ReadOnlyTransport = fetch) {
  const { resources, get } = reader(binding,transport,"x-cartographer");
  return {
    listProducts: resources,
    async getTask(productId: string, taskId: string): Promise<TaskView> {
      requireValue(matches(productId,product) && matches(taskId,task), "invalid product or task ID");
      requireValue((await resources()).includes(productId), "product not authorized");
      const value = await get("/products/" + productId + "/tasks/" + taskId);
      requireValue(exact(value,["taskId","productId","title","status"]) &&
        value.taskId === taskId && value.productId === productId && text(value.title) && text(value.status),
        "invalid task response");
      return { taskId, productId, title:value.title, status:value.status };
    }
  };
}
