import { constants, type BigIntStats } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute } from "node:path";

// Use the open file's metadata, never a stored hash of the shared secret.
function fileVersion(info: BigIntStats) {
  return [info.dev, info.ino, info.mtimeNs, info.ctimeNs].join(":");
}

export function secretReader(env: NodeJS.ProcessEnv, name: string) {
  const value = env[name];
  const file = env[name + "_FILE"];
  if (file) {
    if (value || !isAbsolute(file)) throw new Error(`Invalid webhook secret source: ${name}`);
    return async () => {
      const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
      try {
        const info = await handle.stat({ bigint: true });
        if (!info.isFile() || info.size > 8192n) throw new Error("Invalid webhook secret file");
        const version = fileVersion(info);
        const value = (await handle.readFile("utf8")).replace(/\r?\n$/, "");
        if (!value.trim() || /[\r\n\0]/.test(value) || fileVersion(await handle.stat({ bigint: true })) !== version)
          throw new Error("Invalid webhook secret file");
        return { value, version };
      } finally {
        await handle.close();
      }
    };
  }
  if (!value?.trim()) throw new Error(`Missing webhook secret environment variable: ${name}`);
  return async () => ({ value, version: null });
}

// Optional integrations must fail closed without making the Worker unavailable.
export async function integrationSecret(env: NodeJS.ProcessEnv, name: string): Promise<string | null> {
  try {
    const { value } = await secretReader(env, name)();
    return value.trim() || null;
  } catch {
    return null;
  }
}
