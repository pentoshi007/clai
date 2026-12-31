import { describe, expect, it } from "vitest";
import { detectReassessment } from "../../../src/agent/subagents/hacker-engines/reassessment.js";

const attempts = (...signatures: string[]) => signatures.map((signature) => ({ signature }));

describe("reassessment detector", () => {
  it("flags single-route fixation within the window", () => {
    const advisory = detectReassessment({ attempts: attempts("a", "b", "a", "c", "a"), unpursuedDeltas: 0, consecutiveSwitches: 0 });
    expect(advisory?.kind).toBe("single_route_fixation");
    expect(advisory?.signature).toBe("a");
    expect(advisory?.count).toBe(3);
  });

  it("flags shallow switching past unpursued deltas", () => {
    const advisory = detectReassessment({ attempts: attempts("a", "b", "c", "d", "e"), unpursuedDeltas: 2, consecutiveSwitches: 4 });
    expect(advisory?.kind).toBe("shallow_switching");
  });

  it("stays silent during healthy progress", () => {
    expect(detectReassessment({ attempts: attempts("a", "b", "c", "d"), unpursuedDeltas: 0, consecutiveSwitches: 4 })).toBeUndefined();
    expect(detectReassessment({ attempts: attempts("a", "b", "c", "d", "e"), unpursuedDeltas: 1, consecutiveSwitches: 3 })).toBeUndefined();
  });
});
