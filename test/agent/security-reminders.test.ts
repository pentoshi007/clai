import { afterEach, describe, expect, it, vi } from "vitest";
import { createSessionPolicy } from "../../src/agent/session-policy.js";
import { compactMessagesWithSummary } from "../../src/agent/context-manager.js";
import { createCompactionCoordinator } from "../../src/agent/turn/compaction-coordinator.js";
import {
  hasLoadedSupermanSkill,
  isSecurityWorkflowReminderMessage,
  lastSecurityReminderBucket,
  maybeAppendSecurityReminder,
  resetSecurityReminderState,
  SECURITY_REMINDER_TOAST,
  SECURITY_REMINDER_TOKEN_INTERVAL,
  securityReminderBucket,
  securityWorkflowReminderText,
} from "../../src/agent/security-reminders.js";
import { estimateMessageTokens } from "../../src/agent/request-accounting.js";
import { ACTIVE_SKILLS_PREFIX } from "../../src/skills/catalog.js";
import { COMPACTION_MEMORY_PREFIX } from "../../src/agent/compaction/memory-sections.js";
import { runAgentTurn } from "../../src/agent/runner.js";
import { updateConfig } from "../../src/store/config.js";
import { setProviderSecret } from "../../src/store/keys.js";
import type { ChatMessage } from "../../src/types.js";

vi.mock("../../src/commands/providers.js", async (importActual) => ({
  ...(await importActual<typeof import("../../src/commands/providers.js")>()),
  ensureProviderConfigured: async () => undefined,
}));

const SUPERMAN_FILE = "/tmp/skills/clai-superman-skill/SKILL.md";

function supermanLoadMessages(): ChatMessage[] {
  return [
    { role: "user", content: "audit example.test" },
    {
      role: "assistant",
      content: "",
      toolCalls: [{ id: "tc-1", name: "skill.load", args: { name: "clai-superman-skill" } }],
    },
    {
      role: "tool",
      toolCallId: "tc-1",
      name: "skill.load",
      ok: true,
      content: `Tool skill.load result (exit=0, ok=true):\nskill: clai-superman-skill [bundled]\nfile: ${SUPERMAN_FILE}\n\n---\n\n# clai Superman\nFull body.`,
    },
  ];
}

function makeInput(overrides: Partial<Parameters<typeof maybeAppendSecurityReminder>[0]> = {}) {
  const session = createSessionPolicy("sec-rem-test");
  return {
    messages: supermanLoadMessages(),
    session,
    isPlanMode: false,
    mode: "agent" as const,
    idleOrSocialPrompt: false,
    estimateTokens: () => 145_000,
    ...overrides,
  };
}

