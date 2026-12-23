import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "../src/types.js";
import {
  AUTO_COMPACT_HEADROOM_TOKENS,
  autoCompactHeadroomTokens,
  autoCompactTriggerTokens,
  resolveRequestBudget,
} from "../src/agent/request-budget.js";
import {
  resolveEffectiveContextLimit,
} from "../src/agent/request-accounting.js";
import {
  ADAPTIVE_MAX_TOKENS_LIGHT,
  ADAPTIVE_MAX_TOKENS_TOOL_STEP,
  DEFAULT_FS_PASSTHROUGH_CAP_CHARS,
  LEGACY_MAX_TOKENS,
  MAX_STEP_COMPLETION_TOKENS,
  REASONING_STEP_MAX_TOKENS,
  dedupeToolContextOutput,
  freeTierGuardNotices,
  getReliabilityPolicy,
  restoreToolResultReferences,
  outputBudgetWasExhausted,
  resolveStepMaxTokens,
} from "../src/agent/reliability-policy.js";

afterEach(() => {
  delete process.env.CLAI_FS_PASSTHROUGH_CHARS;
  delete process.env.CLAI_ADAPTIVE_MAX_TOKENS;
  delete process.env.CLAI_FREE_TIER_GUARD;
  delete process.env.CLAI_TOOL_RESULT_DEDUP;
  delete process.env.CLAI_SLIM_NATIVE_PROMPT;
});

