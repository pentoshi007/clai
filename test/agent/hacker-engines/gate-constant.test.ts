import { describe, expect, it } from "vitest";
import { GateConstantDetector } from "../../../src/agent/subagents/hacker-engines/gate-constant.js";

const observation = (inputKey: string, overrides: Partial<{ status: number; bodyHash: string; routeTemplate: string }> = {}) => ({
  host: "api.example.test", routeTemplate: "/login", status: 403, bodyHash: "abc123", inputKey, ...overrides,
});

describe("gate constant detector", () => {
  it("stops after five identical responses across distinct inputs", () => {
    const detector = new GateConstantDetector();
    for (let index = 0; index < 4; index += 1) {
      expect(detector.observe(observation(`input-${index}`)).stop).toBe(false);
    }
    const verdict = detector.observe(observation("input-4"));
    expect(verdict.stop).toBe(true);
    expect(verdict.reason).toContain("constant_gate_stop");
  });

  it("does not trip when the response shape changes or the same input repeats", () => {
    const detector = new GateConstantDetector();
    for (let index = 0; index < 6; index += 1) {
      expect(detector.observe(observation("same-input")).stop).toBe(false);
    }
    for (let index = 0; index < 4; index += 1) detector.observe(observation(`a-${index}`));
    expect(detector.observe(observation("a-4", { bodyHash: "different" })).stop).toBe(false);
    expect(detector.observe(observation("a-5", { status: 200 })).stop).toBe(false);
  });

  it("tracks gates independently per host and route", () => {
    const detector = new GateConstantDetector();
    for (let index = 0; index < 4; index += 1) detector.observe(observation(`a-${index}`));
    expect(detector.observe(observation("b-0", { routeTemplate: "/other" })).stop).toBe(false);
    expect(detector.observe(observation("b-1", { routeTemplate: "/other" })).count).toBe(2);
  });
});
