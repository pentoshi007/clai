import { describe, expect, it } from "vitest";
import { buildChainGraph, type ChainFact } from "../../../src/agent/subagents/hacker-engines/chain-graph.js";
import type { CapabilityEntry } from "../../../src/agent/subagents/hacker-types.js";

const fact = (id: string, vulnClass: string, host: string, provenance: ChainFact["provenance"] = "confirmed"): ChainFact => ({
  id, vulnClass, host, provenance, evidence: `evidence-${id}`,
});

const capability = (id: string, verb: string, host: string, status: CapabilityEntry["status"]): CapabilityEntry => ({
  id, verb, object: "target", host, evidence: `evidence-${id}`, status,
});

describe("cross-host chain graph", () => {
  it("surfaces cross-host chains from confirmed findings and held capabilities", () => {
    const result = buildChainGraph({
      facts: [fact("f1", "ssrf", "api.example.test"), fact("f2", "privilege_escalation", "admin.example.test")],
      capabilities: [],
    });
    expect(result.unlockedChains).toHaveLength(1);
    expect(result.unlockedChains[0]).toMatchObject({ ruleId: "ssrf-internal-admin", crossHost: true });
    expect(result.unlockedChains[0]?.chainId).toMatch(/^[a-f0-9]{12}$/);
  });

  it("matches held capabilities to required capabilities as gap chains", () => {
    const result = buildChainGraph({
      facts: [fact("f1", "exposed_key", "cdn.example.test")],
      capabilities: [capability("c1", "act_as_user", "app.example.test", "required")],
    });
    expect(result.gapChains).toHaveLength(1);
    expect(result.gapChains[0]).toMatchObject({ ruleId: "exposed-key-jwt", crossHost: true });
  });

  it("ignores inferred, negative and target_response facts", () => {
    for (const provenance of ["inferred", "negative", "target_response"] as const) {
      const result = buildChainGraph({
        facts: [fact("f1", "ssrf", "api.example.test", provenance), fact("f2", "privilege_escalation", "admin.example.test")],
        capabilities: [],
      });
      expect(result.unlockedChains).toEqual([]);
    }
  });

  it("mutes already-attempted chains until new evidence arrives", () => {
    const facts = [fact("f1", "ssrf", "api.example.test"), fact("f2", "privilege_escalation", "admin.example.test")];
    const first = buildChainGraph({ facts, capabilities: [] });
    const chainId = first.unlockedChains[0]!.chainId;
    const muted = buildChainGraph({ facts, capabilities: [], attempted: [{ chainId, evidenceVersion: 1 }] });
    expect(muted.unlockedChains).toEqual([]);
    const upgraded = buildChainGraph({
      facts: [fact("f1", "ssrf", "api.example.test"), { ...fact("f2", "privilege_escalation", "admin.example.test"), evidenceVersion: 2 }],
      capabilities: [], attempted: [{ chainId, evidenceVersion: 1 }],
    });
    expect(upgraded.unlockedChains).toHaveLength(1);
  });
});
