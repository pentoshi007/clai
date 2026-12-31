import { describe, expect, it } from "vitest";
import { compareProofStrength, findingFingerprint, normalizeRoute } from "../../../src/agent/subagents/hacker-engines/finding-fingerprint.js";

const identity = {
  vulnClass: "IDOR", host: "API.example.test", method: "get", routeTemplate: "/v1/users/12345", param: "id", principal: "user-a",
};

describe("finding fingerprint", () => {
  it("merges the same root cause regardless of prose or numeric ids", () => {
    const a = findingFingerprint(identity);
    const b = findingFingerprint({ ...identity, vulnClass: "idor", host: "api.example.test", method: "GET", routeTemplate: "/v1/users/98765/" });
    expect(a).toBe(b);
    expect(normalizeRoute("/v1/users/12345?x=1")).toBe("/v1/users/:id");
    expect(normalizeRoute("/v1/users/550e8400-e29b-41d4-a716-446655440000")).toBe("/v1/users/:id");
  });

  it("keeps distinct param, principal or endpoint separate", () => {
    const base = findingFingerprint(identity);
    expect(findingFingerprint({ ...identity, param: "userId" })).not.toBe(base);
    expect(findingFingerprint({ ...identity, principal: "user-b" })).not.toBe(base);
    expect(findingFingerprint({ ...identity, routeTemplate: "/v1/orders/12345" })).not.toBe(base);
  });

  it("collapses systemic per-host configuration weaknesses", () => {
    const a = findingFingerprint({ vulnClass: "security_headers", host: "api.example.test", method: "GET", routeTemplate: "/a", param: "", principal: "" });
    const b = findingFingerprint({ vulnClass: "security_headers", host: "api.example.test", method: "POST", routeTemplate: "/b", param: "x", principal: "admin" });
    expect(a).toBe(b);
  });

  it("detects DUP_BETTER upgrades", () => {
    const existing = { proofBasis: "static-analysis-unexecuted" as const, measuredImpact: "", evidenceRefs: ["a"] };
    const candidate = { proofBasis: "executed-live" as const, measuredImpact: "read 3 users", evidenceRefs: ["a", "b"] };
    const comparison = compareProofStrength(existing, candidate);
    expect(comparison.verdict).toBe("DUP_BETTER");
    expect(comparison.reasons).toContain("stronger proof basis");
    expect(compareProofStrength(candidate, existing).verdict).toBe("DUP");
  });
});
