import {
  createCartClient,
  type TaskView,
} from "../vendor/x-connect-read-only.js";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { eq } from "drizzle-orm";
import { getDb, workItems } from "@xartifact/x-tinker-db";
import {
  loadConfig,
  withConfigSnapshot,
  xcartWorkItemKey,
  type AppConfig,
} from "@xartifact/x-tinker-shared";
import { integrationSecret } from "../secret-source.js";

const product = z
  .string()
  .regex(/^PROD-[0-9]+$/)
  .max(80);
const id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const target = z
  .object({
    origin: z.string().refine((value) => {
      const url = URL.parse(value);
      return url?.protocol === "https:" && url.origin === value;
    }),
    instance: id,
    connection: id,
    projects: z
      .array(
        z
          .object({
            projectId: z.string().min(1),
            namespaceId: z.string().min(1),
            productId: product,
          })
          .strict(),
      )
      .min(1)
      .refine(
        (rows) =>
          new Set(rows.map((row) => row.projectId)).size === rows.length &&
          new Set(rows.map((row) => row.productId)).size === rows.length,
      ),
  })
  .strict();

export const importTaskInput = z
  .object({
    projectId: z.string().min(1),
    namespaceId: z.string().min(1),
    productId: product,
    taskId: z
      .string()
      .regex(/^TASK-[0-9]+$/)
      .max(80),
  })
  .strict();
type Input = z.infer<typeof importTaskInput>;

function settings(env: NodeJS.ProcessEnv) {
  try {
    return target.parse(JSON.parse(env.X_TINKER_CART_CONNECT ?? ""));
  } catch {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "Invalid x-cart connection",
    });
  }
}

function matches(
  config: AppConfig,
  pin: z.infer<typeof target>["projects"][number],
) {
  const found = config.projects.filter(
    (p) => p.xcartProductId === pin.productId,
  );
  return (
    found.length === 1 &&
    found[0].id === pin.projectId &&
    (found[0].namespaceId ?? "default") === pin.namespaceId
  );
}

export async function cartTargets(root: string, namespaceId?: string) {
  if (!process.env.X_TINKER_CART_CONNECT) return [];
  const config = await loadConfig(root);
  return settings(process.env).projects.filter(
    (p) =>
      (!namespaceId || p.namespaceId === namespaceId) && matches(config, p),
  );
}

type Send = (request: Request) => Promise<Response>;

// A single configured workspace shares task IDs with the existing webhook.
// Host selection, credentials and product grants are never controlled by the form.
export async function importCartTask(
  root: string,
  input: Input,
  env = process.env,
  send: Send = (request) => fetch(request),
) {
  const { origin, instance, connection, projects } = settings(env);

  const pins = projects.filter((p) => p.projectId === input.projectId);
  if (
    pins.length !== 1 ||
    pins[0].namespaceId !== input.namespaceId ||
    pins[0].productId !== input.productId ||
    !matches(await loadConfig(root), input)
  )
    throw new TRPCError({ code: "NOT_FOUND" });
  const token = await integrationSecret(env, "X_TINKER_CART_CONNECT_TOKEN");
  if (!token) throw new TRPCError({ code: "PRECONDITION_FAILED" });
  const signal = AbortSignal.timeout(10000);
  let task: TaskView;
  try {
    const client = createCartClient(
      { origin, instance, connection, token },
      (req) => send(new Request(req, { signal })),
    );
    task = await client.getTask(input.productId, input.taskId);
    if (task.title.includes("\0")) throw Error();
  } catch {
    throw new TRPCError({
      code: "BAD_GATEWAY",
      message: "Cannot verify x-cart task or grant",
    });
  }
  if (task.status !== "todo")
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Expected a todo task",
    });
  const { title } = task;
  return withConfigSnapshot(root, async (config) => {
    if (!matches(config, input)) throw new TRPCError({ code: "CONFLICT" });
    // Pull is insert-only. A late snapshot must not reset a decision or reopen
    // a work item already changed by the signed webhook.
    const key = xcartWorkItemKey(input.taskId);
    return getDb().transaction(async (tx) => {
      const [created] = await tx
        .insert(workItems)
        .values({
          source: "xcart_task",
          projectId: input.projectId,
          xcartProductId: input.productId,
          idempotencyKey: key,
          title,
          url: "",
          status: "received",
          policy: "approve",
        })
        .onConflictDoNothing({ target: workItems.idempotencyKey })
        .returning({ id: workItems.id });
      if (created) return { id: created.id, created: true };
      const [existing] = await tx
        .select()
        .from(workItems)
        .where(eq(workItems.idempotencyKey, key));
      if (
        !existing ||
        existing.projectId !== input.projectId ||
        existing.xcartProductId !== input.productId
      )
        throw new TRPCError({ code: "CONFLICT" });
      return { id: existing.id, created: false };
    });
  });
}
