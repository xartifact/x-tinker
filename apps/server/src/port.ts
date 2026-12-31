import { loadConfig } from "@xartifact/x-tinker-shared";
import { z } from "zod";

export const portSchema = z.number().int().min(1).max(65535);

export async function resolvePort(env: NodeJS.ProcessEnv) {
  const raw = env.PORT?.trim();
  const value = raw === undefined
    ? (await loadConfig(env.CONFIG_ROOT ?? process.cwd())).server.port
    : /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!portSchema.safeParse(value).success) {
    throw new Error(`${raw === undefined ? "server.port" : "PORT"} must be an integer from 1 to 65535`);
  }
  return value;
}
