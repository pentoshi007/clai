import { describe, expect, it, vi } from "vitest";
import { toolRegistry_SHELL_3 } from "../src/tools/handlers/shell-3.js";
import {
  jobManager,
  responderPollingPolicy,
  type BackgroundJob,
  type JobStatus,
  type ResponderPollingPolicyInput,
} from "../src/tools/jobs.js";

function job(
  id: string,
  options: { responder?: boolean; status?: JobStatus } = {},
): BackgroundJob {
  const artifact = {
    path: `/tmp/${id}.log`,
    chunks: [] as string[],
    bytes: 0,
    droppedBytes: 0,
    redacted: false,
    sha256: "",
  };
  return {
    id,
    command: id,
    commandDisplay: id,
    cwd: "/tmp",
    status: options.status ?? "running",
    startedAt: "2026-01-01T00:00:00.000Z",
    artifactPath: artifact.path,
    stdoutArtifact: artifact.path,
    stderrArtifact: `/tmp/${id}.stderr.log`,
    artifacts: { stdout: artifact, stderr: { ...artifact } },
    redactionProfile: "provider-secrets-v1",
    ownerSessionId: "poll-policy",
    ...(options.responder ? { responder: true } : {}),
  };
}

function decide(input: ResponderPollingPolicyInput) {
  return responderPollingPolicy(input);
}

describe("Responder polling policy", () => {
  it("lets a one-off shell.tail read a live Responder-owned job", () => {
    for (const status of ["starting", "running", "stopping"] as const) {
      expect(
        decide({
          call: { name: "shell.tail", args: { id: "responder-1" } },
          targetJob: job("responder-1", { responder: true, status }),
        }),
      ).toEqual({ blocked: false });
    }
  });

  it("allows shell.tail for a normal background job", () => {
    expect(
      decide({
        call: { name: "shell.tail", args: { id: "server-1" } },
        targetJob: job("server-1"),
      }),
    ).toEqual({ blocked: false });
  });

  it("allows shell.jobs whoever owns the running jobs", () => {
    expect(decide({ call: { name: "shell.jobs", args: {} } })).toEqual({ blocked: false });
  });

  it("blocks shell.wait on a live Responder job and points at a one-off shell.tail", () => {
    const result = decide({
      call: { name: "shell.wait", args: { id: "responder-1" } },
      targetJob: job("responder-1", { responder: true }),
    });

    expect(result).toMatchObject({ blocked: true });
    expect(result.reason).toContain("shell.wait was not dispatched");
    expect(result.reason).toContain("delivered automatically");
    expect(result.reason).toContain("one shell.tail");
    expect(result.reason).toContain("job.read");
  });

  it("allows shell.wait on normal and finished Responder jobs", () => {
    for (const target of [job("server-1"), job("responder-1", { responder: true, status: "exited" })]) {
      expect(decide({ call: { name: "shell.wait", args: { id: target.id } }, targetJob: target })).toEqual({ blocked: false });
    }
  });
});

it("suppresses shell.wait only while Responder owns live completion tracking", async () => {
  const handler = toolRegistry_SHELL_3["shell.wait"]!;
  const get = vi.spyOn(jobManager, "getJob");
  const wait = vi.spyOn(jobManager, "waitForJob").mockResolvedValue({ ok: true, output: "finished" });
  try {
    for (const status of ["starting", "running", "stopping"] as const) {
      get.mockReturnValueOnce(job("active", { responder: true, status }));
      const result = await handler({ id: "active" });
      expect(result).toMatchObject({ ok: true, suppressedRepeat: true });
      expect(result.output).toContain("shell.wait was not dispatched");
    }
    expect(wait).not.toHaveBeenCalled();
    get.mockReturnValueOnce(job("finished", { responder: true, status: "exited" }));
    await handler({ id: "finished" });
    get.mockReturnValueOnce(job("normal"));
    await handler({ id: "normal", timeoutMs: 2500 });
    expect(wait.mock.calls).toEqual([["finished", {}], ["normal", { timeoutMs: 2500 }]]);
  } finally {
    get.mockRestore();
    wait.mockRestore();
  }
});
