import { describe, expect, it } from "vitest";
import { evaluateOrchestratorGate, MAX_ORCHESTRATOR_NUDGES, type OrchestratorGateInput } from "../../src/agent/subagents/hacker-orchestrator-gate.js";

const base: OrchestratorGateInput = {
  phase: "testing", activeReviewKey: undefined, queuedReviews: 0, liveChildren: 0, freeSlots: 3,
  pendingPartitions: 0, unvalidatedFindings: 0, staleReports: 0, informationalQuery: false, userAborted: false, nudgesUsed: 0,
};

describe("orchestrator completion gate", () => {
  it("allows ending for Q&A, terminal phases, user abort and while waiting for live children", () => {
    expect(evaluateOrchestratorGate({ ...base, informationalQuery: true, pendingPartitions: 4 }).allowEnd).toBe(true);
    expect(evaluateOrchestratorGate({ ...base, phase: "complete", pendingPartitions: 4 }).allowEnd).toBe(true);
    expect(evaluateOrchestratorGate({ ...base, phase: "partial_blocked", pendingPartitions: 4 }).allowEnd).toBe(true);
    expect(evaluateOrchestratorGate({ ...base, phase: "paused_by_user", pendingPartitions: 4 }).allowEnd).toBe(true);
    expect(evaluateOrchestratorGate({ ...base, userAborted: true, pendingPartitions: 4 }).allowEnd).toBe(true);
    expect(evaluateOrchestratorGate({ ...base, liveChildren: 2, queuedReviews: 0, pendingPartitions: 4 }).allowEnd).toBe(true);
  });

  it("nudges with the exact open item and caps nudges at three", () => {
    const review = evaluateOrchestratorGate({ ...base, activeReviewKey: "child-1:1", queuedReviews: 2 });
    expect(review.allowEnd).toBe(false);
    expect(review.nudge).toContain("child-1:1");
    expect(review.nudgesUsed).toBe(1);
    const refill = evaluateOrchestratorGate({ ...base, pendingPartitions: 4, freeSlots: 1 });
    expect(refill.nudge).toContain("subagent.start");
    const reviewer = evaluateOrchestratorGate({ ...base, phase: "global_review" });
    expect(reviewer.nudge).toContain("hacker_reviewer");
    const validator = evaluateOrchestratorGate({ ...base, phase: "validation_gate", unvalidatedFindings: 2 });
    expect(validator.nudge).toContain("hacker_validator");
    const capped = evaluateOrchestratorGate({ ...base, pendingPartitions: 4, nudgesUsed: MAX_ORCHESTRATOR_NUDGES });
    expect(capped.allowEnd).toBe(true);
  });
});
