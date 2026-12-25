import { jobManager, responderPollingPolicy } from "../jobs.js";
import type { ToolHandler } from "../tool-types.js";
import { optionalNumber, optionalString, requireString } from "./args.js";

export const toolRegistry_SHELL_3: Record<string, ToolHandler> = {
  async "shell.jobs"(_args, options) {
    return jobManager.listJobs(options?.sessionId);
  },
  async "shell.tail"(args) {
    const offset = optionalNumber(args, "offset");
    const bytes = optionalNumber(args, "bytes");
    const stream = optionalString(args, "stream") as
      "stdout" | "stderr" | "combined" | undefined;
    return jobManager.tailJob(requireString(args, "id"), {
      ...(offset !== undefined ? { offset } : {}),
      ...(bytes !== undefined ? { bytes } : {}),
      ...(stream !== undefined ? { stream } : {}),
    });
  },
  async "shell.stop"(args) {
    return jobManager.stopJob(requireString(args, "id"));
  },
  async "shell.wait"(args, options) {
    const timeoutMs = optionalNumber(args, "timeoutMs");
    const id = requireString(args, "id");
    const policy = responderPollingPolicy({ call: { name: "shell.wait", args }, targetJob: jobManager.getJob(id) });
    if (policy.blocked && policy.reason) {
      return { ok: true, exitCode: 0, output: policy.reason, suppressedRepeat: true };
    }
    return jobManager.waitForJob(id, {
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(options?.signal ? { signal: options.signal } : {}),
    });
  },
};
