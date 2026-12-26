import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { getCompactToolDefinitions, getToolDefinitions } from "../src/tools/definitions.js";
import { agentModeDirective, planModeDirective, renderAgentSystemPrompt, renderCompactAgentSystemPrompt } from "../src/prompts/index.js";
import { createToolRouting } from "../src/agent/turn/tool-routing.js";
import { composeTurnMessages } from "../src/agent/turn/setup/turn-messages.js";
import { compileRequestPlan } from "../src/llm/request-plan.js";
import type { ChatMessage } from "../src/types.js";
import { COMPACTION_SYSTEM_PROMPT, buildCompactionUserPrompt, compactionSystemPrompt } from "../src/agent/compaction-summary.js";
import { createPlan } from "../src/store/plan.js";
import { planContextMessage } from "../src/agent/plan-tool.js";

const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");

describe("token overhead contracts", () => {
  it("locks the retained tool catalog, arguments, flags and validation constraints", () => {
    expect(sha256(JSON.stringify(getToolDefinitions())))
      .toBe("c54cbeb7396d459d134cb47f69e597ea789ef9d728c2acc91b32802ed9840f9d");
  });

  it("keeps the complete catalog when compact mode is requested", () => {
    expect(getCompactToolDefinitions()).toEqual(getToolDefinitions());
    expect(getToolDefinitions({ compact: true, askMode: true })).toEqual(getToolDefinitions({ askMode: true }));
  });

  it("keeps native tool coverage and edit guidance without duplicating tool names", () => {
    const route = createToolRouting({
      mode: "agent", mcpPresent: false, subagents: false,
      toolCalling: "native", useCompactSystemPrompt: () => false,
    });
    const system = route.buildStableSystemContent(true, "nvidia", "openai/gpt-oss-20b");
    const tools = route.selectToolDefs(true, false, "nvidia", "openai/gpt-oss-20b")!;
    expect(system).not.toContain("Available tool names:");
    expect(tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(route.routeToolNames("nvidia", "openai/gpt-oss-20b")));
    expect(system).toContain("both the exact current oldText and intended newText");
    expect(system).toContain("do not repeat the same oldText");
  });

  it("documents every permitted tool on text-only routes", () => {
    const tools = getToolDefinitions();
    const names = tools.map((tool) => tool.name).join(", ");
    const full = renderAgentSystemPrompt(names, { stableEnvironment: true });
    const compact = renderCompactAgentSystemPrompt(names, { stableEnvironment: true });
    expect(renderCompactAgentSystemPrompt(names, { stableEnvironment: true })).toBe(compact);
    for (const tool of tools) {
      expect(full).toContain(tool.name);
      expect(compact).toContain(tool.name);
    }
    expect(full).not.toMatch(/\{\{[a-z_]+\}\}/);
    expect(full).toContain('fs.edit: {"path":"<file>","oldText":"<exact non-empty match>","newText":"<replacement>"');
    expect(full).toContain("rg -n --glob");
  });

  it("keeps the complete tool list visible when visual inspection is unavailable", () => {
    const names = getToolDefinitions().map((tool) => tool.name).join(", ");
    for (const render of [renderAgentSystemPrompt, renderCompactAgentSystemPrompt]) {
      const prompt = render(names, { imageView: false });
      const list = prompt.split("\n").find((line) => line.startsWith("Available tools:"))!;
      for (const tool of getToolDefinitions().filter((tool) => tool.name !== "image.view")) {
        expect(list).toContain(tool.name);
      }
      expect(list).not.toContain("image.view");
    }
  });
});

