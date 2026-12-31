import { describe, expect, it, vi } from "vitest";
import { agentInfoRows } from "../../src/ui-core/agents/agent-info.js";
import { subagentRunTags } from "../../src/ui-core/rendering/subagent-source.js";
import { handleOrchestration } from "../../src/ui-core/commands/subagent-commands.js";
import { SubagentManager } from "../../src/agent/subagents/manager.js";
import type { SubagentRun } from "../../src/agent/subagents/types.js";
import type { AppServices } from "../../src/ui-core/bootstrap/composition-root.js";

const baseRun: SubagentRun = {
  id: "child-1", parentSessionId: "parent", title: "Test surface", prompt: "Test", cwd: "/tmp", provider: "openai",
  model: "test", attempt: 1, status: "running", createdAt: 1, updatedAt: 1, events: [],
};

const hackerRun: SubagentRun = {
  ...baseRun, role: "hacker_tester", targetDir: "/tmp/target", reviewState: "in_review", reviewPriority: 1, lintRetries: 0,
  targetScope: {
    surfaceIds: ["S-001"], hosts: ["api.example.test"], routePrefixes: ["/v1/users"], vulnFamilies: ["idor"],
    accountIds: ["acct-a"], leaseMode: "read_only", requiresBrowser: false, requiresOtpMail: false,
  },
};

describe("hacker orchestration UI", () => {
  it("renders role, target scope and review rows for hacker runs without changing developer rows", () => {
    const rows = agentInfoRows(hackerRun, 2_000);
    const labels = rows.map((row) => row.label);
    expect(labels).toContain("Role");
    expect(labels).toContain("Review");
    expect(labels).not.toContain("Changes");
    expect(rows.find((row) => row.label === "Role")?.value).toBe("TEST · hacker_tester");
    expect(rows.find((row) => row.label === "Workspace")?.value).toBe("/tmp/target");
    expect(rows.find((row) => row.label === "Scope")?.value).toContain("surfaces S-001");
    expect(rows.find((row) => row.label === "Review")?.value).toBe("in_review · priority 1");
    const devRows = agentInfoRows({ ...baseRun, mode: "implement", scope: ["src/app.ts"] }, 2_000);
    expect(devRows.map((row) => row.label)).not.toContain("Role");
    expect(devRows.map((row) => row.label)).not.toContain("Review");
  });

  it("tags hacker runs with their role label and review state", () => {
    expect(subagentRunTags(hackerRun)).toEqual(["TEST", "in_review"]);
    expect(subagentRunTags(baseRun)).toEqual([]);
  });

  it("shows hacker orchestration status only for the hacker identity", () => {
    const manager = new SubagentManager("ui-parent");
    manager.setEnabled(true);
    const notice = vi.fn();
    const services = {
      session: { identity: "hacker", subagents: manager, notice, getState: () => ({ provider: "openai", model: "test" }) },
    } as unknown as AppServices;
    handleOrchestration(services, { name: "orchestrator", args: "status", raw: "/orchestrator status" } as never);
    const message = notice.mock.calls.at(-1)?.[1] as string;
    expect(message).toContain("Hacker orchestration · phase");
    expect(message).toContain("role effort");
    expect(message).toContain("tester=max");
    const devNotice = vi.fn();
    const devServices = {
      session: { identity: "developer", subagents: manager, notice: devNotice, getState: () => ({ provider: "openai", model: "test" }) },
    } as unknown as AppServices;
    handleOrchestration(devServices, { name: "orchestrator", args: "status", raw: "/orchestrator status" } as never);
    expect(devNotice.mock.calls.at(-1)?.[1]).toContain("worker limit");
    manager.dispose();
  });
});