function sse(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function streamResponse(frames: readonly string[]): Response {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const frame of frames) controller.enqueue(encoder.encode(frame));
        controller.close();
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("securityReminderBucket", () => {
  it("buckets context fill at 140k multiples and handles invalid values", () => {
    expect(SECURITY_REMINDER_TOKEN_INTERVAL).toBe(140_000);
    expect(securityReminderBucket(Number.NaN)).toBe(0);
    expect(securityReminderBucket(-1)).toBe(0);
    expect(securityReminderBucket(Number.POSITIVE_INFINITY)).toBe(0);
    expect(securityReminderBucket(0)).toBe(0);
    expect(securityReminderBucket(35_000)).toBe(0);
    expect(securityReminderBucket(139_999)).toBe(0);
    expect(securityReminderBucket(140_000)).toBe(1);
    expect(securityReminderBucket(279_999)).toBe(1);
    expect(securityReminderBucket(280_000)).toBe(2);
    expect(securityReminderBucket(420_000)).toBe(3);
  });
});

describe("hasLoadedSupermanSkill", () => {
  it("detects superman skill across skill.load, full fs.read, active block, and compaction metadata", () => {
    expect(hasLoadedSupermanSkill(supermanLoadMessages())).toBe(true);
    expect(
      hasLoadedSupermanSkill([
        {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "r1", name: "fs.read", args: { path: SUPERMAN_FILE } }],
        },
        { role: "tool", toolCallId: "r1", name: "fs.read", ok: true, content: "# clai Superman" },
      ]),
    ).toBe(true);
    expect(
      hasLoadedSupermanSkill([
        {
          role: "system",
          content: `${ACTIVE_SKILLS_PREFIX}\n\n--- skill: clai-superman-skill (${SUPERMAN_FILE}) ---\n# clai Superman`,
        },
      ]),
    ).toBe(true);
    expect(
      hasLoadedSupermanSkill([
        {
          role: "system",
          content: `${COMPACTION_MEMORY_PREFIX}\nSummary`,
          compaction: {
            recentUserPrompts: [],
            skills: [{ name: "clai-superman-skill", file: SUPERMAN_FILE, resources: [] }],
          },
        },
      ]),
    ).toBe(true);
  });

  it("ignores non-superman skills, catalog mentions, failed loads, and partial reads", () => {
    expect(hasLoadedSupermanSkill([{ role: "system", content: "AVAILABLE SKILLS\n- clai-superman-skill [bundled]" }])).toBe(false);
    expect(
      hasLoadedSupermanSkill([
        {
          role: "tool",
          name: "skill.load",
          ok: true,
          content: "Tool skill.load result (exit=0, ok=true):\nskill: openai-docs [user]\nfile: /tmp/openai-docs/SKILL.md\n\n---\n\ndocs",
        },
      ]),
    ).toBe(false);
    expect(
      hasLoadedSupermanSkill([
        {
          role: "tool",
          name: "skill.load",
          ok: false,
          content: "Tool skill.load result (exit=1, ok=false):\nskill: clai-superman-skill [bundled]\nfile: /tmp/clai-superman-skill/SKILL.md",
        },
      ]),
    ).toBe(false);
    expect(
      hasLoadedSupermanSkill([
        {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "p1", name: "fs.read", args: { path: SUPERMAN_FILE, offset: 1, limit: 20 } }],
        },
        { role: "tool", toolCallId: "p1", name: "fs.read", ok: true, content: "# hasMore=true" },
      ]),
    ).toBe(false);
  });

  it("keeps detecting clai-superman-skill even after 12 other skills are loaded", () => {
    const messages = supermanLoadMessages();
    for (let i = 0; i < 13; i += 1) {
      const name = `extra-skill-${i}`;
      messages.push(
        {
          role: "assistant",
          content: "",
          toolCalls: [{ id: `extra-${i}`, name: "skill.load", args: { name } }],
        },
        {
          role: "tool",
          toolCallId: `extra-${i}`,
          name: "skill.load",
          ok: true,
          content: `Tool skill.load result (exit=0, ok=true):\nskill: ${name} [user]\nfile: /tmp/skills/${name}/SKILL.md\n\n---\n\nBody.`,
        },
      );
    }
    expect(hasLoadedSupermanSkill(messages)).toBe(true);
  });
});

