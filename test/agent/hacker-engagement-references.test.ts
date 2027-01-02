import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { engagementTypeAt } from "../../src/agent/subagents/engagement-type.js";
import type { OrchestrationState, TargetScopeClaim } from "../../src/agent/subagents/hacker-types.js";
import { SubagentManager } from "../../src/agent/subagents/manager.js";
import { OrchestrationStore } from "../../src/agent/subagents/orchestration-store.js";
import { runSubagentTool } from "../../src/agent/subagents/tools.js";

const dirs: string[] = [];
const managers: SubagentManager[] = [];

const targetScope: TargetScopeClaim = {
  surfaceIds: ["S-001"], hosts: ["api.example.test"], routePrefixes: ["/S-001"], vulnFamilies: [],
  accountIds: [], leaseMode: "read_only", requiresBrowser: false, requiresOtpMail: false,
};

afterEach(() => {
  for (const manager of managers.splice(0)) manager.dispose();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function target(scopeText: string): string {
  const dir = mkdtempSync(join(tmpdir(), "clai-engagement-"));
  dirs.push(dir);
  writeFileSync(join(dir, "scope.md"), scopeText);
  return dir;
}

function saveReconState(targetDir: string): void {
  const state: OrchestrationState = {
    schemaVersion: 1, sessionId: "engagement", targetDir, engagementType: engagementTypeAt(targetDir), phase: "recon",
    reconRevisions: 0, reviewerRounds: 0, coverageEpoch: 1, maxConcurrent: 3, partitions: [], reviewQueue: [], findings: [],
    capabilities: [], deadEnds: [], frontier: [], reviewerHistory: [], updatedAt: 1,
  };
  new OrchestrationStore(targetDir).saveState(state);
}

async function reconReferences(targetDir: string): Promise<readonly string[]> {
  saveReconState(targetDir);
  const manager = new SubagentManager(`engagement-${managers.length}`, { worker: () => new Promise<string>(() => undefined) });
  managers.push(manager);
  manager.setEnabled(true);
  manager.reconcileHackerCapacity(true);
  const context = { manager, provider: "openai" as const, model: "test", cwd: targetDir, mode: "agent", hackerOrchestration: true };
  const args = { title: "Recon", prompt: "Map the estate", role: "hacker_recon", targetDir, targetScope };
  const result = await runSubagentTool({ name: "subagent.start", args }, context, new AbortController().signal);
  expect(result.ok, result.output).toBe(true);
  const { id } = JSON.parse(result.output.split("\n").slice(1).join("\n")) as { id: string };
  return manager.get(id, 1)?.requiredReferences ?? [];
}

describe("hacker required references follow the engagement type", () => {
  it.each([
    ["engagement_type: ctf\nCapture the flags on the lab host.", "ctf"],
    ["# Program\nReward table: critical 5000 USD. Payouts within 30 days.", "bug_bounty"],
    ["# Scope\nInternal network penetration test for ACME.", "pentest"],
  ])("reads the engagement type from scope.md: %j", (text, expected) => {
    expect(engagementTypeAt(target(text))).toBe(expected);
  });

  it("does not require bug-bounty references for a pentest recon child", async () => {
    const references = await reconReferences(target("engagement_type: pentest\nIn scope: 10.0.0.0/24"));
    expect(references).toContain("recon-surface.md");
    expect(references).not.toContain("bug-bounty.md");
    expect(references).not.toContain("bug-bounty-pipeline.md");
  });

  it("still requires bug-bounty references for a bug bounty recon child", async () => {
    const references = await reconReferences(target("# Program\nBug bounty program. The reward table and payouts apply."));
    expect(references).toEqual(expect.arrayContaining(["bug-bounty.md", "bug-bounty-pipeline.md"]));
  });
});
