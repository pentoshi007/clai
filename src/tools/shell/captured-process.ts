import { spawn, type ChildProcess } from "node:child_process";
import { augmentedPathEnv } from "../../os/command.js";
import { terminateProcessTree } from "../../os/process-tree.js";
import type { ToolResult } from "../../types.js";
import type { ShellExecArgs } from "../shell.js";
import { openArtifact, type ShellArtifact } from "./artifact.js";
import { chooseStdio, takeOverCookedStdin } from "./capture.js";
import { CapturedOutput, type StopReason } from "./captured-output.js";
import type { ShellExecAttemptResult } from "./exec-attempt.js";
import type { OfferForegroundShell } from "./foreground.js";
import { DEFAULT_TIMEOUT_MS, launchErrorOutput } from "./internals.js";

type CapturedCommand = ShellExecArgs & { argv?: string[]; stdinText?: string | undefined };

function launchFailure(error: NodeJS.ErrnoException, command: string, cwd: string, shell: string | false): ShellExecAttemptResult {
  if (shell !== false) {
    return {
      ok: false, exitCode: 127, runFailure: true,
      output: launchErrorOutput(error, { shell, cwd }), launchFailure: { code: error.code, shell, cwd },
    };
  }
  return {
    ok: false, exitCode: 127,
    output: error.code === "ENOENT"
      ? `${command} was not found on PATH. Install it with the OS package manager or use an available alternative.`
      : `Failed to launch ${command}: ${error.code ?? error.message}`,
  };
}

function aborted(shell: string | false): ToolResult {
  return { ok: false, output: "Command aborted.", exitCode: 130, ...(shell === false ? {} : { runFailure: true }) };
}

class ForegroundProcess {
  private timeout: NodeJS.Timeout | undefined;
  private forceKill: NodeJS.Timeout | undefined;
  private stopReason: StopReason | undefined;
  private offer: ReturnType<OfferForegroundShell> | undefined;
  private handoffFailure: string | undefined;

  constructor(
    private readonly child: ChildProcess,
    private readonly args: CapturedCommand,
    private readonly output: CapturedOutput,
    private readonly artifact: ShellArtifact | undefined,
    private readonly restoreStdin: (() => void) | undefined,
    private readonly resolve: (result: ShellExecAttemptResult) => void,
    private readonly cwd: string,
    private readonly shell: string | false,
  ) {}

  listen(): void {
    const { child, args } = this;
    child.once("spawn", this.onSpawn);
    child.once("exit", this.withdrawOffer);
    child.once("error", this.onError);
    child.once("close", this.onClose);
    child.stdout?.on("data", this.stdout);
    child.stderr?.on("data", this.stderr);
    args.signal?.addEventListener("abort", this.abort, { once: true });
    const budget = args.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.timeout = setTimeout(() => this.onTimeout(budget), budget);
    if (args.stdinText !== undefined) {
      child.stdin?.on("error", () => {});
      child.stdin?.end(args.stdinText);
    }
  }

  private readonly onSpawn = (): void => {
    this.args.onSpawn?.();
    if (this.restoreStdin || this.stopReason || !this.output.streams) return;
    this.offer = this.args.offerForeground?.(this.child, this.output.streams, this.transfer);
  };

  private readonly withdrawOffer = (): void => {
    const offer = this.offer;
    this.offer = undefined;
    offer?.withdraw();
  };

  private onTimeout(budget: number): void {
    const receipt = this.offer?.promoteOnTimeout?.(budget);
    if (receipt?.ok) return;
    this.handoffFailure = receipt?.output;
    this.stop("timeout");
  }

  private readonly transfer = (receipt: ToolResult): void => {
    this.cleanup();
    this.resolve(receipt);
    void this.artifact?.finalize(receipt).catch(() => {});
  };

  private cleanup(): void {
    clearTimeout(this.timeout);
    clearTimeout(this.forceKill);
    this.args.signal?.removeEventListener("abort", this.abort);
    this.child.off("spawn", this.onSpawn);
    this.child.off("exit", this.withdrawOffer);
    this.child.off("error", this.onError);
    this.child.off("close", this.onClose);
    this.child.stdout?.off("data", this.stdout);
    this.child.stderr?.off("data", this.stderr);
    this.withdrawOffer();
    this.restoreStdin?.();
    this.artifact?.end();
  }

  private readonly stdout = (chunk: Buffer): void => {
    if (this.output.append(chunk, "stdout")) this.stop("cap");
  };

  private readonly stderr = (chunk: Buffer): void => {
    if (this.output.append(chunk, "stderr")) this.stop("cap");
  };

  private readonly onError = (error: NodeJS.ErrnoException): void => {
    this.cleanup();
    this.resolve(this.args.signal?.aborted ? aborted(this.shell) : launchFailure(error, this.args.command, this.cwd, this.shell));
  };

  private readonly onClose = (code: number | null): void => {
    const result = this.output.result(code, this.args.signal?.aborted ? "abort" : this.stopReason);
    if (this.handoffFailure) result.output += `\nResponder handoff failed: ${this.handoffFailure}`;
    this.cleanup();
    if (!this.artifact) return this.resolve(result);
    void this.artifact.finalize(result).then(this.resolve, () => this.resolve(result));
  };

  private readonly abort = (): void => this.stop("abort");

  private stop(reason: StopReason): void {
    if (this.stopReason) return;
    this.stopReason = reason;
    this.withdrawOffer();
    clearTimeout(this.timeout);
    this.kill("SIGTERM");
    this.forceKill = setTimeout(() => this.kill("SIGKILL"), 500);
  }

  private kill(signal: NodeJS.Signals): void {
    const pid = this.child.pid;
    if (!pid) return;
    if (this.restoreStdin && process.platform !== "win32") {
      try { this.child.kill(signal); } catch {}
      return;
    }
    terminateProcessTree(pid, { signal, ...(process.platform !== "win32" ? { processGroupId: pid } : {}) });
  }
}

function capturedStdio(args: CapturedCommand, display: string | undefined): ["pipe" | "inherit" | "ignore", "pipe", "pipe"] {
  if (args.stdinText !== undefined) return ["pipe", "pipe", "pipe"];
  return chooseStdio(display ?? args.requestedCommand ?? args.command, args.interactiveStdin);
}

export async function captureProcess(args: CapturedCommand, cwd: string, shell: string | false): Promise<ShellExecAttemptResult> {
  if (args.signal?.aborted) return aborted(shell);
  const display = args.argv ? `${args.command} ${args.argv.join(" ")}`.trim() : undefined;
  const start = Date.now();
  const artifact = args.noArtifact ? undefined : await openArtifact(args.requestedCommand ?? args.command, args.artifactPath);
  if (args.signal?.aborted) {
    artifact?.end();
    return aborted(shell);
  }
  const output = new CapturedOutput(args, artifact, start, display);
  const stdio = capturedStdio(args, display);
  const restore = stdio[0] === "inherit" ? takeOverCookedStdin() : undefined;
  try {
    const child = spawn(args.command, args.argv ?? [], {
      cwd, shell, stdio, detached: process.platform !== "win32" && !restore,
      env: { ...process.env, PATH: augmentedPathEnv(), ...args.env },
    });
    return new Promise(resolve => {
      new ForegroundProcess(child, args, output, artifact, restore, resolve, cwd, shell).listen();
    });
  } catch (error) {
    restore?.();
    artifact?.end();
    throw error;
  }
}
