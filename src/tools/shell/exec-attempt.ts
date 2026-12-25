import { stat } from "node:fs/promises";
import { safeCwd } from "../../os/cwd.js";
import type { ToolResult } from "../../types.js";
import { resolveShell, type ShellExecArgs } from "../shell.js";
import { captureProcess } from "./captured-process.js";

export interface ShellExecAttemptResult extends ToolResult {
  launchFailure?: { code?: string | undefined; shell: string; cwd: string } | undefined;
}

export async function shellExecAttempt(args: ShellExecArgs): Promise<ShellExecAttemptResult> {
  if (args.signal?.aborted) {
    return { ok: false, output: "Command aborted.", exitCode: 130, runFailure: true };
  }
  const cwd = args.cwd ?? safeCwd();
  try {
    if (!(await stat(cwd)).isDirectory()) throw new Error("working directory is not a directory.");
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      output: `Command launch error [INVALID_CWD]: ${detail}\n` +
        `cwd=${JSON.stringify(cwd)}\nThe command did not start; correct the shell.exec cwd instead of changing command syntax.`,
      exitCode: 127,
      runFailure: true,
    };
  }
  const shell = resolveShell();
  if (!shell) {
    return {
      ok: false, exitCode: 127, runFailure: true,
      output: "No usable command shell was found. shell.exec requires /bin/sh (or $SHELL); use a purpose-built tool where available.",
    };
  }
  return captureProcess(args, cwd, shell);
}
