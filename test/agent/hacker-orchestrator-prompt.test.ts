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

  it("keeps turn.end in the pentest directive for both solo and orchestrated main agent", async () => {
    expect(pentestNoLocalServerDirective(false)).toContain("turn.end");
    expect(pentestNoLocalServerDirective(true)).toContain("turn.end");
    const active = await buildSystemSections(sectionInput({ orchestrationActive: true }));
    expect(active.sections.join("\n\n")).toMatch(/turn\.end conditions/);
  });

  it("keeps the solo hacker prompt byte-identical and enables main turn.end on the orchestrated variant", () => {
    const solo = renderAgentSystemPrompt("fs.read", { identity: "hacker", subagents: false });
    expect(solo).toBe(renderAgentSystemPrompt("fs.read", { identity: "hacker", subagents: false, orchestrationActive: false }));
    expect(solo).toContain("Stop ONLY via `turn.end`");
    const orchestrated = renderAgentSystemPrompt("fs.read", { identity: "hacker", subagents: true, orchestrationActive: true });
    expect(orchestrated).not.toContain("Do NOT call `turn.end`");
    expect(orchestrated).toContain("Never instruct subagents to call `turn.end`");
    expect(orchestrated).toContain("# AUTONOMOUS PERSISTENCE & ORCHESTRATION STOP CONDITIONS");
    expect(orchestrated).toContain("# SKILL & RESOURCE-FIRST PROTOCOL");
    const native = renderAgentSystemPrompt("fs.read", { identity: "hacker", nativeTools: true, subagents: true, orchestrationActive: true });
    expect(native).toContain("uses `turn.end`");
    const compact = renderCompactAgentSystemPrompt("fs.read", { identity: "hacker", subagents: true, orchestrationActive: true });
    expect(compact).toContain("Hacker orchestration is active");
    expect(compact).not.toContain("Keep the critical path local");
    expect(compact).toContain("turn.end");
    const compactSolo = renderCompactAgentSystemPrompt("fs.read", { identity: "hacker", subagents: false });
    expect(compactSolo).toContain("Stop ONLY by emitting turn.end");
  });

  it("exposes turn.end on both hacker orchestrated and solo routing while keeping developer routes without it", () => {
    const orchestrated = createToolRouting({ mode: "agent", identity: "hacker", mcpPresent: false, subagents: true, toolCalling: "native", useCompactSystemPrompt: () => false });
    expect(orchestrated.routeToolNames("openai", "gpt-5")).toContain("turn.end");
    expect(orchestrated.buildStableSystemContent(true, "openai", "gpt-5")).toContain("Never instruct subagents to call `turn.end`");
    const solo = createToolRouting({ mode: "agent", identity: "hacker", mcpPresent: false, subagents: false, toolCalling: "native", useCompactSystemPrompt: () => false });
    expect(solo.routeToolNames("openai", "gpt-5")).toContain("turn.end");
    const developer = createToolRouting({ mode: "agent", identity: "developer", mcpPresent: false, subagents: true, toolCalling: "native", useCompactSystemPrompt: () => false });
    expect(developer.routeToolNames("openai", "gpt-5")).not.toContain("turn.end");
  });

  it("allows turn.end with an advisory note when orchestration state remains and records follow-up reason 4", async () => {
    const base = {
      identity: "hacker" as const, isPlanMode: false, mode: "agent" as const, informationalQuery: false, idleOrSocialPrompt: false,
      narrowNmapOperation: false, pentestLikeTurn: true, pentestSession: true, messages: [],
    };
    expect(requiresHackerTurnEnd(base)).toBe(true);
    expect(requiresHackerTurnEnd({ ...base, orchestrationActive: true })).toBe(true);
    let recorded: string | undefined;
    const busyPorts = {
      orchestrationActive: true, identity: "hacker", mode: "agent", isPlanMode: false,
      orchestrationSummary: () => ({ phase: "testing", liveChildren: 1, freeSlots: 2, queuedReviews: 1, pendingPartitions: 1, unvalidatedFindings: 1, staleReports: 0 }),
      onOrchestratedTurnEnd: (reason: string) => { recorded = reason; },
      showCall: () => undefined, recordAttempt: () => undefined, emitToolResult: () => undefined, writeToolOutput: () => undefined,
    } as unknown as MetaToolPorts;
    const noted = await runMetaTool(busyPorts, { name: "turn.end", args: { reason: "1", summary: "done" } });
    expect(noted.kind).toBe("handled");
    if (noted.kind === "handled") {
      expect(noted.result.ok).toBe(true);
      expect(noted.result.contextOutput).toContain("remaining orchestration state");
    }
    expect(recorded).toBe("exhaustive_no_findings");
    const followup = await runMetaTool(busyPorts, { name: "turn.end", args: { reason: "4", summary: "answered" } });
    expect(followup.kind).toBe("handled");
    if (followup.kind === "handled") expect(followup.result.ok).toBe(true);
    expect(recorded).toBe("followup_on_existing_work");
    const cleanPorts = {
      ...busyPorts,
      orchestrationSummary: () => ({ phase: "complete", liveChildren: 0, freeSlots: 3, queuedReviews: 0, pendingPartitions: 0, unvalidatedFindings: 0, staleReports: 0 }),
    } as unknown as MetaToolPorts;
    const closed = await runMetaTool(cleanPorts, { name: "turn.end", args: { reason: "3", summary: "turnstile only" } });
    expect(closed.kind).toBe("handled");
    if (closed.kind === "handled") expect(closed.result.ok).toBe(true);
    expect(recorded).toBe("only_human_blockers");
  });
});
