import { describe, expect, it } from "vitest";
import { HackerLeaseRegistry, targetScopesOverlap } from "../../src/agent/subagents/hacker-leases.js";
import type { SurfacePartition, TargetScopeClaim } from "../../src/agent/subagents/hacker-types.js";

const scope = (overrides: Partial<TargetScopeClaim> = {}): TargetScopeClaim => ({
  surfaceIds: ["S-001"], hosts: ["api.example.test"], routePrefixes: ["/v1/users"], vulnFamilies: ["idor"],
  accountIds: ["acct-a"], leaseMode: "read_only", requiresBrowser: false, requiresOtpMail: false, ...overrides,
});

const partition = (id: string, overrides: Partial<SurfacePartition> = {}): SurfacePartition => ({
  id, title: id, category: "web", priority: 1, targetScope: scope({ surfaceIds: [`S-${id}`], accountIds: ["acct-a"] }),
  requiredReferences: [], brief: "", status: "queued", dependsOn: [], phaseLane: "standard", ...overrides,
});

describe("hacker lease registry", () => {
  it("rejects overlapping surface ids and disjoint route/family pairs", () => {
    const registry = new HackerLeaseRegistry();
    registry.acquire("child-1", "hacker_tester", scope());
    expect(() => registry.acquire("child-2", "hacker_tester", scope({ surfaceIds: ["S-001"], hosts: ["other.test"], routePrefixes: ["/x"], vulnFamilies: ["xss"] }))).toThrow(/surface:S-001/);
    expect(() => registry.acquire("child-3", "hacker_tester", scope({ surfaceIds: ["S-002"], routePrefixes: ["/v1/users/admin"], vulnFamilies: ["idor"] }))).toThrow(/host:api.example.test/);
    expect(() => registry.acquire("child-4", "hacker_tester", scope({ surfaceIds: ["S-003"], routePrefixes: ["/v1/users"], vulnFamilies: ["xss"] }))).not.toThrow();
    expect(() => registry.acquire("child-5", "hacker_tester", scope({ surfaceIds: ["S-004"], routePrefixes: ["/v2/orders"], vulnFamilies: ["idor"] }))).not.toThrow();
  });

  it("allows concurrent read-only account sharing but locks mutating accounts", () => {
    const registry = new HackerLeaseRegistry();
    registry.acquire("reader-1", "hacker_tester", scope({ surfaceIds: ["S-001"], routePrefixes: ["/a"], vulnFamilies: ["idor"], leaseMode: "read_only" }));
    expect(() => registry.acquire("reader-2", "hacker_tester", scope({ surfaceIds: ["S-002"], routePrefixes: ["/b"], vulnFamilies: ["idor"], leaseMode: "read_only" }))).not.toThrow();
    registry.acquire("writer-1", "hacker_tester", scope({ surfaceIds: ["S-003"], routePrefixes: ["/c"], vulnFamilies: ["csrf"], accountIds: ["acct-b"], leaseMode: "mutating" }));
    expect(() => registry.acquire("writer-2", "hacker_tester", scope({ surfaceIds: ["S-004"], routePrefixes: ["/d"], vulnFamilies: ["csrf"], accountIds: ["acct-b"], leaseMode: "mutating" }))).toThrow(/account:acct-b/);
  });

  it("enforces exclusive browser and otp_mail leases", () => {
    const registry = new HackerLeaseRegistry();
    registry.acquire("browser-1", "hacker_tester", scope({ surfaceIds: ["S-001"], routePrefixes: ["/a"], vulnFamilies: ["xss"], requiresBrowser: true }));
    expect(() => registry.acquire("browser-2", "hacker_tester", scope({ surfaceIds: ["S-002"], routePrefixes: ["/b"], vulnFamilies: ["xss"], requiresBrowser: true }))).toThrow(/browser lease/);
    registry.acquire("otp-1", "hacker_tester", scope({ surfaceIds: ["S-003"], routePrefixes: ["/c"], vulnFamilies: ["auth"], requiresOtpMail: true }));
    expect(() => registry.acquire("otp-2", "hacker_tester", scope({ surfaceIds: ["S-004"], routePrefixes: ["/d"], vulnFamilies: ["auth"], requiresOtpMail: true }))).toThrow(/otp_mail lease/);
  });

  it("holds disruptive_tail partitions until standard work on the account is terminal", () => {
    const registry = new HackerLeaseRegistry();
    const pending = [partition("p1", { phaseLane: "standard", status: "queued" })];
    const disruptive = scope({ surfaceIds: ["S-009"], routePrefixes: ["/logout"], vulnFamilies: ["session"], leaseMode: "disruptive" });
    expect(() => registry.acquire("tail-1", "hacker_tester", disruptive, { phaseLane: "disruptive_tail", pendingPartitions: pending })).toThrow(/disruptive_tail blocked by pending partition p1/);
    registry.acquire("std-1", "hacker_tester", scope({ surfaceIds: ["S-001"], routePrefixes: ["/a"], vulnFamilies: ["idor"], leaseMode: "mutating" }));
    expect(() => registry.acquire("tail-1", "hacker_tester", disruptive, { phaseLane: "disruptive_tail", pendingPartitions: [] })).toThrow(/disruptive_tail blocked by live/);
    registry.release("std-1");
    expect(() => registry.acquire("tail-1", "hacker_tester", disruptive, { phaseLane: "disruptive_tail", pendingPartitions: [] })).not.toThrow();
  });

  it("enforces per-role capacity caps", () => {
    const registry = new HackerLeaseRegistry();
    for (let index = 0; index < 3; index += 1) {
      registry.assertRoleCapacity("hacker_tester", 3);
      registry.acquire(`tester-${index}`, "hacker_tester", scope({ surfaceIds: [`S-10${index}`], routePrefixes: [`/r${index}`], vulnFamilies: ["idor"] }));
    }
    expect(() => registry.assertRoleCapacity("hacker_tester", 3)).toThrow(/hacker_tester allows at most 3/);
    registry.assertRoleCapacity("hacker_reviewer", 3);
    registry.acquire("reviewer-1", "hacker_reviewer", scope({ surfaceIds: ["S-200"], hosts: ["review.test"], routePrefixes: ["/"], vulnFamilies: [] }));
    expect(() => registry.assertRoleCapacity("hacker_reviewer", 3)).toThrow(/hacker_reviewer allows at most 1/);
    registry.assertRoleCapacity("hacker_reporter", 3);
    registry.assertRoleCapacity("hacker_validator", 3);
  });

  it("reconciles stale leases and reports overlap keys", () => {
    const registry = new HackerLeaseRegistry();
    registry.acquire("live", "hacker_tester", scope());
    registry.acquire("stale", "hacker_tester", scope({ surfaceIds: ["S-002"], routePrefixes: ["/b"], vulnFamilies: ["xss"] }));
    expect(registry.reconcile(["live"])).toEqual(["stale"]);
    expect(registry.list().map((lease) => lease.childId)).toEqual(["live"]);
    expect(targetScopesOverlap(scope(), scope({ surfaceIds: ["S-9"], hosts: ["x.test"], routePrefixes: ["/x"], vulnFamilies: ["x"] }))).toBeUndefined();
  });

  it("does not treat exact root / as overlapping disjoint subpaths and reports exact conflict details", () => {
    const apex = scope({ surfaceIds: ["S-1"], hosts: ["aniketpandey.website"], routePrefixes: ["/"], vulnFamilies: ["auth"], accountIds: [], leaseMode: "read_only" });
    const downloads = scope({ surfaceIds: ["S-4"], hosts: ["aniketpandey.website"], routePrefixes: ["/downloads", "/clai"], vulnFamilies: ["auth"], accountIds: [], leaseMode: "read_only" });
    expect(targetScopesOverlap(apex, downloads)).toBeUndefined();
    expect(targetScopesOverlap(apex, scope({ surfaceIds: ["S-5"], hosts: ["aniketpandey.website"], routePrefixes: ["/"], vulnFamilies: ["auth"], accountIds: [] }))).toContain("route / vs /, family auth");
    expect(targetScopesOverlap(scope({ surfaceIds: ["S-6"], hosts: ["aniketpandey.website"], routePrefixes: ["/*"], vulnFamilies: ["auth"], accountIds: [] }), downloads)).toContain("route /* vs /downloads, family auth");
    const mutA = scope({ surfaceIds: ["S-7"], hosts: ["aniketpandey.website"], routePrefixes: ["/blogs"], vulnFamilies: ["csrf"], accountIds: [], leaseMode: "mutating" });
    const mutB = scope({ surfaceIds: ["S-8"], hosts: ["aniketpandey.website"], routePrefixes: ["/downloads"], vulnFamilies: ["idor"], accountIds: [], leaseMode: "mutating" });
    expect(targetScopesOverlap(mutA, mutB)).toBeUndefined();
  });
});
