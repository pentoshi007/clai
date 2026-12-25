import type { ChildProcess } from "node:child_process";
import type { Readable } from "node:stream";
import type { ForegroundStreams } from "../shell/foreground.js";
import { jobStdoutPrelude } from "./helpers.js";
import { DURABLE_PROGRESS_FLUSH_MS, PROGRESS_FLUSH_MS } from "./limits.js";
import { RotatingRedactedWriter } from "./redacted-writer.js";
import type { BackgroundJob, JobTerminalStatus } from "./types.js";

export function openJobWriters(job: BackgroundJob) {
  const stdout = new RotatingRedactedWriter(job.artifacts.stdout);
  const stderr = new RotatingRedactedWriter(job.artifacts.stderr);
  stdout.append(jobStdoutPrelude(job.commandDisplay));
  return { stdout, stderr };
}

type Writers = ReturnType<typeof openJobWriters>;

function progressReporter(publish: (persist: boolean) => void) {
  let lastProgress = 0;
  let lastPersist = Date.now();
  let timer: NodeJS.Timeout | undefined;
  const clear = () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
  };
  const flush = () => {
    clear();
    lastProgress = Date.now();
    const persist = lastProgress - lastPersist >= DURABLE_PROGRESS_FLUSH_MS;
    if (persist) lastPersist = lastProgress;
    publish(persist);
  };
  const schedule = () => {
    const wait = PROGRESS_FLUSH_MS - (Date.now() - lastProgress);
    if (wait <= 0) return flush();
    if (timer) return;
    timer = setTimeout(flush, wait);
    timer.unref?.();
  };
  return { schedule, clear };
}

function resumeOnDrain(source: Readable, writer: RotatingRedactedWriter): void {
  source.pause();
  void writer.waitForDrain().then(() => {
    if (!source.destroyed) source.resume();
  });
}

function exitStatus(job: BackgroundJob, code: number | null, signal: string | null): JobTerminalStatus {
  const stoppedByTaskkill = process.platform === "win32" && job.status === "stopping";
  if (signal || stoppedByTaskkill) return "killed";
  return code === 0 ? "exited" : "failed";
}

export function monitorProcess(
  child: ChildProcess,
  job: BackgroundJob,
  writers: Writers,
  publish: (persist: boolean) => void,
  finish: (status: JobTerminalStatus, exitCode?: number, signal?: string) => void,
  prior?: ForegroundStreams,
): void {
  const progress = progressReporter(publish);
  let closed = false;
  for (const stream of ["stdout", "stderr"] as const) {
    const source = child[stream];
    const writer = writers[stream];
    if (prior) {
      job.artifacts[stream].droppedBytes += prior[stream].droppedBytes;
      writer.restore(prior[stream].drain());
    }
    if (!source) continue;
    source.on("data", (chunk: Buffer) => {
      if (closed) return;
      if (!writer.append(chunk)) resumeOnDrain(source, writer);
      job.heartbeatAt = new Date().toISOString();
      progress.schedule();
    });
  }
  child.once("close", (code, signal) => {
    if (closed) return;
    closed = true;
    progress.clear();
    finish(exitStatus(job, code, signal), code ?? undefined, signal ?? undefined);
  });
  child.on("error", (error: NodeJS.ErrnoException) => {
    if (closed) return;
    closed = true;
    progress.clear();
    writers.stderr.append(`Background process error [${error.code ?? "UNKNOWN"}]: ${error.message}\n`);
    finish("failed", 127);
  });
}

export function closedAtLaunch(child: ChildProcess): Promise<boolean> {
  return new Promise(resolve => {
    const onClose = () => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      child.off("close", onClose);
      resolve(false);
    }, 30);
    child.once("close", onClose);
  });
}
