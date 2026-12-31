import { describe, expect, it } from "vitest";
import {
  advanceEpoch,
  canRetryBlindSpot,
  computeBlindSpots,
  discoveryArtifactComplete,
  recordBlindSpotAttempt,
  routeExhaustionAllowed,
} from "../../../src/agent/subagents/hacker-engines/frontier-epochs.js";
import type { FrontierCell } from "../../../src/agent/subagents/hacker-types.js";

const cell = (overrides: Partial<FrontierCell>): FrontierCell => ({
  key: "k", surfaceId: "S-001", host: "api.example.test", routeTemplate: "/v1/users", riskClass: "auth",
  vector: "idor", identity: "user-a", status: "open", epoch: 1, late: false, ...overrides,
});

describe("frontier epochs", () => {
  it("computes deterministic blind spots", () => {
    const spots = computeBlindSpots([
      cell({ key: "open" }),
      cell({ key: "partial", status: "partial" }),
      cell({ key: "anon", status: "covered", identity: "anonymous", riskClass: "admin" }),
      cell({ key: "vhost", vector: "vhost" }),
      cell({ key: "principal", identity: "secondary" }),
      cell({ key: "covered", status: "covered", identity: "user-a" }),
    ]);
    expect(spots.map((spot) => spot.kind)).toEqual(["unprobed_route", "unconsumed_delta", "anon_only_sensitive", "untested_vhost", "untested_principal"]);
    expect(spots[0]?.key).toBe("unprobed_route:open");
  });

  it("freezes at the epoch cap and tags late cells without deadlocking", () => {
    expect(advanceEpoch({ epoch: 1, cells: [] })).toMatchObject({ epoch: 2, frozen: false });
    const frozen = advanceEpoch({ epoch: 3, cells: [cell({ key: "late", epoch: 4 })] });
    expect(frozen.frozen).toBe(true);
    expect(frozen.epoch).toBe(3);
    expect(frozen.late.map((entry) => entry.key)).toEqual(["late"]);
  });

  it("allows at most one retry per exact blind-spot key", () => {
    const attempts = new Map<string, number>();
    expect(canRetryBlindSpot("unprobed_route:open", attempts)).toBe(true);
    recordBlindSpotAttempt("unprobed_route:open", attempts);
    expect(canRetryBlindSpot("unprobed_route:open", attempts)).toBe(false);
    expect(canRetryBlindSpot("unprobed_route:other", attempts)).toBe(true);
  });

  it("requires the five-part discovery artifact before route-exhaustion closure", () => {
    const complete = { wordlist: "done", nestedPaths: "done", parameters: "done", methodMatrix: "done", docsJs: "done" } as const;
    expect(discoveryArtifactComplete(complete)).toBe(true);
    expect(routeExhaustionAllowed(complete)).toBe(true);
    const blocked = { wordlist: "done", nestedPaths: "blocked", parameters: "not_applicable", methodMatrix: "done", docsJs: "done" } as const;
    expect(routeExhaustionAllowed(blocked)).toBe(true);
    const missing = { wordlist: "done", nestedPaths: "done", parameters: "done", methodMatrix: "done", docsJs: "done" } as const;
    expect(routeExhaustionAllowed({ ...missing, wordlist: "blocked", nestedPaths: "blocked", parameters: "blocked", methodMatrix: "blocked", docsJs: "blocked" })).toBe(false);
  });
});
