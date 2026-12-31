import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTurnOutcome } from "../../src/agent/turn-outcome.js";
import { createCurrentJobsPort } from "../../src/app/adapters/current-jobs-adapter.js";
import { SessionController } from "../../src/app/controllers/session-controller.js";
import { JobManager } from "../../src/tools/jobs.js";
import { createShellJob } from "../../src/tools/jobs/launch.js";

const evaluate = vi.hoisted(() => vi.fn());
vi.mock("../../src/agent/goal/goal-evaluator.js", () => ({ evaluateGoal: evaluate }));
vi.mock("../../src/commands/providers.js", () => ({ ensureProviderConfigured: async () => {} }));
vi.mock("../../src/llm/catalog-prefetch.js", () => ({ prefetchProviderCatalog: async () => {} }));

const ownerSessionId = "goal-responder";
let session: SessionController | undefined;
let directory: string | undefined;

afterEach(async () => {
  session?.dispose();
  session = undefined;
  if (directory) await rm(directory, { recursive: true, force: true });
  directory = undefined;
  evaluate.mockReset();
});

async function fixture(abortDelivery = false) {
  const dir = await mkdtemp(join(tmpdir(), "clai-goal-"));
  directory = dir;
  const manager = new JobManager(dir);
  const jobs = createCurrentJobsPort(manager);
  const prompts: string[] = [];
  const preview = Promise.withResolvers<void>();
  const tail = vi.spyOn(jobs, "tail").mockImplementation(async () => {
    await preview.promise;
    return { ok: true, output: "finished" };
  });
  const register = (name: string, responder: boolean) => {
    const job = createShellJob(dir, name, {
      name, ownerSessionId, responder, wakeOnCompletion: responder,
      responderLeaseId: jobs.getResponderLeaseId(ownerSessionId),
    });
    manager.registerJob(job.id, { ...job, status: "running" });
    return job.id;
  };
  let jobId = "";
  session = new SessionController({
    sessionId: ownerSessionId,
    jobs,
    noHistory: true,
    mode: "agent",
    provider: "openai",
    model: "gpt-5",
    emit: () => {},
    persistence: {
      async saveSession() {}, async loadPlan() { return undefined; },
      async savePlan() {}, async deletePlan() {},
    },
    agent: {
      async runTurn(request) {
        prompts.push(request.prompt);
        if (prompts.length === 1) {
          register("dev server", false);
          jobId = register("build", true);
          return createTurnOutcome({ status: "blocked", answer: "Waiting for the build", steps: 1, remainingCriteria: ["build"] });
        }
        const delivery = request.prompt.startsWith("Responder result arrived");
        const status = delivery && abortDelivery ? "aborted" : "succeeded";
        return createTurnOutcome({ status, answer: "reviewed", steps: 1, remainingCriteria: [] });
      },
    },
  });
  const active = session;
  active.setGoal("build succeeds");
  await vi.waitFor(() => expect(active.getState().goal).toMatchObject({
    status: "active", phase: "waiting", waitingFor: ["background job build"],
  }));
  expect(evaluate).not.toHaveBeenCalled();
  return { session: active, manager, jobs, jobId, prompts, preview, tail };
}

describe("goal and Responder delivery", () => {
  it.each(["exited", "failed"] as const)("continues after the %s job is delivered while a server stays up", async status => {
    const { session, manager, jobs, jobId, prompts, preview, tail } = await fixture();
    evaluate.mockResolvedValueOnce({ verdict: { kind: "not_met", reason: "verify the build" } })
      .mockResolvedValueOnce({ verdict: { kind: "met", reason: "verified" } });
    manager.updateJobStatus(jobId, status, status === "exited" ? 0 : 1);
    await vi.waitFor(() => expect(tail).toHaveBeenCalledOnce());
    expect(evaluate).not.toHaveBeenCalled();
    preview.resolve();
    await vi.waitFor(() => expect(session.goalReport()?.status).toBe("achieved"));
    expect(jobs.running(ownerSessionId).map(job => job.name)).toEqual(["dev server"]);
    expect(jobs.pendingNotifications(ownerSessionId)).toHaveLength(0);
    expect(prompts).toHaveLength(3);
    expect(prompts[1]).toContain(`job=${jobId}`);
    expect(prompts[2]).toContain("Evaluator reason: verify the build");
    expect(evaluate).toHaveBeenCalledTimes(2);
  });

  it("does not wait forever for a foreground-only receipt after an aborted delivery", async () => {
    const { session, manager, jobs, jobId, prompts, preview } = await fixture(true);
    preview.resolve();
    manager.updateJobStatus(jobId, "exited", 0);
    await vi.waitFor(() => expect(session.getState().goal?.status).toBe("paused"));
    expect(jobs.pendingNotifications(ownerSessionId)[0]?.deliveryStartedAt).toBeTruthy();
    evaluate.mockResolvedValueOnce({ verdict: { kind: "met", reason: "evidence already present" } });
    session.resumeGoal();
    await vi.waitFor(() => expect(session.goalReport()?.status).toBe("achieved"));
    expect(prompts).toHaveLength(2);
    expect(evaluate).toHaveBeenCalledOnce();
  });
});