describe("plan and compaction prompt contracts", () => {
  it("preserves full plan-mode and compaction requirements with current inspection guidance", () => {
    expect(sha256(planModeDirective())).toBe("70d72a53698dd0ea3e1231a7cb1b5c7d781ad43d0328a876ab04e46ed84c7a5e");
    expect(sha256(planModeDirective({ identity: "hacker" }))).toBe("cc179aa1a3b1e89aba8e7f4869edbb73cafe0eda0215e0e76c4d2ed436113cff");
    expect(COMPACTION_SYSTEM_PROMPT).toContain("Follow the format in the user message exactly");
    expect(sha256(COMPACTION_SYSTEM_PROMPT)).toBe("1ceb421a40a1024a3eac51e8453740791403cd639064057ed97dc87a34c707cc");
    expect(sha256(compactionSystemPrompt())).toBe("7e6436c84fc6819382b59d4797de2678107c48df7ca7f2bffc93f4dac9dd008e");
    const sessionInput = {
      source: { kind: "transcript" as const, text: "User asked to fix retry count. Read /project/state.mjs: retryLimit=2. fs.edit changed retryLimit to 3. node check.mjs exited 0." },
      durableState: "ACTIVE PLAN: t1 done; t2 pending: set backoffMs=100 without changing CRLF.",
    };
    const handoffInput = {
      source: { kind: "transcript" as const, text: "Read /project/package.json: Vite installed. Existing source has a mock payment form. Verified webhook route requires signature validation." },
      durableState: "ACTIVE PLAN: Implement signature validation; verify invalid signatures and replay protection.",
      purpose: "plan-implement" as const,
    };
    const session = buildCompactionUserPrompt(sessionInput);
    const handoff = buildCompactionUserPrompt(handoffInput);
    for (const prompt of [session, handoff]) {
      expect(prompt).toContain("The output budget is a ceiling, not a target.");
      expect(prompt).toContain("Record names and paths of relevant skills and references, not their bodies.");
      expect(prompt).not.toContain("clai-superman-skill");
      expect(prompt).not.toContain("a clean result is not completion");
    }
    const hackerSession = buildCompactionUserPrompt({ ...sessionInput, identity: "hacker" });
    const hackerHandoff = buildCompactionUserPrompt({ ...handoffInput, identity: "hacker" });
    for (const prompt of [hackerSession, hackerHandoff]) {
      expect(prompt).toContain("The output budget is a ceiling, not a target.");
      expect(prompt).toContain("reload clai-superman-skill with skill.load, read it in full again");
      expect(prompt).toContain("re-read with fs.read only the generally applicable guides and the references for the current phase or the phase about to start");
      expect(prompt).toContain("never guides for phases whose work is already complete");
      expect(prompt).toContain("continue the remaining untested non-blocked in-scope surfaces without stopping to report progress");
      expect(prompt).toContain("a clean result is not completion");
    }
    expect(sha256(session)).toBe("4cf8820d94b912a9e07644d89f04b31fa85c980ffeed52a3297b4761790bf9fc");
    expect(sha256(handoff)).toBe("5570767f63835778444e4100b6e8ef0c9acf9de313dadfccce8937ff0f2268b2");
    expect(sha256(hackerSession)).toBe("2c8cc42daab9b5775525410250b5b8b47e76c524785c082b360b1f11e89a6ee6");
    expect(sha256(hackerHandoff)).toBe("1a87e6853c4fb966cf11ebb6ef452b78284a0a5b9547ede96fee1ced48a14f2a");
  });

  it("injects full plan detail and acceptance criteria even with a small request-context budget", () => {
    const plan = createPlan({
      sessionId: "token-contract", goal: "Preserve payment contracts", kind: "coding",
      detail: "Validate signatures, reject replay, preserve all request fields.\n".repeat(160),
      taskTitles: ["Implement webhook validation", "Verify integration and invalid signatures"],
    });
    plan.status = "approved";
    plan.tasks[0]!.acceptanceCriteria = "Reject invalid signatures with 401; accept valid signed fixtures. ".repeat(80);
    const memory: ChatMessage = { role: "system", content: "CONTINUATION MEMORY\nstate.mjs uses CRLF; retryLimit=3 verified; backoffMs=100 remains pending." };
    const { messages } = composeTurnMessages({
      prompt: "Implement the accepted plan", displayPrompt: undefined, images: undefined,
      history: [memory], mode: "agent", systemSections: [planModeDirective()],
      selectedSkillNames: [], nativeToolsActive: true, inputTokenBudget: 5_000,
      stableSystemContent: () => "Stable instructions", instructionsBlock: undefined,
      skillsBlock: undefined, plan, planApproved: true,
    });
    expect(messages[1]).toEqual(memory);
    expect(messages).toContainEqual({ role: "system", content: planContextMessage(plan, true) });
    expect(messages.some((message) => message.content.includes(plan.detail))).toBe(true);
    expect(messages.some((message) => message.content.includes(plan.tasks[0]!.acceptanceCriteria!.trim()))).toBe(true);
  });
});

describe("turn prefix contracts", () => {
  it("retains the user task once and anchors it independently of internal notices", () => {
    const prompt = "Change the export retry policy to four attempts, preserving its backoff.";
    const { messages } = composeTurnMessages({
      prompt, displayPrompt: undefined, images: undefined, history: undefined,
      mode: "agent", systemSections: [], selectedSkillNames: [], nativeToolsActive: true,
      inputTokenBudget: undefined, stableSystemContent: () => "Stable instructions",
      instructionsBlock: undefined, skillsBlock: undefined, plan: undefined, planApproved: false,
    });
    const serialized = JSON.stringify(messages);
    expect(serialized.split(prompt)).toHaveLength(2);
    expect(serialized).toContain("internal/system notices are context, not new user tasks");
  });

  it("keeps the instructions and schema fingerprint through budget changes and appended recovery/delivery", () => {
    let compact = false;
    const route = createToolRouting({
      mode: "agent", mcpPresent: true, subagents: false,
      toolCalling: "native", useCompactSystemPrompt: () => compact,
    });
    const messages: ChatMessage[] = [
      { role: "system", content: route.buildStableSystemContent(true, "nvidia", "test-model") },
      { role: "user", content: "previous task" },
      { role: "assistant", content: "previous result" },
      { role: "user", content: "current task" },
    ];
    const request = () => compileRequestPlan({
      provider: "nvidia", model: "test-model", messages, stream: true,
      tools: route.selectToolDefs(true, compact, "nvidia", "test-model"),
    });
    const initial = request();
    for (const content of ["recover an incomplete response", "delivered responder receipt", "resume the current task"]) {
      compact = !compact;
      messages.push({ role: "system", content });
      const next = request();
      expect(next.cache.fingerprint.prefixSha256).toBe(initial.cache.fingerprint.prefixSha256);
      expect(next.tools.definitions).toEqual(initial.tools.definitions);
      expect(route.buildStableSystemContent(true, "nvidia", "test-model")).toBe(messages[0]!.content);
    }
  });
});
