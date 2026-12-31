import { secretReader } from "../secret-source.js";
import { z } from "zod";

const connectionSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/),
  provider: z.enum(["github", "gitlab", "gitea"]),
  instanceUrl: z
    .string()
    .url()
    .refine((value) => {
      try {
        const url = new URL(value);
        return (
          url.protocol === "https:" &&
          !url.username &&
          !url.password &&
          url.pathname === "/" &&
          !url.search &&
          !url.hash
        );
      } catch {
        return false;
      }
    })
    .optional(),
  secretEnv: z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/),
  repositories: z
    .array(
      z.object({
        repositoryId: z.string().regex(/^[1-9][0-9]*$/),
        projectId: z.string().min(1),
      }),
    )
    .min(1),
});

export interface WebhookConnection {
  id: string;
  provider: z.infer<typeof connectionSchema>["provider"];
  origin: string;
  readSecret: () => Promise<{ value: string; version: string | null }>;
  projectsByRepository: ReadonlyMap<string, string>;
}

export function loadWebhookConnections(env: NodeJS.ProcessEnv): ReadonlyMap<string, WebhookConnection> {
  const raw = env.X_TINKER_WEBHOOK_CONNECTIONS;
  if (!raw?.trim()) return new Map();

  let input: unknown;
  try {
    input = JSON.parse(raw);
  } catch {
    throw new Error("X_TINKER_WEBHOOK_CONNECTIONS must be a JSON array");
  }

  const parsed = z.array(connectionSchema).safeParse(input);
  if (!parsed.success) {
    const fields = parsed.error.issues.map((issue) => issue.path.join(".") || "connections");
    throw new Error(`Invalid X_TINKER_WEBHOOK_CONNECTIONS fields: ${fields.join(", ")}`);
  }

  const connections = new Map<string, WebhookConnection>();
  for (const config of parsed.data) {
    if (connections.has(config.id)) throw new Error(`Duplicate webhook connection: ${config.id}`);
    const readSecret = secretReader(env, config.secretEnv);
    const projectsByRepository = new Map(config.repositories.map((repo) => [repo.repositoryId, repo.projectId]));
    if (projectsByRepository.size !== config.repositories.length) {
      throw new Error(`Duplicate repository binding in webhook connection: ${config.id}`);
    }

    if (config.provider !== "github" && !config.instanceUrl) throw Error("Missing instance URL");
    connections.set(config.id, {
      id: config.id,
      provider: config.provider,
      origin: new URL(config.instanceUrl ?? "https://github.com").origin,
      readSecret,
      projectsByRepository,
    });
  }

  return connections;
}
