import type { ToolCall } from "../../types.js";
import type { BackgroundJob, JobStatus } from "../jobs.js";

export interface ResponderPollingPolicyInput {
  call: ToolCall;
  targetJob?: BackgroundJob | undefined;
}

const LIVE_JOB_STATUSES = new Set<JobStatus>([
  "starting",
  "running",
  "stopping",
]);

export function responderPollingPolicy(
  input: ResponderPollingPolicyInput,
): { blocked: boolean; reason?: string | undefined } {
  const job = input.targetJob;
  if (input.call.name !== "shell.wait" || !job?.responder || !LIVE_JOB_STATUSES.has(job.status)) {
    return { blocked: false };
  }
  return {
    blocked: true,
    reason:
      `Responder owns job ${job.id}; shell.wait was not dispatched. ` +
      "This job is fire-and-continue: its terminal result will be delivered automatically. " +
      "Continue other work; one shell.tail shows its progress if it is needed, " +
      "and call job.read only after analyzing the delivered completion.",
  };
}
