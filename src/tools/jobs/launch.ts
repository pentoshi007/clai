import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { redactSecrets } from "../../llm/provider.js";
import { augmentedPathEnv } from "../../os/command.js";
import { safeCwd } from "../../os/cwd.js";
import type { ToolResult } from "../../types.js";
import { resolveShell } from "../shell.js";
import { commandDisplay, launchFollowUp } from "./helpers.js";
import type { BackgroundJob, BackgroundSpawnSpec, JobArtifactReceipt, StartJobOptions } from "./types.js";

type Command = string | BackgroundSpawnSpec;

export function expiredAuthorization(options: StartJobOptions): ToolResult | undefined {
  const authorization = options.authorization;
  if (authorization?.expiresAt && Date.parse(authorization.expiresAt) <= Date.now()) {
    return { ok: false, output: `Engagement authorization for ${authorization.target} has expired.`, exitCode: 1 };
  }
  return undefined;
}

export type PreparedLaunch = { command: string; shell: string } | BackgroundSpawnSpec;

export async function validateLaunch(command: Command, cwd: string): Promise<ToolResult | PreparedLaunch> {
  try {
    if (!(await stat(cwd)).isDirectory()) throw new Error("working directory is not a directory.");
  } catch (error) {
    return {
      ok: false,
      output: `Background command launch error [INVALID_CWD]: ${error instanceof Error ? error.message : String(error)}\n` +
        `cwd=${JSON.stringify(cwd)}\nThe command did not start; correct the cwd instead of changing command syntax.`,
      exitCode: 127,
    };
  }
  if (typeof command !== "string") return command;
  const shell = resolveShell();
  if (shell) return { command, shell };
  return {
    ok: false,
    output: `Background command launch error [SHELL_NOT_FOUND]: no usable command shell was found.\n` +
      `cwd=${JSON.stringify(cwd)}\nThe command did not start.`,
    exitCode: 127,
  };
}

function artifact(path: string): JobArtifactReceipt {
  return { path, chunks: [], bytes: 0, droppedBytes: 0, redacted: false, sha256: "" };
}

function jobMonitor({ monitor, profile, estimatedSeconds }: StartJobOptions) {
  if (!monitor && profile === undefined && estimatedSeconds === undefined) return undefined;
  return {
    ...monitor,
    ...(profile !== undefined ? { profile } : {}),
    ...(estimatedSeconds !== undefined ? { estimatedSeconds } : {}),
  };
}

export function createShellJob(
  dir: string, command: Command, options: StartJobOptions,
  id = randomUUID().slice(0, 8), startedAt = new Date().toISOString(),
): BackgroundJob {
  const prefix = join(dir, `${startedAt.replace(/[:.]/g, "-")}-${id}`);
  const stdoutArtifact = `${prefix}.stdout.log`;
  const stderrArtifact = `${prefix}.stderr.log`;
  const display = redactSecrets(options.requestedCommand ?? commandDisplay(command));
  return {
    id, startedAt, command: display, commandDisplay: display,
    cwd: options.cwd ?? safeCwd(),
    status: "starting",
    artifactPath: stdoutArtifact,
    stdoutArtifact, stderrArtifact,
    artifacts: { stdout: artifact(stdoutArtifact), stderr: artifact(stderrArtifact) },
    redactionProfile: "provider-secrets-v1",
    ownerSessionId: options.ownerSessionId ?? "unknown",
    kind: "durable",
    name: options.name,
    taskId: options.taskId,
    parentTaskId: options.parentTaskId,
    delegationId: options.delegationId,
    wakeOnCompletion: options.wakeOnCompletion,
    responder: options.responder,
    monitor: jobMonitor(options),
    responderLeaseId: options.responderLeaseId,
    authorization: options.authorization,
  };
}

function spawnChild(command: PreparedLaunch, cwd: string, env: StartJobOptions["env"]) {
  const options = {
    cwd,
    detached: process.platform !== "win32",
    ...(env ? { env: { ...process.env, PATH: augmentedPathEnv(), ...env } } : {}),
  };
  if ("shell" in command) {
    return spawn(command.command, { ...options, shell: command.shell, stdio: ["ignore", "pipe", "pipe"] });
  }
  return spawn(command.command, command.argv, {
    ...options, shell: false, stdio: [command.stdinText === undefined ? "ignore" : "pipe", "pipe", "pipe"],
  });
}

