import { describe, expect, it } from "vitest";
import { composeTurnMessages } from "../src/agent/turn/setup/turn-messages.js";
import { REQUEST_CONTEXT_PREFIX } from "../src/llm/system-messages.js";
import type { Identity } from "../src/identity.js";
import type { ChatMessage } from "../src/types.js";

const STABLE_BOILERPLATE = "Adaptive professional loop (for work the user wants performed)";

function compose(
  prompt: string,
  history?: ChatMessage[],
  additionalSections: string[] = [],
  identity?: Identity,
) {
  return composeTurnMessages({
    prompt,
    displayPrompt: prompt,
    images: undefined,
    history,
    mode: "agent",
    identity,
    systemSections: [
      "AGENT MODE\nAdaptive professional loop (for work the user wants performed): frame, model, cover, decide, act, verify, reconcile.",
      "REQUEST ENVIRONMENT\nOS: test",
      ...additionalSections,
    ],
    selectedSkillNames: [],
    nativeToolsActive: true,
    inputTokenBudget: undefined,
    stableSystemContent: () => "SYSTEM CONSTITUTION\nstable rules",
    instructionsBlock: undefined,
    skillsBlock: undefined,
    plan: undefined,
    planApproved: false,
  });
}

function requestContextOf(messages: ChatMessage[]): string {
  const found = [...messages]
    .reverse()
    .find(
      (m) => m.role === "system" && m.content.startsWith(REQUEST_CONTEXT_PREFIX),
    );
  expect(found).toBeDefined();
  return found!.content;
}

describe("per-prompt request context trim", () => {
  it("sends the full context on the first prompt", () => {
    const { messages } = compose("do the first thing");
    const block = requestContextOf(messages);
    expect(block).toContain("OUTCOME CONTRACT");
    expect(block).not.toContain("do the first thing");
    expect(messages.findLast((message) => message.role === "user")?.content).toBe("do the first thing");
    expect(block).not.toContain("TASK STATE");
    expect(block).toContain(STABLE_BOILERPLATE);
  });

  it("omits stable boilerplate already in history but keeps the new mandate", () => {
    const first = compose("do the first thing");
    const history = first.messages.filter((m) => m.role !== "system" || m.content.startsWith(REQUEST_CONTEXT_PREFIX));
    const second = compose("do the second thing", history as ChatMessage[]);
    const block = requestContextOf(second.messages);
    expect(block).toContain("OUTCOME CONTRACT");
    expect(block).not.toContain("do the second thing");
    expect(second.messages.findLast((message) => message.role === "user")?.content).toBe("do the second thing");
    expect(block).not.toContain("do the first thing");
    expect(block).not.toContain("TASK STATE");
    expect(block).not.toContain(STABLE_BOILERPLATE);
    expect(block.length).toBeLessThan(requestContextOf(first.messages).length);
  });

  it("re-sends everything after compaction strips the boilerplate", () => {
    const first = compose("do the first thing");
    void first;
    const compacted: ChatMessage[] = [
      { role: "user", content: "do the first thing" },
      { role: "assistant", content: "compacted summary of earlier work" },
    ];
    const second = compose("do the second thing", compacted);
    const block = requestContextOf(second.messages);
    expect(block).toContain(STABLE_BOILERPLATE);
    expect(block).not.toContain("do the second thing");
    expect(second.messages.findLast((message) => message.role === "user")?.content).toBe("do the second thing");
  });

  it("keeps the timeline a pure append of the previous request", () => {
    const first = compose("do the first thing");
    const history = first.messages.filter((m) => m.role !== "system" || m.content.startsWith(REQUEST_CONTEXT_PREFIX));
    const second = compose("do the second thing", history as ChatMessage[]);
    const isVolatile = (m: ChatMessage): boolean =>
      m.role === "system" && m.content.startsWith(REQUEST_CONTEXT_PREFIX);
    const stable1 = first.messages.filter((m) => !isVolatile(m));
    const stable2 = second.messages.filter((m) => !isVolatile(m));
    const shared = stable1.filter(
      (m, i) => JSON.stringify(m) === JSON.stringify(stable2[i]),
    );
    expect(shared.length).toBe(stable1.length);
  });
});

const rootA = "ACTIVE PROJECT ROOT: /workspace/a";
const rootB = "ACTIVE PROJECT ROOT: /workspace/b";
const notes = "Project context from .clai/context.md:\nKeep the exact public identifiers.";
const stored = (messages: ChatMessage[]) => messages.slice(1);

it("uses only the newest authoritative revision for each section", () => {
  const first = compose("Inspect the app", [{ role: "tool", content: rootA }], [rootA, notes]);
  expect(first.requestContextMessage).toContain(rootA);
  const second = compose("exact", stored(first.messages), [rootB, notes]);
  expect(second.requestContextMessage).toContain(rootB);
  expect(second.requestContextMessage).not.toContain(notes);
  const third = compose("Return to A", stored(second.messages), [rootA]);
  expect(third.requestContextMessage).toContain(rootA);
  expect(third.requestContextMessage).toContain("earlier copies are not active context");
  expect(third.messages.slice(0, second.messages.length)).toEqual(second.messages);
});

it("recomposes the required project notes and scope when compaction removes their source", () => {
  const first = compose("Inspect the app", undefined, [rootA, notes], "hacker");
  const followUp = compose("Thanks", stored(first.messages), [rootA, notes], "hacker");
  expect(followUp.requestContextMessage).not.toContain(notes);
  const compacted: ChatMessage[] = [{ role: "system", content: "Session memory from compacted earlier turns:\nThe project was inspected." }];
  followUp.restoreRequestContext(compacted);
  expect(requestContextOf(compacted)).toContain(notes);
  expect(requestContextOf(compacted)).toContain(rootA);
  expect(requestContextOf(compacted)).toContain("ENGAGEMENT SCOPE");
});
