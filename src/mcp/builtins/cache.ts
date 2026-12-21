import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { getDataDir } from "../../store/paths.js";
import { withMcpStorageLock } from "../storage-lock.js";

export const SETUP_TIMEOUT = 240_000;

export function cachePath(name: string): string {
  return resolve(getDataDir(), "tools", "mcp", name);
}

export async function fileDigest(path: string): Promise<string | undefined> {
  const file = await lstat(path).catch(() => undefined);
  if (!file?.isFile() || file.size > 32 * 1024 * 1024) return undefined;
  return createHash("sha256").update(await readFile(path)).digest("hex");
}

export async function ensureDirectory(
  destination: string,
  ready: (directory: string) => Promise<boolean>,
  install: (directory: string) => Promise<void>,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  if (await ready(destination)) return;
  await withMcpStorageLock(destination, async () => {
    if (await ready(destination)) return;
    const parent = dirname(destination);
    await mkdir(parent, { recursive: true, mode: 0o700 });
    const stage = await mkdtemp(join(parent, ".setup-"));
    try {
      const next = join(stage, "next");
      await mkdir(next, { mode: 0o700 });
      await install(next);
      if (!await ready(next)) throw new Error("Downloaded MCP installation failed verification.");
      signal.throwIfAborted();
      await rename(destination, join(stage, "previous")).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
      await rename(next, destination);
    } finally {
      await rm(stage, { force: true, recursive: true, maxRetries: 3 }).catch(() => undefined);
    }
  }, signal, SETUP_TIMEOUT);
}
