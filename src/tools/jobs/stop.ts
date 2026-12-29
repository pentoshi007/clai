import { groupHasOnlyZombies, processGroupAlive, terminateProcessTree } from "../../os/process-tree.js";
import { processAlive, processIdentity } from "./process-identity.js";
import type { BackgroundJob } from "./types.js";

export interface StopTarget {
  readonly pid: number;
  readonly processGroupId: number | undefined;
  readonly processIdentity: string | undefined;
}

export type StopSignalResult =
  | { readonly ok: true; readonly signal: NodeJS.Signals }
  | { readonly ok: false; readonly output: string };

type SignalOutcome = "sent" | "gone" | "identity-mismatch" | "failed";
type StopPhase = "stop" | "escalate";

export function stopTarget(job: BackgroundJob): StopTarget | undefined {
  if (!job.pid) return undefined;
  return {
    pid: job.pid,
    processGroupId: process.platform !== "win32" ? job.processGroupId : undefined,
    processIdentity: job.processIdentity,
  };
}

export function isJobTargetAlive(target: StopTarget): boolean {
  return target.processGroupId
    ? processGroupAlive(target.processGroupId)
    : processAlive(target.pid);
}

export function jobIdentityMatches(target: StopTarget): boolean {
  if (process.platform === "win32") return processAlive(target.pid);
  const current = processIdentity(target.pid, { refresh: true });
  return Boolean(current && target.processIdentity && current === target.processIdentity);
}

export function canSignalJobTarget(target: StopTarget): boolean {
  if (!isJobTargetAlive(target)) return true;
  return processAlive(target.pid) && jobIdentityMatches(target);
}

function sendVerifiedSignal(
  target: StopTarget,
  signal: NodeJS.Signals,
  allowVerifiedGroup: boolean,
): SignalOutcome {
  if (!isJobTargetAlive(target)) return "gone";
  const verified = processAlive(target.pid) && jobIdentityMatches(target);
  if (!verified && !allowVerifiedGroup) return "identity-mismatch";
  const outcome = terminateProcessTree(target.pid, {
    signal,
    processGroupId: target.processGroupId,
  });
  if (outcome !== "failed") return outcome;
  return isJobTargetAlive(target) ? "failed" : "gone";
}

function signalFailure(
  id: string,
  phase: StopPhase,
  outcome: "identity-mismatch" | "failed",
): StopSignalResult {
  const action = phase === "stop" ? "signal" : "escalate";
  if (outcome === "identity-mismatch") {
    const timing = phase === "stop" ? "immediately before stop" : "before SIGKILL";
    return { ok: false, output: `Refused to ${action} job "${id}": process identity changed ${timing}.` };
  }
  const suffix = phase === "stop" ? "" : " with SIGKILL";
  return { ok: false, output: `Failed to ${action} job "${id}"${suffix}.` };
}

export async function waitForJobExit(target: StopTarget, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isJobTargetAlive(target)) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  if (!isJobTargetAlive(target)) return true;
  return groupHasOnlyZombies(target.processGroupId);
}

async function runSignalPhase(
  id: string,
  target: StopTarget,
  signal: NodeJS.Signals,
  timeoutMs: number,
  phase: StopPhase,
): Promise<"stopped" | "alive" | StopSignalResult> {
  const allowVerifiedGroup = phase === "escalate" && Boolean(target.processGroupId);
  const outcome = sendVerifiedSignal(target, signal, allowVerifiedGroup);
  if (outcome === "identity-mismatch" || outcome === "failed") {
    return signalFailure(id, phase, outcome);
  }
  if (outcome === "gone" || await waitForJobExit(target, timeoutMs)) return "stopped";
  return "alive";
}

export async function stopTargetWithEscalation(
  id: string,
  target: StopTarget,
  options?: { signal?: NodeJS.Signals; graceMs?: number; escalate?: boolean },
): Promise<StopSignalResult> {
  const graceful = options?.signal ?? "SIGTERM";
  const first = await runSignalPhase(id, target, graceful, options?.graceMs ?? 2_000, "stop");
  if (first === "stopped") return { ok: true, signal: graceful };
  if (first !== "alive") return first;
  if (options?.escalate === false) return { ok: false, output: `Job "${id}" remains alive after ${graceful}.` };
  const forced = await runSignalPhase(id, target, "SIGKILL", 1_000, "escalate");
  if (forced === "stopped") return { ok: true, signal: "SIGKILL" };
  if (forced !== "alive") return forced;
  return { ok: false, output: `Job "${id}" remains alive after SIGKILL.` };
}
