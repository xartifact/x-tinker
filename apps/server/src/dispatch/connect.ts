import { z } from "zod";
import { dispatchHarnesses, type ProjectConfig } from "@xartifact/x-tinker-shared";
import { integrationSecret } from "../secret-source.js";

const id = z.string().regex(/^[a-zA-Z0-9._:-]{1,128}$/);
const target = z.object({
  projectId: id, namespaceId: id, remote: z.string().min(1),
  origin: z.string().url().refine(s => s.startsWith("https://") && new URL(s).origin === s),
  provider: id, instance: id, resource: id, harness: z.enum(dispatchHarnesses),
  publish: z.boolean().default(false),
  tokenEnv: z.string().regex(/^X_TINKER_CONNECT_TOKEN_[A-Z0-9_]+$/),
}).strict();
const capability = "repository.repair";
const version = "1.0";
const scope = "repository.repair.invoke";

function requireMatch(ok: unknown): asserts ok {
  if (!ok) throw new Error("App Connect target, permission or version mismatch");
}

// The administrator pins the deployment and repository outside the project API.
// Neither a browser request nor a discovery response chooses the token destination.
export async function repairConnection(project: ProjectConfig, env: NodeJS.ProcessEnv, transport = fetch) {
  const targets = z.array(target).parse(JSON.parse(env.X_TINKER_CONNECT_TARGETS ?? "[]"));
  const matches = targets.filter(t => t.projectId === project.id && t.namespaceId === (project.namespaceId ?? "default"));
  requireMatch(matches.length === 1);
  const { origin, provider, instance, resource, harness, publish, tokenEnv, remote } = matches[0];
  requireMatch(remote === project.repo.remote);
  const token = await integrationSecret(env, tokenEnv);
  requireMatch(token);
  const api = origin + "/connect/v1";
  async function request(path: string, data?: unknown, method = data ? "POST" : "GET", extra: Record<string,string> = {}) {
    const url = path ? api + path : origin + "/.well-known/x-artifact.json";
    const headers: Record<string,string> = { ...extra };
    if (path) headers.authorization = "Bearer " + token;
    if (data) headers["content-type"] = "application/json";
    const res = await transport(url, {
      method, headers, redirect: "error", credentials: "omit", signal: AbortSignal.timeout(5000),
      body: data ? JSON.stringify(data) : undefined,
    });
    requireMatch(!res.redirected && (!res.url || res.url === url));
    if (method === "DELETE") {
      requireMatch([200, 204].includes(res.status));
      return null;
    }
    requireMatch(path === "/invocations" ? [200, 202].includes(res.status) :
      res.status === (path === "/connections" ? 201 : 200));
    return await res.json() as unknown;
  }
  const manifest = z.object({
    application: z.literal("x-arbiter"), instance: z.literal(provider), api: z.literal(api),
    issuer: z.literal(origin), protocols: z.array(z.string()),
  }).parse(await request(""));
  requireMatch(manifest.protocols.includes(version));
  const pin = { origin, provider, instance, resource, harness, publish, remote, namespaceId: matches[0].namespaceId };
  function current() {
    const saved = project.repairConnection;
    requireMatch(saved && saved.capability === capability && saved.version === version && id.safeParse(saved.connection).success && Object.entries(pin).every(([key,value]) => saved[key as keyof typeof pin] === value));
    return saved;
  }
  async function revoke(connection: string) {
    await request("/connections/" + encodeURIComponent(connection), undefined, "DELETE");
  }
  async function check(connection: string) {
    const input = { connection, resource, harness, publish };
    const result = await request("/repair/preflight", input);
    z.object({
      provider: z.literal(provider), connection: z.literal(connection), resource: z.literal(resource),
      harness: z.literal(harness), publish: z.literal(publish), allowed: z.literal(true),
    }).parse(result);
    return { ...pin, connection, version, capability };
  }
  return {
    async enable() {
      if (project.repairConnection) return check(current().connection);
      const capabilities = z.array(z.object({ capability: z.string(), versions: z.array(z.string()) }))
        .parse(await request("/capabilities"));
      requireMatch(capabilities.some(c => c.capability === capability && c.versions.includes(version)));
      requireMatch(z.array(z.string()).parse(await request("/resources")).includes(resource));
      const binding = z.object({
        id, provider: z.literal(provider), instance: z.literal(instance), protocol: z.literal(version),
        capability: z.literal(capability), version: z.literal(version), resources: z.tuple([z.literal(resource)]),
        scopes: z.array(z.string()),
      }).parse(await request("/connections", {
        instance, provider, protocols: [version], capability, versions: [version], resources: [resource],
      }));
      try {
        requireMatch([scope, "invocations.read", ...(publish ? ["repository.repair.publish"] : [])]
          .every(s => binding.scopes.includes(s)));
        return await check(binding.id);
      } catch (error) {
        await revoke(binding.id);
        throw error;
      }
    },
    async submit(input: { workItemId: string; attemptId: string; revision: string; approvalId: string; instruction: string }) {
      const { connection } = current();
      return request("/invocations", { connection, capability, version, input: { ...input, resource, harness, publish } },
        "POST", { "Idempotency-Key": input.attemptId });
    },
    async query(attemptId: string, invocationId: string | null) {
      const path = invocationId ? "/invocations/" + encodeURIComponent(invocationId) : "/attempts/" + encodeURIComponent(attemptId);
      return request(path, undefined, "GET", { "X-Connect-Connection": current().connection });
    },
    async references(invocationId: string) {
      const { connection } = current();
      const reply = await request("/invocations/" + encodeURIComponent(invocationId) + "/references",
        undefined, "GET", { "X-Connect-Connection": connection });
      return z.object({
        provider: z.literal(provider), connection: z.literal(connection), invocationId: z.literal(invocationId),
        references: z.array(z.object({
          kind: z.enum(["session", "workspace", "trace"]),
          id: z.string().regex(/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$/),
        }).strict()).max(30),
      }).strict().parse(reply).references;
    },
    discard: revoke,
    async disable() { await revoke(current().connection); },
    async preflight() { return check(current().connection); },
  };
}