describe("maybeAppendSecurityReminder", () => {
  it("appends concise guidance at 140k, 280k, and 420k without mutating earlier messages", () => {
    let tokens = 139_999;
    const input = makeInput({ estimateTokens: () => tokens });
    const initialCount = input.messages.length;

    expect(maybeAppendSecurityReminder(input)).toEqual({ reminded: false });
    expect(input.messages).toHaveLength(initialCount);

    tokens = 140_000;
    expect(maybeAppendSecurityReminder(input)).toEqual({ reminded: true, bucket: 1 });
    expect(input.messages).toHaveLength(initialCount + 1);
    const first = input.messages.at(-1)!;
    expect(first.role).toBe("user");
    expect(first.internal).toBe(true);
    expect(first.content).toContain("[security workflow reminder · 140k context]");
    expect(first.content).toMatch(/recon to saturation/i);
    expect(first.content).toMatch(/every in-scope target\/surface/i);
    expect(first.content).toMatch(/references\/\*\.md/i);
    expect(first.content).toMatch(/mid-testing/i);
    expect(first.content).toMatch(/already done or not applicable/i);
    expect(first.content).toMatch(/not a context limit/i);
    expect(first.content).toMatch(/full relevant\/related/i);
    expect(first.content).toMatch(/frontier\/dead-ends\/capabilities/i);
    expect(first.content).toMatch(/active-surface references again/i);
    expect(first.content).toMatch(/real company impact/i);
    expect(first.content).toMatch(/pay: bug bounty only/i);
    expect(first.content).not.toContain("rg -l -i");
    expect(estimateMessageTokens(first)).toBeLessThan(320);

    tokens = 145_000;
    expect(maybeAppendSecurityReminder(input)).toEqual({ reminded: false });
    tokens = 139_000;
    expect(maybeAppendSecurityReminder(input)).toEqual({ reminded: false });
    tokens = 141_000;
    expect(maybeAppendSecurityReminder(input)).toEqual({ reminded: false });

    tokens = 280_000;
    expect(maybeAppendSecurityReminder(input)).toEqual({ reminded: true, bucket: 2 });
    expect(input.messages.at(-1)?.content).toContain("[security workflow reminder · 280k context]");

    tokens = 420_000;
    expect(maybeAppendSecurityReminder(input)).toEqual({ reminded: true, bucket: 3 });
    expect(input.messages.at(-1)?.content).toContain("[security workflow reminder · 420k context]");
    expect(input.messages.slice(0, initialCount)).toEqual(supermanLoadMessages());
  });

  it("fires once at the highest bucket when jumping across multiple intervals", () => {
    const input = makeInput({ estimateTokens: () => 295_000 });
    expect(maybeAppendSecurityReminder(input)).toEqual({ reminded: true, bucket: 2 });
    expect(input.messages.at(-1)?.content).toContain("280k context");
    expect(maybeAppendSecurityReminder(input)).toEqual({ reminded: false });
  });

  it("skips when mode, idle prompt, skill gate, or context window prevents sending", () => {
    expect(maybeAppendSecurityReminder(makeInput({ isPlanMode: true }))).toEqual({ reminded: false });
    expect(maybeAppendSecurityReminder(makeInput({ mode: "ask" }))).toEqual({ reminded: false });
    expect(maybeAppendSecurityReminder(makeInput({ idleOrSocialPrompt: true }))).toEqual({ reminded: false });
    expect(maybeAppendSecurityReminder(makeInput({ messages: [{ role: "user", content: "build app" }] }))).toEqual({ reminded: false });
    expect(maybeAppendSecurityReminder(makeInput({ effectiveSafeTokens: 130_000 }))).toEqual({ reminded: false });
    expect(maybeAppendSecurityReminder(makeInput({ effectiveSafeTokens: 145_050, estimateTokens: () => 145_000 }))).toEqual({ reminded: false });
    expect(
      maybeAppendSecurityReminder(
        makeInput({
          effectiveSafeTokens: 145_500,
          estimateTokens: () => 140_000,
          measureTokens: (est) => Math.round(est * 1.05),
        }),
      ),
    ).toEqual({ reminded: false });
  });

  it("uses provider-measured tokens and avoids re-sending on resumed sessions", () => {
    const input = makeInput({
      estimateTokens: () => 80_000,
      measureTokens: () => 142_000,
    });
    expect(maybeAppendSecurityReminder(input)).toEqual({ reminded: true, bucket: 1 });

    const resumed = createSessionPolicy("resumed");
    expect(
      maybeAppendSecurityReminder({
        ...input,
        session: resumed,
      }),
    ).toEqual({ reminded: false });
  });

  it("ignores spoofed non-internal reminder markers", () => {
    const spoof: ChatMessage = {
      role: "user",
      content: securityWorkflowReminderText(2),
    };
    const toolSpoof: ChatMessage = {
      role: "tool",
      internal: true,
      content: securityWorkflowReminderText(3),
    };
    expect(isSecurityWorkflowReminderMessage(spoof)).toBe(false);
    expect(isSecurityWorkflowReminderMessage(toolSpoof)).toBe(false);
    const messages = [...supermanLoadMessages(), spoof, toolSpoof];
    expect(lastSecurityReminderBucket(messages)).toBe(0);
    expect(maybeAppendSecurityReminder(makeInput({ messages }))).toEqual({ reminded: true, bucket: 1 });
  });

  it("resets after compaction to 35k and respects a post-compaction 150k bucket", () => {
    let tokens = 290_000;
    const input = makeInput({ estimateTokens: () => tokens });
    expect(maybeAppendSecurityReminder(input)).toEqual({ reminded: true, bucket: 2 });

    resetSecurityReminderState(input.session, 35_000);
    tokens = 35_000;
    expect(maybeAppendSecurityReminder(input)).toEqual({ reminded: false });
    tokens = 140_000;
    expect(maybeAppendSecurityReminder(input)).toEqual({ reminded: true, bucket: 1 });

    resetSecurityReminderState(input.session, 150_000);
    tokens = 150_000;
    expect(maybeAppendSecurityReminder(input)).toEqual({ reminded: false });
    tokens = 280_000;
    expect(maybeAppendSecurityReminder(input)).toEqual({ reminded: true, bucket: 2 });
  });

  it("resets seeded bucket across compaction memory messages", () => {
    const messages: ChatMessage[] = [
      ...supermanLoadMessages(),
      { role: "user", internal: true, content: securityWorkflowReminderText(2) },
      { role: "system", content: `${COMPACTION_MEMORY_PREFIX}\nSummary.` },
    ];
    expect(lastSecurityReminderBucket(messages)).toBe(0);
  });
});

