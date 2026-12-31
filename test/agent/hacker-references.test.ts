import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  allRoutedReferences,
  EXCLUDED_REFERENCES,
  HackerReferenceGate,
  missingReferencesForProbe,
  referenceName,
  resolveRequiredReferences,
} from "../../src/agent/subagents/hacker-references.js";

const referencesDir = join(process.cwd(), "resources", "skills", "clai-superman-skill", "references");

describe("hacker reference router", () => {
  it("maps every reference file on disk exactly once across routed and excluded sets", () => {
    const onDisk = readdirSync(referencesDir).filter((name) => name.endsWith(".md")).sort();
    const mapped = [...allRoutedReferences(), ...EXCLUDED_REFERENCES].sort();
    expect(mapped).toEqual(onDisk);
    expect(allRoutedReferences()).toHaveLength(39);
    expect(EXCLUDED_REFERENCES).toEqual(["setup-inventory.md", "repair-contracts.md"]);
    for (const name of mapped) expect(existsSync(join(referencesDir, name))).toBe(true);
  });

  it("resolves role, engagement and surface references", () => {
    expect(resolveRequiredReferences("hacker_recon", "pentest")).toEqual(["operations.md", "recon-surface.md", "tooling-by-phase.md"]);
    expect(resolveRequiredReferences("hacker_recon", "bug_bounty", ["spa", "external-estate", "auth_needed"])).toEqual([
      "operations.md", "recon-surface.md", "tooling-by-phase.md", "bug-bounty.md", "bug-bounty-pipeline.md",
      "web-spa-recon.md", "external-estate.md", "osint.md", "access-provisioning.md",
    ]);
    expect(resolveRequiredReferences("hacker_tester", "pentest", ["graphql", "sqli", "waf"])).toEqual([
      "operations.md", "sweep-methodology.md", "coverage-accounting.md", "tooling-by-phase.md",
      "web-api-protocols.md", "web-injection.md", "edge-waf.md",
    ]);
    expect(resolveRequiredReferences("hacker_reviewer", "bug_bounty")).toContain("triage.md");
    expect(resolveRequiredReferences("hacker_validator", "pentest")).toContain("submission-gate.md");
    expect(resolveRequiredReferences("hacker_reporter", "pentest")).toContain("disclosure.md");
  });

  it("blocks probes until required references are read in full", () => {
    const gate = new HackerReferenceGate();
    const required = ["operations.md", "web-injection.md"];
    expect(gate.hasAll(required)).toBe(false);
    expect(gate.missing(required)).toEqual(required);
    gate.recordRead("/skills/clai-superman-skill/references/operations.md", false);
    expect(gate.missing(required)).toEqual(required);
    gate.recordRead("/skills/clai-superman-skill/references/operations.md", true);
    expect(gate.missing(required)).toEqual(["web-injection.md"]);
    gate.recordRead("references/web-injection.md", true);
    expect(gate.hasAll(required)).toBe(true);
    expect(gate.snapshot()).toEqual(["operations.md", "web-injection.md"]);
    expect(missingReferencesForProbe(required, new Set(["operations.md"]))).toEqual(["web-injection.md"]);
    expect(referenceName("/tmp/unrelated.md")).toBeUndefined();
  });
});
