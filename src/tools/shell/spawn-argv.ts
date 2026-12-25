import { safeCwd } from "../../os/cwd.js";
import type { ToolResult } from "../../types.js";
import type { ShellExecArgs } from "../shell.js";
import { captureProcess } from "./captured-process.js";

export interface SpawnArgvArgs extends Omit<ShellExecArgs, "requestedCommand" | "env" | "onSpawn"> {
  argv: string[];
  stdinText?: string | undefined;
}

export async function spawnArgv(args: SpawnArgvArgs): Promise<ToolResult> {
  return captureProcess(args, args.cwd ?? safeCwd(), false);
}