function waitForLaunch(child: ChildProcess): Promise<NodeJS.ErrnoException | undefined> {
  return new Promise(resolve => {
    const onSpawn = (): void => {
      child.off("error", onError);
      resolve(undefined);
    };
    const onError = (error: NodeJS.ErrnoException): void => {
      child.off("spawn", onSpawn);
      resolve(error);
    };
    child.once("spawn", onSpawn);
    child.once("error", onError);
  });
}

export async function launchChild(command: PreparedLaunch, job: BackgroundJob, env: StartJobOptions["env"]) {
  const launch = () => spawnChild(command, job.cwd, env);
  let child = launch();
  let error = await waitForLaunch(child);
  const retry = error?.code === "ENOENT" && "shell" in command && existsSync(command.shell) && existsSync(job.cwd);
  if (retry) {
    await new Promise(resolve => setTimeout(resolve, 75));
    child = launch();
    error = await waitForLaunch(child);
  }
  if (!error) return { child };
  const target = "shell" in command ? command.shell : command.command;
  return { failure: launchError(error, job, target, retry) };
}

function launchError(error: NodeJS.ErrnoException, job: BackgroundJob, target: string, retry: boolean): string {
  const fields = [
    `target=${JSON.stringify(target)}`,
    `cwd=${JSON.stringify(job.cwd)}`,
    error.syscall ? `syscall=${JSON.stringify(error.syscall)}` : undefined,
    error.path ? `path=${JSON.stringify(error.path)}` : undefined,
  ].filter(Boolean);
  const ownership = job.responder
    ? "Responder owns this terminal launch failure; do not poll or retry it. Its result will be delivered automatically."
    : "Inspect the failed job receipt before deciding whether changed evidence supports a retry.";
  return (retry ? "Automatic retry after a transient launch ENOENT also failed.\n" : "") +
    `Background command launch error [${error.code ?? "UNKNOWN"}]: ${error.message}\n` +
    `${fields.join("; ")}\n` +
    "The command did not start. Do not rewrite its syntax to work around this infrastructure error; verify the target and cwd.\n" + ownership;
}

export function jobReceipt(job: BackgroundJob, ok: boolean, output: string, exitCode?: number): ToolResult {
  return {
    ok, output, outputPath: job.stdoutArtifact,
    ...(exitCode !== undefined ? { exitCode } : {}),
    backgroundJob: {
      id: job.id, status: job.status, artifactPath: job.stdoutArtifact, nextOffset: 0,
      ...(job.responder ? { responder: true } : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
    },
  };
}

export function launchReceipt(job: BackgroundJob, options: StartJobOptions, promotion?: "manual" | number): ToolResult {
  const headline = promotion === undefined ? "OS process launch confirmed" : "Running command moved to Responder without restarting";
  const timeout = typeof promotion === "number" ? `Command did not finish within ${promotion} ms in the foreground. ` : "";
  const nameLine = job.name ? `Name: ${job.name}\n` : "";
  const stop = promotion === undefined ? "" : ` If no longer needed, stop it with shell.stop {"id":"${job.id}"}.`;
  const receipt = jobReceipt(job, true,
    `${timeout}${headline}: id=${job.id} (canonical job ID) pid=${job.pid ?? "?"}\n` +
    nameLine +
    `Command: ${job.commandDisplay}\nArtifact: ${job.stdoutArtifact}\n` + launchFollowUp(job.id, job.responder === true) + stop);
  if (receipt.backgroundJob && options.profile) receipt.backgroundJob.profile = options.profile;
  if (receipt.backgroundJob && options.estimatedSeconds !== undefined) receipt.backgroundJob.estimatedSeconds = options.estimatedSeconds;
  return receipt;
}

export function immediateFailure(job: BackgroundJob): ToolResult {
  const followUp = job.responder
    ? "Responder owns this terminal failure; do not poll or retry it. Its result will be delivered automatically."
    : `Use shell.tail {"id":"${job.id}"} for captured stderr; do not retry unchanged.`;
  return jobReceipt(job, false,
    `Background job failed immediately: id=${job.id} exit=${job.exitCode ?? "?"}\nCommand: ${job.commandDisplay}\n${followUp}`,
    job.exitCode ?? 1);
}
