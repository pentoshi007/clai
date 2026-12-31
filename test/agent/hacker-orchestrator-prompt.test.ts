import { describe, expect, it } from "vitest";
import { buildSystemSections, type SystemSectionInput } from "../../src/agent/turn/system-sections.js";
import { createToolRouting } from "../../src/agent/turn/tool-routing.js";
import { renderAgentSystemPrompt, renderCompactAgentSystemPrompt } from "../../src/prompts/index.js";
import { pentestNoLocalServerDirective } from "../../src/agent/tool-call-parser.js";
import { requiresHackerTurnEnd } from "../../src/agent/turn-end.js";
import { runMetaTool, type MetaToolPorts } from "../../src/agent/turn/tool-execution/meta-tools.js";
import { HACKER_ORCHESTRATION_OVERLAY } from "../../src/agent/subagents/hacker-orchestrator-prompt.js";

function sectionInput(overrides: Partial<SystemSectionInput> = {}): SystemSectionInput {
  return {
    prompt: "Test https://api.example.test for IDOR", mode: "agent", identity: "hacker", plan: undefined, history: [],
    previousTurn: undefined, sessionId: "hacker-overlay-test", projectContext: undefined, destinationHint: undefined,
    workIntent: "existing", isPlanMode: false, buildLikeTurn: true, informationalQuery: false, idleOrSocialPrompt: false,
    narrowNmapOperation: false, pentestLikeTurn: true, skillsAvailable: false, skillIndex: { skills: [], truncated: false },
    selectedSkillNames: [], inputTokenBudget: undefined, getMcpContext: () => undefined, getProjectRoot: () => undefined,
    getRunningJobs: () => [], getRecentJobs: () => [], ...overrides,
  };
}

describe("hacker orchestration overlay", () => {
  it("is injected only when orchestration is active in hacker agent mode", async () => {
    const active = await buildSystemSections(sectionInput({ orchestrationActive: true }));
    expect(active.sections.join("\n\n")).toContain(HACKER_ORCHESTRATION_OVERLAY);
    const inactive = await buildSystemSections(sectionInput({ orchestrationActive: false }));
    expect(inactive.sections.join("\n\n")).not.toContain("HACKER ORCHESTRATION — ACTIVE");
    const developer = await buildSystemSections(sectionInput({ identity: "developer", orchestrationActive: false }));
    expect(developer.sections.join("\n\n")).not.toContain("HACKER ORCHESTRATION — ACTIVE");
  });

  it("drops turn.end from the pentest directive when orchestration is active", async () => {
    expect(pentestNoLocalServerDirective(false)).toContain("turn.end");
    expect(pentestNoLocalServerDirective(true)).not.toContain("turn.end");
    const active = await buildSystemSections(sectionInput({ orchestrationActive: true }));
    expect(active.sections.join("\n\n")).not.toMatch(/turn\.end conditions/);
  });

  it("keeps the solo hacker prompt byte-identical and transforms only the orchestrated variant", () => {
    const solo = renderAgentSystemPrompt("fs.read", { identity: "hacker", subagents: false });
    expect(solo).toBe(renderAgentSystemPrompt("fs.read", { identity: "hacker", subagents: false, orchestrationActive: false }));
    expect(solo).toContain("Stop ONLY via `turn.end`");
    const orchestrated = renderAgentSystemPrompt("fs.read", { identity: "hacker", subagents: true, orchestrationActive: true });
    expect(orchestrated).not.toContain("Stop ONLY via `turn.end`");
    expect(orchestrated).toContain("Do NOT call `turn.end`");
    expect(orchestrated).toContain("# AUTONOMOUS PERSISTENCE & ORCHESTRATION STOP CONDITIONS");
    expect(orchestrated).toContain("# SKILL & RESOURCE-FIRST PROTOCOL");
    const native = renderAgentSystemPrompt("fs.read", { identity: "hacker", nativeTools: true, subagents: true, orchestrationActive: true });
    expect(native).not.toContain("Stop ONLY via `turn.end`");
    const compact = renderCompactAgentSystemPrompt("fs.read", { identity: "hacker", subagents: true, orchestrationActive: true });
    expect(compact).toContain("Hacker orchestration is active");
    expect(compact).not.toContain("Keep the critical path local");
    expect(compact).not.toContain("Stop ONLY by emitting turn.end");
    const compactSolo = renderCompactAgentSystemPrompt("fs.read", { identity: "hacker", subagents: false });
    expect(compactSolo).toContain("Stop ONLY by emitting turn.end");
  });

  it("omits turn.end from hacker orchestrated tool routing while keeping solo and developer routes", () => {
    const orchestrated = createToolRouting({ mode: "agent", identity: "hacker", mcpPresent: false, subagents: true, toolCalling: "native", useCompactSystemPrompt: () => false });
    expect(orchestrated.routeToolNames("openai", "gpt-5")).not.toContain("turn.end");
    expect(orchestrated.buildStableSystemContent(true, "openai", "gpt-5")).not.toContain("Stop ONLY via `turn.end`");
    const solo = createToolRouting({ mode: "agent", identity: "hacker", mcpPresent: false, subagents: false, toolCalling: "native", useCompactSystemPrompt: () => false });
    expect(solo.routeToolNames("openai", "gpt-5")).toContain("turn.end");
    const developer = createToolRouting({ mode: "agent", identity: "developer", mcpPresent: false, subagents: true, toolCalling: "native", useCompactSystemPrompt: () => false });
    expect(developer.routeToolNames("openai", "gpt-5")).not.toContain("turn.end");
  });

  it("suppresses the turn.end requirement and rejects hallucinated calls when orchestration is active", async () => {
    const base = {
      identity: "hacker" as const, isPlanMode: false, mode: "agent" as const, informationalQuery: false, idleOrSocialPrompt: false,
      narrowNmapOperation: false, pentestLikeTurn: true, pentestSession: true, messages: [],
    };
    expect(requiresHackerTurnEnd(base)).toBe(true);
    expect(requiresHackerTurnEnd({ ...base, orchestrationActive: true })).toBe(false);
    const ports = {
      orchestrationActive: true, identity: "hacker", mode: "agent", isPlanMode: false,
      showCall: () => undefined, recordAttempt: () => undefined, emitToolResult: () => undefined, writeToolOutput: () => undefined,
    } as unknown as MetaToolPorts;
    const outcome = await runMetaTool(ports, { name: "turn.end", args: { reason: "1", summary: "done" } });
    expect(outcome.kind).toBe("handled");
    if (outcome.kind === "handled") {
      expect(outcome.result.ok).toBe(false);
      expect(outcome.result.contextOutput).toContain("disabled in hacker orchestrated mode");
    }
  });
});
