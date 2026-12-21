import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { getDataDir } from "../store/paths.js";
import { McpTransportError } from "./transport.js";

async function staleDirectory(path: string): Promise<boolean> {
  const info = await stat(path).catch(() => undefined);
  return !!info && Date.now() - info.mtimeMs > 5_000;
}

function ownerExited(token: string): boolean {
  const pid = Number(token.split(":")[0]);
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

async function reapStaleLock(lock: string, owner: string): Promise<boolean> {
  const existing = await readFile(owner, "utf8").catch(() => undefined);
  const stale = existing ? ownerExited(existing) : await staleDirectory(lock);
  if (!stale) return false;
  const reaper = `${lock}.reaper`;
  try {
    await mkdir(reaper, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    if (await staleDirectory(reaper)) await rm(reaper, { recursive: true, force: true });
    return false;
  }
  try {
    if ((await readFile(owner, "utf8").catch(() => undefined)) !== existing) return false;
    await rm(lock, { recursive: true, force: true });
    return true;
  } finally {
    await rm(reaper, { recursive: true, force: true });
  }
}

export async function withMcpStorageLock<T>(
  key: string,
  operation: () => Promise<T>,
  signal?: AbortSignal,
  waitMs = 20_000,
): Promise<T> {
  const directory = join(getDataDir(), "mcp-locks");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const lock = join(directory, `${createHash("sha256").update(key).digest("hex")}.lock`);
  const owner = join(lock, "owner");
  const token = `${process.pid}:${randomUUID()}`;
  const deadline = Date.now() + waitMs;
  for (;;) {
    if (signal?.aborted)
      throw new McpTransportError("cancelled", "MCP storage operation cancelled.");
    try {
      await mkdir(lock, { mode: 0o700 });
      try {
        await writeFile(owner, token, { mode: 0o600, flag: "wx" });
      } catch (error) {
        await rm(lock, { recursive: true, force: true });
        throw error;
      }
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (await reapStaleLock(lock, owner)) continue;
      if (Date.now() >= deadline)
        throw new McpTransportError(
          "timeout",
          "Timed out waiting for another MCP storage operation to finish.",
        );
      await delay(50);
    }
  }
  try {
    return await operation();
  } finally {
    if ((await readFile(owner, "utf8").catch(() => undefined)) === token)
      await rm(lock, { recursive: true, force: true });
  }
}
