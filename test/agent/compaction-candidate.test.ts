import { describe, expect, it } from "vitest";
import type { ChatMessage } from "../../src/types.js";
import type { SessionPlan } from "../../src/store/plan.js";
import {
  ACTIVE_SKILLS_PREFIX,
  AGENT_INSTRUCTIONS_PREFIX,
} from "../../src/agent/injected-blocks.js";
import { PLAN_CONTEXT_PREFIX } from "../../src/agent/plan-tool.js";
import { prepareCompactionCandidateMessages, refreshCompactedSession } from "../../src/agent/turn/compaction-candidate.js";
import { upsertRequestContextMessage } from "../../src/llm/system-messages.js";

const plan: SessionPlan = {
  sessionId: "session-1",
  goal: "preserve candidate assembly",
  detail: "reinject live state",
  tasks: [],
  status: "active",
  kind: "build",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const baseMessages = (): ChatMessage[] => [
  { role: "system", content: "stable system prompt" },
  { role: "system", content: `${AGENT_INSTRUCTIONS_PREFIX}\nstale rules` },
  { role: "system", content: `${ACTIVE_SKILLS_PREFIX}\nstale skills` },
  { role: "system", content: `${PLAN_CONTEXT_PREFIX} stale plan` },
  { role: "system", content: "Session memory\n\nsummary" },
];

describe("compaction candidate preparation", () => {
  it("copies the result and replaces live blocks in instructions, skills, plan order", () => {
    const source = baseMessages();
    const candidate = prepareCompactionCandidateMessages({
      messages: source,
      agentInstructionsBlock: `${AGENT_INSTRUCTIONS_PREFIX}\ncurrent rules`,
      activeSkillsBlock: `${ACTIVE_SKILLS_PREFIX}\ncurrent skills`,
      livePlan: plan,
      planApproved: true,
    });

    expect(source).toEqual(baseMessages());
    expect(candidate).not.toBe(source);
    expect(candidate.some(message => message.content.includes("stale"))).toBe(false);
    expect(candidate.slice(-3).map((message) => message.content)).toEqual([
      `${AGENT_INSTRUCTIONS_PREFIX}\ncurrent rules`,
      `${ACTIVE_SKILLS_PREFIX}\ncurrent skills`,
      expect.stringMatching(/^ACTIVE PLAN for this session/),
    ]);
    expect(candidate.at(-1)?.content).toContain("user APPROVED this plan");
  });

  it("marks absent injected blocks cleared without changing stale plan context", () => {
    const candidate = prepareCompactionCandidateMessages({
      messages: baseMessages(),
      agentInstructionsBlock: undefined,
      activeSkillsBlock: undefined,
      livePlan: undefined,
      planApproved: false,
    });

    const latestLive = (prefix: string): boolean => {
      const latest = [...candidate]
        .reverse()
        .find((message) => message.content.startsWith(prefix));
      return latest !== undefined && !latest.content.endsWith("\n(cleared)");
    };
    expect(latestLive(AGENT_INSTRUCTIONS_PREFIX)).toBe(false);
    expect(latestLive(ACTIVE_SKILLS_PREFIX)).toBe(false);
    expect(latestLive(PLAN_CONTEXT_PREFIX)).toBe(true);
  });
});

it.each([true, false])("retains a single copy of the current scope whether session state is refreshed or suppressed (%s)", refresh => {
  const scope = "ENGAGEMENT SCOPE\nCurrent scope applies.";
  const standalone = `REQUEST CONTEXT\n${scope}`;
  const full = `REQUEST CONTEXT\nCurrent mode\n\n${scope}\n\nEnvironment`;
  const messages: ChatMessage[] = [{ role: "system", content: standalone }];
  const planBlock = { role: "system", content: "ACTIVE PLAN for this session" } as const;
  messages.push(planBlock);
  refreshCompactedSession(messages, () => {
    if (refresh) upsertRequestContextMessage(messages, full);
  });
  expect(messages).toEqual([{ role: "system", content: refresh ? full : standalone }, planBlock]);
  upsertRequestContextMessage(messages, "REQUEST CONTEXT\nNext turn");
  expect(messages).toHaveLength(3);
  expect(messages[1]).toBe(planBlock);
});
