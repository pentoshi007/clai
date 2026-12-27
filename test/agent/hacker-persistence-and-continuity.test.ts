import { mkdtempSync, chmodSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "../../src/types.js";
import {
  evaluateTurnEndCall,
  requiresHackerTurnEnd,
  resolveTurnEndReason,
  TURN_END_MAX_REMINDERS,
  TURN_END_REMINDER_TEXT,
} from "../../src/agent/turn-end.js";
import { handleModelOnlyRound } from "../../src/agent/turn/loop/model-only-rounds.js";
import { compactMessages, compactMessagesWithSummary, isCompactionMemoryMessage, shouldApplyAutoCompact } from "../../src/agent/context-manager.js";
import { compactionSummaryText } from "../../src/agent/turn/compaction-messages.js";
import { displayCompactSummary } from "../../src/ui-core/state/transcript-hydrate.js";
import { itemSearchText, type CompactedItem } from "../../src/ui-core/state/transcript-types.js";
import { compactedMcpTools, renderMcpContinuity, usedMcpHistory } from "../../src/agent/context/compaction-mcp.js";
import { hasLoadedSupermanSkill, maybeAppendSecurityReminder, securityWorkflowReminderText } from "../../src/agent/security-reminders.js";
import { createSessionPolicy } from "../../src/agent/session-policy.js";
import {
  formatHiddenSupermanSection,
  hasHiddenSupermanSection,
  hasSupermanInMemory,
  stripHiddenSupermanSection,
} from "../../src/skills/superman-auto.js";
import { composeTurnMessages } from "../../src/agent/turn/setup/turn-messages.js";
import { localSecurityToolsBlock, renderSecurityToolsBlock, resetSecurityToolsCache } from "../../src/agent/security-tool-availability.js";
import { ACTIVE_SKILLS_PREFIX, MCP_CONTEXT_PREFIX } from "../../src/agent/injected-blocks.js";

const supermanBody = "# clai Superman\n\n## Mandate\nFull untruncated body for auto-attach test.\n\n## Closing\nNever truncate this.";
const supermanBlock = formatHiddenSupermanSection({
  file: "/skills/clai-superman-skill/SKILL.md",
  dir: "/skills/clai-superman-skill",
  body: supermanBody,
});

describe("turn.end contract and reminder loop", () => {
  it("accepts canonical reasons and 1/2/3 aliases while rejecting invalid or premature calls", () => {
    expect(resolveTurnEndReason("1")).toBe("exhaustive_no_findings");
    expect(resolveTurnEndReason(2)).toBe("exhaustive_all_found");
    expect(resolveTurnEndReason(" ONLY_HUMAN_BLOCKERS ")).toBe("only_human_blockers");
    expect(resolveTurnEndReason("done")).toBeUndefined();

    expect(evaluateTurnEndCall({ name: "turn.end", args: { reason: "1", summary: "clean" } }, [])).toMatchObject({
      ok: true,
      reason: "exhaustive_no_findings",
      summary: "clean",
    });
    expect(evaluateTurnEndCall({ name: "turn.end", args: { reason: "2" } }, ["notif-1"]).ok).toBe(false);
    expect(evaluateTurnEndCall({ name: "turn.end", args: { reason: "nope" } }, []).ok).toBe(false);
  });

  it("gates turn.end strictly to active hacker agent-mode security turns", () => {
    const base = {
      identity: "hacker" as const,
      isPlanMode: false,
      mode: "agent" as const,
      informationalQuery: false,
      idleOrSocialPrompt: false,
      narrowNmapOperation: false,
      pentestLikeTurn: true,
      pentestSession: false,
      messages: [] as ChatMessage[],
    };
    expect(requiresHackerTurnEnd(base)).toBe(true);
    expect(requiresHackerTurnEnd({ ...base, identity: "developer" })).toBe(false);
    expect(requiresHackerTurnEnd({ ...base, isPlanMode: true })).toBe(false);
    expect(requiresHackerTurnEnd({ ...base, mode: "ask" })).toBe(false);
    expect(requiresHackerTurnEnd({ ...base, informationalQuery: true })).toBe(false);
    expect(requiresHackerTurnEnd({ ...base, idleOrSocialPrompt: true })).toBe(false);
    expect(requiresHackerTurnEnd({ ...base, narrowNmapOperation: true })).toBe(false);
    expect(requiresHackerTurnEnd({
      ...base,
      pentestLikeTurn: false,
      messages: [{ role: "system", content: `Session memory from compacted earlier turns:\n\n## Active goal\nKeep going.\n\n${supermanBlock}` }],
    })).toBe(true);
  });

  it("sends the 3-option reminder up to TURN_END_MAX_REMINDERS times then stops partial", () => {
    const messages: ChatMessage[] = [];
    const onTurnEndReminder = vi.fn();
    const commitAssistantRetry = vi.fn();
    const ports = {
      messages,
      provider: "openai" as const,
      model: "gpt-test",
      toolsAttached: true,
      notify: vi.fn(),
      commitAssistantRetry,
      recoveryUserMessage: (content: string): ChatMessage => ({ role: "user", internal: true, content }),
      unreadResponderIds: () => [],
    };
    const cont = handleModelOnlyRound(ports, {
      assistantVisible: "Checkpoint so far.",
      consecutiveModelOnlyRounds: 1,
      plan: undefined,
      requireTurnEnd: true,
      turnEndReminders: 0,
      onTurnEndReminder,
    });
    expect(cont).toEqual({ kind: "continue-round" });
    expect(onTurnEndReminder).toHaveBeenCalledTimes(1);
    expect(commitAssistantRetry).toHaveBeenCalledWith("Checkpoint so far.");
    expect(messages[0]?.content).toBe(TURN_END_REMINDER_TEXT);

    const stop = handleModelOnlyRound(ports, {
      assistantVisible: "Still stopping.",
      consecutiveModelOnlyRounds: 4,
      plan: undefined,
      requireTurnEnd: true,
      turnEndReminders: TURN_END_MAX_REMINDERS,
      onTurnEndReminder,
    });
    expect(stop.kind).toBe("stop");
  });
});

describe("hidden untruncated main superman skill inside compacted memory", () => {
  const longHistory: ChatMessage[] = [
    { role: "system", content: "stable hacker prompt" },
    { role: "user", content: "Test https://example.com" },
    { role: "assistant", content: "Mapping endpoints. ".repeat(260) },
    { role: "user", content: "Continue testing." },
    { role: "assistant", content: "Checking auth flows." },
  ];

  it("embeds full untruncated SKILL.md inside compacted memory and hides it from all display/search paths", async () => {
    const result = await compactMessagesWithSummary(longHistory, async () => "## Active goal\nTest example.com\n\n## Current state and next steps\n1. Check auth.", {
      budgetTokens: 0,
      identity: "hacker",
      supermanSkillBlock: supermanBlock,
    });
    const memory = result.messages.find(isCompactionMemoryMessage)!;
    expect(hasHiddenSupermanSection(memory.content)).toBe(true);
    expect(memory.content).toContain(supermanBody);
    expect(hasSupermanInMemory(result.messages)).toBe(true);
    expect(hasLoadedSupermanSkill(result.messages)).toBe(true);

    const visibleSummary = compactionSummaryText(memory.content);
    expect(visibleSummary).toContain("## Active goal");
    expect(visibleSummary).not.toContain("Full untruncated body");
    expect(visibleSummary).not.toContain("hidden-superman-skill");
    expect(displayCompactSummary(memory.content)).not.toContain("Full untruncated body");
    expect(stripHiddenSupermanSection(memory.content)).not.toContain("## Mandate");
    expect(stripHiddenSupermanSection(memory.content)).not.toContain("## Closing");

    const item: CompactedItem = {
      id: "cmp-1", sequence: 1, turnId: undefined, timestamp: 0,
      kind: "compacted", summary: memory.content, beforeTokens: 1000, afterTokens: 500,
    };
    expect(itemSearchText(item)).not.toContain("Full untruncated body");
    expect(shouldApplyAutoCompact({
      summarized: true,
      summaryBody: `Session memory from compacted earlier turns:\n\n${supermanBlock}`,
      beforeTokens: 25_000,
      afterTokens: 10_000,
      afterMessages: result.messages,
    })).toBe(false);
  });

  it("strips prior hidden superman block before re-summarizing so repeated compactions never duplicate", async () => {
    const first = await compactMessagesWithSummary(longHistory, async () => "## Active goal\nTest example.com", {
      budgetTokens: 0,
      identity: "hacker",
      supermanSkillBlock: supermanBlock,
    });
    const secondHistory: ChatMessage[] = [
      ...first.messages,
      { role: "user", content: "Keep testing." },
      { role: "assistant", content: "Testing API routes. ".repeat(200) },
    ];
    let seenPrompt = "";
    const second = await compactMessagesWithSummary(secondHistory, async (prompt) => {
      seenPrompt = prompt;
      return "## Active goal\nTest API routes.";
    }, {
      budgetTokens: 0,
      identity: "hacker",
      supermanSkillBlock: supermanBlock,
    });
    expect(seenPrompt).not.toContain("Full untruncated body");
    const memory = second.messages.find(isCompactionMemoryMessage)!;
    expect(memory.content.match(/clai:hidden-superman-skill:start/g)).toHaveLength(1);
    expect(memory.content).toContain(supermanBody);
  });

  it("does not duplicate when ACTIVE SKILLS holds superman and keeps hidden copy in developer exclusion", () => {
    const inProgressWithActive: ChatMessage[] = [
      ...longHistory,
      { role: "system", content: `${ACTIVE_SKILLS_PREFIX}\n\n--- skill: clai-superman-skill (/x/SKILL.md) ---\nFull body.` },
      { role: "user", content: "Now test the API." },
    ];
    const withActive = compactMessages(inProgressWithActive, {
      budgetTokens: 0, identity: "hacker", supermanSkillBlock: supermanBlock,
    });
    const memory = withActive.find(isCompactionMemoryMessage)!;
    expect(hasHiddenSupermanSection(memory.content)).toBe(false);

    const dev = compactMessages(longHistory, {
      budgetTokens: 0, identity: "developer", supermanSkillBlock: supermanBlock,
    });
    expect(hasHiddenSupermanSection(dev.find(isCompactionMemoryMessage)!.content)).toBe(false);
  });

  it("backfills hidden superman inside compacted memory on resume", () => {
    const memory: ChatMessage = { role: "system", content: "Session memory from compacted earlier turns:\n\n## Active goal\nContinue audit." };
    const { messages } = composeTurnMessages({
      prompt: "Continue", displayPrompt: undefined, images: undefined,
      history: [memory], mode: "agent", identity: "hacker",
      systemSections: [], selectedSkillNames: [], nativeToolsActive: true,
      inputTokenBudget: undefined, stableSystemContent: () => "stable",
      instructionsBlock: undefined, skillsBlock: undefined,
      supermanSkillBlock: supermanBlock, plan: undefined, planApproved: false,
    });
    const updated = messages.find(isCompactionMemoryMessage)!;
    expect(hasHiddenSupermanSection(updated.content)).toBe(true);
    expect(updated.content).toContain(supermanBody);
  });
});

describe("140k security reminder hardening", () => {
  it("fires on active hacker pentest turns even before skill.load and drops ignore escape hatches", () => {
    const text = securityWorkflowReminderText(1);
    expect(text).toContain("Recon to saturation FIRST");
    expect(text).toContain("surface type and ALL possible vulnerability classes");
    expect(text).toContain("fs.read the FULL relevant/related clai-superman-skill/references/*.md resources FIRST");
    expect(text).toContain("fs.read those full active-surface references again");
    expect(text).toContain("ignore items already done or not applicable here");
    expect(text).not.toContain("rg -l -i");

    const messages: ChatMessage[] = [{ role: "user", content: "pentest https://target.test" }];
    const session = createSessionPolicy("sec-rem-pentest", "hacker");
    const result = maybeAppendSecurityReminder({
      messages,
      session,
      isPlanMode: false,
      mode: "agent",
      identity: "hacker",
      pentestActive: true,
      idleOrSocialPrompt: false,
      estimateTokens: () => 145_000,
    });
    expect(result).toEqual({ reminded: true, bucket: 1 });
    expect(messages.at(-1)?.role).toBe("user");
    expect(messages.at(-1)?.content).toBe(text);
  });
});

describe("MCP continuity across Selection: off and compaction", () => {
  it("persists used MCP servers and tools for both identities even after Selection: off", async () => {
    const history: ChatMessage[] = [
      { role: "system", content: "stable" },
      { role: "user", content: "Sign up and inspect traffic." },
      { role: "assistant", content: "", toolCalls: [{ id: "e1", name: "mcp.enable", args: { servers: ["caido", "gmail"] } }] },
      { role: "tool", toolCallId: "e1", name: "mcp.enable", ok: true, content: "Tool mcp.enable result (exit=0, ok=true):\nenabled" },
      { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "mcp.call", args: { name: "mcp.caido.list_requests", arguments: {} } }] },
      { role: "tool", toolCallId: "c1", name: "mcp.call", ok: true, mcpTools: ["mcp.caido.list_requests"], content: "Tool mcp.call result (exit=0, ok=true):\nok" },
      { role: "system", content: `${MCP_CONTEXT_PREFIX}\nSelection: off` },
      { role: "assistant", content: "Working notes. ".repeat(260) },
      { role: "user", content: "Continue." },
      { role: "assistant", content: "Ready." },
    ];
    expect(usedMcpHistory(history)).toEqual({
      servers: ["caido", "gmail"],
      tools: ["mcp.caido.list_requests"],
    });
    expect(compactedMcpTools(history)).toEqual({
      mcpTools: ["mcp.caido.list_requests"],
      mcpServers: ["caido", "gmail"],
    });
    const rendered = renderMcpContinuity(usedMcpHistory(history));
    expect(rendered).toContain("Servers: caido, gmail");
    expect(rendered).toContain("Tools: mcp.caido.list_requests");

    for (const identity of ["developer", "hacker"] as const) {
      const result = await compactMessagesWithSummary(history, async () => "## Active goal\nKeep going.", {
        budgetTokens: 0,
        identity,
      });
      const memory = result.messages.find(isCompactionMemoryMessage)!;
      expect(memory.compaction?.mcpServers).toEqual(["caido", "gmail"]);
      expect(memory.compaction?.mcpTools).toContain("mcp.caido.list_requests");
      expect(memory.content).toContain("## Previously used MCP tools");
      expect(memory.content).toContain("caido, gmail");
    }
  });
});

describe("security tool availability probe", () => {
  it("reports installed tools and substitutes for missing ones from local PATH", () => {
    const rendered = renderSecurityToolsBlock(new Set(["subfinder", "ffuf", "nmap"]));
    expect(rendered).toContain("Installed: subfinder, nmap, ffuf.");
    expect(rendered).toContain("amass (use subfinder)");
    expect(rendered).toContain("feroxbuster (use ffuf)");
    expect(rendered).toContain("Check mcp.list");

    const dir = mkdtempSync(join(tmpdir(), "clai-sectools-"));
    try {
      const bin = join(dir, "nuclei");
      writeFileSync(bin, "#!/bin/sh\n");
      chmodSync(bin, 0o755);
      resetSecurityToolsCache();
      expect(localSecurityToolsBlock(dir)).toContain("Installed: nuclei.");
    } finally {
      resetSecurityToolsCache();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
