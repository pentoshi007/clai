import { totalmem } from "node:os";

const MIB = 1024 * 1024;

function memoryBudgetBytes(): number {
  const host = totalmem();
  const limit = process.constrainedMemory?.();
  return limit && limit > 0 ? Math.min(host, limit) : host;
}

export function reaMemoryOptions(env: NodeJS.ProcessEnv, memoryBytes = memoryBudgetBytes()): {
  nodeArgs: string[];
  engineEnv: Record<string, string>;
} {
  const quarterMiB = Math.floor(memoryBytes / (4 * MIB));
  const defaultNodeMiB = Math.min(768, Math.max(128, quarterMiB));
  const heap = env.CLAI_REA_NODE_HEAP_MIB ?? String(defaultNodeMiB);
  if (!/^[1-9]\d{0,4}$/.test(heap) || Number(heap) < 128 || Number(heap) > 65_536) {
    throw new Error("CLAI_REA_NODE_HEAP_MIB must be a whole number from 128 to 65536 MiB.");
  }
  const ghidra = env.GHIDRA_HEADLESS_MAXMEM || env.GHIDRA_MAXMEM || `${Math.min(1024, Math.max(256, quarterMiB))}m`;
  return {
    nodeArgs: ["--optimize-for-size", `--max-old-space-size=${heap}`],
    engineEnv: { GHIDRA_HEADLESS_MAXMEM: ghidra },
  };
}