describe("reliability policy (E1–E6)", () => {
  it("E1: model/default windows retain their ratio and safe headroom", () => {
    expect(autoCompactTriggerTokens()).toBe(175_000);
    expect(
      autoCompactTriggerTokens({
        provider: "modal",
        model: "moonshotai/Kimi-K3",
      }),
    ).toBe(700_000);
    expect(
      autoCompactTriggerTokens({
        provider: "nvidia",
        model: "openai/gpt-oss-20b",
      }),
    ).toBe(128_000 - 24_576 - 2_048 - AUTO_COMPACT_HEADROOM_TOKENS);
    expect(
      autoCompactTriggerTokens({
        provider: "anthropic",
        model: "claude-sonnet-4",
      }),
    ).toBe(140_000);
  });

  it("E1: trigger never exceeds the effective safe dispatch limit (no dead zone)", () => {
    for (const [provider, model] of [
      ["anthropic", "claude-sonnet-4"],
      ["openai", "gpt-4o"],
      ["openai", "gpt-5"],
      ["nvidia", "openai/gpt-oss-20b"],
      ["modal", "moonshotai/Kimi-K3"],
      ["tokenrouter", "minimax-m3"],
    ] as const) {
      const trigger = autoCompactTriggerTokens({ provider, model });
      const safe = resolveEffectiveContextLimit({ provider, model })
        .effectiveSafeTokens!;
      expect(trigger).toBeLessThanOrEqual(safe);
      expect(safe - trigger).toBeGreaterThanOrEqual(
        Math.min(AUTO_COMPACT_HEADROOM_TOKENS, Math.floor(safe * 0.25)),
      );
      expect(trigger).toBeGreaterThan(0);
    }
    for (const customLimit of [20_000, 25_000, 30_000, 100_000, 200_000, 253_000, 1_000_000]) {
      const trigger = autoCompactTriggerTokens({
        provider: "tokenrouter",
        model: "custom-model",
        contextLimitTokens: customLimit,
      });
      const safe = resolveEffectiveContextLimit({
        provider: "tokenrouter",
        model: "custom-model",
        contextLimitTokens: customLimit,
      }).effectiveSafeTokens!;
      const modelSafe =
        customLimit -
        Math.min(24_576, Math.floor(customLimit * 0.25)) -
        2_048;
      const expected = Math.min(
        Math.floor(customLimit * 0.8),
        modelSafe - autoCompactHeadroomTokens(modelSafe),
      );
      expect(trigger).toBe(expected);
      expect(trigger).toBeLessThanOrEqual(safe);
    }
  });

  it("E1: session overrides use 80% while retaining model headroom", () => {
    expect(
      autoCompactTriggerTokens({
        provider: "tokenrouter",
        model: "custom-1m",
        contextLimitTokens: 1_000_000,
      }),
    ).toBe(800_000);
    expect(
      resolveRequestBudget({
        provider: "tokenrouter",
        model: "custom-253k",
        contextLimitTokens: 253_000,
      }),
    ).toMatchObject({
      configured: 202_400,
      effectiveTrigger: 202_400,
      clampedByModel: false,
    });
  });

  it("E2: fs passthrough default is tiered 64k not 400k", () => {
    expect(getReliabilityPolicy().fsPassthroughCapChars).toBe(
      DEFAULT_FS_PASSTHROUGH_CAP_CHARS,
    );
    process.env.CLAI_FS_PASSTHROUGH_CHARS = "12000";
    expect(getReliabilityPolicy().fsPassthroughCapChars).toBe(12_000);
  });

  it("E3: adaptive maxTokens keeps write headroom; can restore legacy 32k", () => {
    expect(
      resolveStepMaxTokens({
        nativeToolsActive: true,
        toolsAttached: true,
      }),
    ).toBe(ADAPTIVE_MAX_TOKENS_TOOL_STEP);
    expect(
      resolveStepMaxTokens({
        nativeToolsActive: false,
        toolsAttached: false,
      }),
    ).toBe(ADAPTIVE_MAX_TOKENS_LIGHT);

    process.env.CLAI_ADAPTIVE_MAX_TOKENS = "0";
    expect(
      resolveStepMaxTokens({
        nativeToolsActive: true,
        toolsAttached: true,
        policy: getReliabilityPolicy(),
      }),
    ).toBe(LEGACY_MAX_TOKENS);
  });

  it("E3: thinking-enabled steps keep the legacy 32k budget so reasoning cannot starve the answer", () => {
    expect(
      resolveStepMaxTokens({
        nativeToolsActive: true,
        toolsAttached: true,
        thinkingEnabled: true,
      }),
    ).toBe(LEGACY_MAX_TOKENS);
    expect(
      resolveStepMaxTokens({
        nativeToolsActive: false,
        toolsAttached: false,
        thinkingEnabled: true,
      }),
    ).toBe(LEGACY_MAX_TOKENS);
    expect(
      resolveStepMaxTokens({
        nativeToolsActive: true,
        toolsAttached: true,
        thinkingEnabled: true,
        recoveryNudge: true,
      }),
    ).toBeLessThan(LEGACY_MAX_TOKENS);
    expect(
      resolveStepMaxTokens({
        nativeToolsActive: true,
        toolsAttached: true,
        thinkingEnabled: true,
        truncationDepth: 1,
      }),
    ).toBe(MAX_STEP_COMPLETION_TOKENS);
  });

  it("E3: thinking steps use the known route output limit up to 128k and keep 32k when it is unknown", () => {
    const step = { nativeToolsActive: true, toolsAttached: true, thinkingEnabled: true };
    expect(resolveStepMaxTokens(step)).toBe(LEGACY_MAX_TOKENS);
    expect(resolveStepMaxTokens({ ...step, outputTokenLimit: 384_000 })).toBe(REASONING_STEP_MAX_TOKENS);
    expect(resolveStepMaxTokens({ ...step, outputTokenLimit: 64_000 })).toBe(64_000);
    expect(resolveStepMaxTokens({ ...step, outputTokenLimit: 16_384 })).toBe(16_384);
    expect(resolveStepMaxTokens({ ...step, outputTokenLimit: 384_000, recoveryNudge: true }))
      .toBeLessThan(LEGACY_MAX_TOKENS);
    expect(
      resolveStepMaxTokens({ nativeToolsActive: true, toolsAttached: true, outputTokenLimit: 384_000 }),
    ).toBe(ADAPTIVE_MAX_TOKENS_TOOL_STEP);
  });

  it("E3: a continuation doubles the step budget within the route limit", () => {
    const step = { nativeToolsActive: true, toolsAttached: true, thinkingEnabled: true, truncationDepth: 1 };
    expect(resolveStepMaxTokens({ ...step, outputTokenLimit: 384_000, minimumTokens: 262_144 }))
      .toBe(262_144);
    expect(resolveStepMaxTokens({ ...step, outputTokenLimit: 100_000, minimumTokens: 200_000 }))
      .toBe(100_000);
    expect(resolveStepMaxTokens({ ...step, minimumTokens: 65_536 })).toBe(MAX_STEP_COMPLETION_TOKENS);
  });

  it("E3: clamps continuation budgets to the route ceiling without shrinking their floor", () => {
    expect(
      resolveStepMaxTokens({
        nativeToolsActive: false,
        toolsAttached: false,
        recoveryNudge: true,
        truncationDepth: 1,
        minimumTokens: 32_768,
        outputTokenLimit: 20_000,
      }),
    ).toBe(20_000);
    expect(
      resolveStepMaxTokens({
        nativeToolsActive: false,
        toolsAttached: false,
        recoveryNudge: true,
        truncationDepth: 1,
        minimumTokens: 32_768,
      }),
    ).toBe(32_768);
  });

  it("E3: recognizes provider max-token finish reasons and exact usage exhaustion", () => {
    for (const finishReason of [
      "length",
      "MAX_TOKENS",
      "max_tokens",
      "max-output-tokens",
    ]) {
      expect(
        outputBudgetWasExhausted({
          finishReason,
          requestedMaxTokens: 8_000,
        }),
      ).toBe(true);
    }
    expect(
      outputBudgetWasExhausted({
        completionTokens: 7_950,
        requestedMaxTokens: 8_000,
      }),
    ).toBe(true);
    expect(
      outputBudgetWasExhausted({
        finishReason: "stop",
        completionTokens: 7_000,
        requestedMaxTokens: 8_000,
      }),
    ).toBe(false);
  });

  it("E4: no large-context notice exists; failure notices still fire", () => {
    expect(
      freeTierGuardNotices({
        provider: "bynara",
        consecutiveFailures: 0,
      }),
    ).toEqual([]);

    const fails = freeTierGuardNotices({
      provider: "bynara",
      consecutiveFailures: 2,
    });
    expect(fails.some((n) => /failed/i.test(n))).toBe(true);

    // Paid providers: no free-tier spam.
    expect(
      freeTierGuardNotices({
        provider: "openai",
        consecutiveFailures: 5,
      }),
    ).toEqual([]);

    process.env.CLAI_FREE_TIER_GUARD = "0";
    expect(
      freeTierGuardNotices({
        provider: "bynara",
        consecutiveFailures: 5,
        policy: getReliabilityPolicy(),
      }),
    ).toEqual([]);
  });

  it("dedupes the second, third and fourth identical bodies while an exact source remains", () => {
    const messages: ChatMessage[] = [];
    const content = "x".repeat(500) + "\nunique-tail";
    const header = "Tool shell.exec result (exit=0, ok=true):\n";
    const input = { content, header, toolName: "shell.exec", args: { command: "npm run build" }, seenHashes: new Map(), messages };
    for (let index = 0; index < 4; index++) {
      const result = dedupeToolContextOutput(input);
      expect(result.evidence?.reference === true).toBe(index > 0);
      if (index > 0) expect(result.content).not.toContain("unique-tail");
      messages.push({ role: "tool", content: header + result.content, toolResultEvidence: result.evidence });
    }
    messages.shift();
    expect(dedupeToolContextOutput(input).content).toBe(content);
    restoreToolResultReferences([{ role: "tool", content: header + content, toolResultEvidence: { key: messages[0]!.toolResultEvidence!.key } }], messages);
    expect(messages[0]!.content).toBe(header + content);
    expect(messages[0]!.toolResultEvidence?.reference).toBeUndefined();
  });

  it("does not point to another command or workspace with the same body", () => {
    const content = "same output ".repeat(100);
    const header = "Tool shell.exec result (exit=0, ok=true):\n";
    const messages: ChatMessage[] = [];
    const input = { content, header, toolName: "shell.exec", args: { command: "npm test" }, sourceScope: "/one", seenHashes: new Map(), messages };
    const first = dedupeToolContextOutput(input);
    messages.push({ role: "tool", content: header + content, toolResultEvidence: first.evidence });
    expect(dedupeToolContextOutput({ ...input, args: { command: "npm run build" } }).content).toBe(content);
    expect(dedupeToolContextOutput({ ...input, sourceScope: "/two" }).content).toBe(content);
    expect(dedupeToolContextOutput(input).evidence?.reference).toBe(true);
  });

  it("does not pointer-collapse tiny results or when deduplication is disabled", () => {
    const header = "Tool fs.read result (exit=0, ok=true):\n";
    const messages: ChatMessage[] = [];
    const input = { content: "y".repeat(800), header, toolName: "fs.read", args: { path: "main.ts" }, seenHashes: new Map(), messages };
    expect(dedupeToolContextOutput({ ...input, content: "ok" })).toEqual({ content: "ok" });
    const source = dedupeToolContextOutput(input);
    messages.push({ role: "tool", content: header + source.content, toolResultEvidence: source.evidence });
    process.env.CLAI_TOOL_RESULT_DEDUP = "0";
    expect(dedupeToolContextOutput(input)).toEqual({ content: input.content });
  });
});