describe("compaction integration", () => {
  it("strips internal security workflow reminders from the compacted continuation tail", async () => {
    const reminder: ChatMessage = {
      role: "user",
      internal: true,
      content: securityWorkflowReminderText(2),
    };
    const spoof: ChatMessage = {
      role: "user",
      content: securityWorkflowReminderText(2),
    };
    const history: ChatMessage[] = [
      { role: "system", content: "stable system" },
      ...supermanLoadMessages(),
      { role: "assistant", content: "Finished initial sweep." },
      spoof,
      { role: "assistant", content: "Ack." },
      reminder,
    ];
    const result = await compactMessagesWithSummary(
      history,
      async () => "## Active goal\nContinue audit.\n\n## Current state and next steps\nNext surface.",
      { budgetTokens: 0, keepRecent: 2 },
    );
    expect(result.summarized).toBe(true);
    expect(result.messages.some(isSecurityWorkflowReminderMessage)).toBe(false);
    expect(result.messages.some((message) => message.role === "user" && !message.internal && message.content === spoof.content)).toBe(true);
  });

  it("notifies onCompacted with post-compaction tokens when auto-compaction commits", async () => {
    const compactedTokens: number[] = [];
    const writeFailed = vi.fn();
    const messages: ChatMessage[] = [
      { role: "system", content: "stable system" },
      { role: "user", content: "start audit" },
      { role: "assistant", content: "done step 1 ".repeat(200) },
      { role: "user", content: "next" },
      { role: "assistant", content: "done step 2 ".repeat(200) },
      { role: "user", content: "continue" },
      { role: "assistant", content: "ok" },
    ];
    const coordinator = createCompactionCoordinator({
      messages,
      provider: () => "openai",
      model: () => "gpt-4o",
      dialect: () => "native",
      keepRecent: 2,
      contextLimitTokens: () => 200_000,
      estimateRequestTokens: (list) =>
        list.some((message) => message.compaction !== undefined) ? 35_000 : 190_000,
      selectTools: () => undefined,
      buildDurableEnvelope: async () => undefined,
      attempts: {
        isSuppressed: () => false,
        recordFailure: () => undefined,
        recordSuccess: () => undefined,
      },
      executionState: {},
      newCompactionId: () => "cmp-1",
      lastSuccessfulRequestSnapshot: () => undefined,
      clearSuccessfulRequestSnapshot: () => undefined,
      clearProviderMeasurement: () => undefined,
      summarize: async () => "## Active goal\nAudit.\n\n## Current state and next steps\nContinue.",
      loadPlan: async () => undefined,
      instructionsBlock: () => undefined,
      skillsBlock: () => undefined,
      planApproved: () => false,
      resetReadOnlyGuard: () => undefined,
      onCompacted: (afterTokens) => compactedTokens.push(afterTokens),
      refreshSessionState: () => undefined,
      setLastCompactionMsgCount: () => undefined,
      writeStarted: () => undefined,
      writeFailed,
      writeCompleted: () => undefined,
      notify: () => undefined,
      audit: () => undefined,
    });
    await coordinator("auto-token-budget", { bypassThreshold: true });
    expect(writeFailed).not.toHaveBeenCalled();
    expect(compactedTokens).toEqual([35_000]);
  });
});

describe("runAgentTurn integration and cache prefix stability", () => {
  it("appends the reminder only at the tail after clai-superman-skill load crosses 140k", async () => {
    updateConfig({ disableKeychain: true });
    await setProviderSecret("river", "rv_test_sec_reminder");
    const bodies: Array<Record<string, unknown>> = [];
    const notices: string[] = [];
    let callIndex = 0;

    vi.stubGlobal("fetch", async (url: unknown, init?: RequestInit) => {
      const targetUrl = String(url);
      if (!targetUrl.includes("/chat/completions")) {
        return Response.json({ data: [] });
      }
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      bodies.push(body);
      const usage = {
        prompt_tokens: callIndex === 0 ? 142_000 : 144_000,
        completion_tokens: 10,
        total_tokens: 142_010,
        prompt_tokens_details: { cached_tokens: 0 },
      };
      const step = callIndex;
      callIndex += 1;
      if (step === 0) {
        const tools = (body.tools as Array<{ function?: { name?: string }; name?: string }> | undefined) ?? [];
        const skillTool = tools.map((tool) => tool.function?.name ?? tool.name ?? "").find((name) => /^skill[._]load$/.test(name)) ?? "skill_load";
        return streamResponse([
          sse({
            id: "c1",
            object: "chat.completion.chunk",
            choices: [{
              index: 0,
              delta: {
                role: "assistant",
                content: "",
                tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: skillTool, arguments: JSON.stringify({ name: "clai-superman-skill" }) } }],
              },
              finish_reason: null,
            }],
          }),
          sse({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage }),
          "data: [DONE]\n\n",
        ]);
      }
      return streamResponse([
        sse({ id: "c2", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "Proceeding." }, finish_reason: null }] }),
        sse({ id: "c2", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage }),
        "data: [DONE]\n\n",
      ]);
    });

    const session = createSessionPolicy("sec-reminder-live", "hacker");
    await runAgentTurn("continue the authorized pentest", {
      provider: "river",
      model: "deepseek-ai/DeepSeek-V4.1-Flash-1017",
      contextLimitTokens: 1_000_000,
      session,
      identity: "hacker",
      toolCalling: "native",
      autoConfirm: true,
      maxSteps: 4,
      onEvent: (event) => {
        if (event.type === "notice") notices.push(event.text);
      },
    });

    expect(bodies).toHaveLength(2);
    const firstMessages = (bodies[0]!.messages as Array<Record<string, unknown>>).map((m) => JSON.stringify(m));
    const secondMessages = (bodies[1]!.messages as Array<Record<string, unknown>>).map((m) => JSON.stringify(m));
    expect(secondMessages.slice(0, firstMessages.length)).toEqual(firstMessages);
    expect(JSON.stringify(bodies[1]!.tools)).toBe(JSON.stringify(bodies[0]!.tools));
    const rawSecond = bodies[1]!.messages as Array<{ role: string; content: string }>;
    const toolMsg = rawSecond.find((m) => m.role === "tool");
    expect(toolMsg?.content).not.toContain("[security workflow reminder");
    expect(rawSecond.at(-1)?.role).toBe("user");
    expect(rawSecond.at(-1)?.content).toContain("[security workflow reminder · 140k context]");
    expect(notices).toContain(SECURITY_REMINDER_TOAST);
    expect(session.securityReminder?.lastBucket).toBe(1);
  }, 30_000);
});
