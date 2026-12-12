import { describe, expect, it } from "vitest";
import {
  createPlanContextTracker,
  PLAN_UPDATE_PREFIX,
  PLAN_UPDATE_RESNAPSHOT_LINES,
} from "../../src/agent/plan/context-delta.js";
import { planContextMessage } from "../../src/agent/plan/context-message.js";
import type { SessionPlan, TaskState } from "../../src/store/plan.js";
import type { ChatMessage } from "../../src/types.js";

const plan = (states: TaskState[], overrides: Partial<SessionPlan> = {}): SessionPlan => ({
  sessionId: "s1" as SessionPlan["sessionId"],
  goal: "Ship the feature",
  detail: "Build and verify",
  kind: "coding",
  status: "executing",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  tasks: states.map((state, index) => ({ id: `t${index + 1}`, title: `Task ${index + 1}`, state })),
  ...overrides,
});

const planBlocks = (messages: readonly ChatMessage[]): string[] =>
  messages.filter((message) => message.content.startsWith("ACTIVE PLAN")).map((message) => message.content);

describe("plan context tracker", () => {
  const tasksOnly = (states: TaskState[], status: SessionPlan["status"] = "in_progress") =>
    plan(states, { goal: "Tasks", detail: "", status, meta: { tasksOnly: true } });

  it("sends only changed states and appended task details while the Agent checklist is retained", () => {
    const messages: ChatMessage[] = [];
    const tracker = createPlanContextTracker();
    const first = tasksOnly(["pending", "pending"], "approved");
    tracker.emit(messages, first, true);
    const before = structuredClone(messages);
    tracker.emit(messages, tasksOnly(["in_progress", "pending"]), true);
    const expanded = tasksOnly(["done", "in_progress", "pending"]);
    expanded.goal = "Editor navigation and keyboard focus";
    expanded.tasks[2] = {
      ...expanded.tasks[2]!, title: "Check focus", dependencies: ["t2"], resourceLocks: ["display"],
      acceptanceCriteria: "Keyboard focus stays visible", steps: ["Check a narrow layout"],
    };
    tracker.emit(messages, expanded, true);
    tracker.emit(messages, structuredClone(expanded), true);
    expanded.tasks.forEach(task => { task.state = "done"; });
    expanded.status = "completed";
    tracker.emit(messages, expanded, true);
    expect(messages.slice(0, before.length)).toEqual(before);
    const blocks = planBlocks(messages);
    expect(blocks).toHaveLength(4);
    expect(blocks[0]).not.toContain("The user APPROVED");
    expect(blocks[1]).toContain("status: in_progress");
    expect(blocks[1]).toContain("t1: pending → in_progress");
    expect(blocks[2]).toContain("Goal: Editor navigation and keyboard focus");
    expect(blocks[2]).toContain("[t3] (pending) Check focus");
    expect(blocks[2]).toContain("depends: t2");
    expect(blocks[2]).toContain("locks: display");
    expect(blocks[2]).toContain("Keyboard focus stays visible");
    expect(blocks[2]).toContain("Check a narrow layout");
    expect(blocks[3]).toContain("status: completed");
    expect(blocks[3]).not.toContain("Goal:");
    expect(blocks[3]).not.toContain("Next:");
    expect(blocks.slice(1).every(block => block.startsWith(PLAN_UPDATE_PREFIX) && !block.includes("Task 1"))).toBe(true);
  });

  it("sends a title change once and restores the latest goal after compaction", () => {
    const tracker = createPlanContextTracker();
    const messages: ChatMessage[] = [];
    const list = tasksOnly(["done", "pending"]);
    tracker.emit(messages, list, true);
    list.goal = "Editor layout and keyboard shortcuts";
    tracker.emit(messages, list, true);
    tracker.emit(messages, list, true);
    expect(messages).toHaveLength(2);
    expect(messages[1]?.content).toContain(`Goal: ${list.goal}`);
    expect(messages[1]?.content).not.toContain("Task 1");
    messages.shift();
    tracker.emit(messages, list, true);
    expect(messages.at(-1)?.content).toBe(planContextMessage(list, true));
  });

  it.each(["baseline", "delta", "edited baseline"])("restores a full checklist for a missing or changed %s, even with a retained latest update", (missing) => {
    const messages: ChatMessage[] = [];
    const tracker = createPlanContextTracker();
    tracker.emit(messages, tasksOnly(["pending", "pending"]), true);
    tracker.emit(messages, tasksOnly(["in_progress", "pending"]), true);
    tracker.emit(messages, tasksOnly(["done", "in_progress"]), true);
    if (missing === "edited baseline") messages[0]!.content = "ACTIVE PLAN (shortened)";
    else messages[missing === "baseline" ? 0 : 1] = { role: "system", content: "Summary" };
    const final = tasksOnly(["done", "done"], "completed");
    tracker.emit(messages, final, true);
    expect(messages.at(-1)?.content).toBe(planContextMessage(final, true));
  });

  it.each(["order", "dependencies", "acceptance"])("refreshes the checklist when adding work also changes %s", (change) => {
    const messages: ChatMessage[] = [];
    const tracker = createPlanContextTracker();
    tracker.emit(messages, tasksOnly(["done", "pending"]), true);
    const revised = tasksOnly(["done", "pending", "pending"]);
    if (change === "order") revised.tasks.reverse();
    if (change === "dependencies") revised.tasks[1]!.dependencies = ["t1"];
    if (change === "acceptance") revised.tasks[1]!.acceptanceCriteria = "Run the full suite";
    tracker.emit(messages, revised, true);
    expect(messages.at(-1)?.content).toBe(planContextMessage(revised, true));
  });

  it("emits one snapshot, then compact updates for state-only changes", () => {
    const messages: ChatMessage[] = [];
    const tracker = createPlanContextTracker();
    tracker.emit(messages, plan(["in_progress", "pending"]), true);
    tracker.emit(messages, plan(["in_progress", "pending"]), true);
    tracker.emit(messages, plan(["done", "in_progress"]), true);

    const blocks = planBlocks(messages);
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toBe(planContextMessage(plan(["in_progress", "pending"]), true));
    expect(blocks[1]!.startsWith(PLAN_UPDATE_PREFIX)).toBe(true);
    expect(blocks[1]).toContain("t1: in_progress → done");
    expect(blocks[1]).toContain("t2: pending → in_progress");
    expect(blocks[1]).toContain("Next: RESUME TASK t2");
    expect(blocks[1]!.length).toBeLessThan(blocks[0]!.length / 4);
  });

  it("re-snapshots when the plan structure or approval changes", () => {
    const messages: ChatMessage[] = [];
    const tracker = createPlanContextTracker();
    tracker.emit(messages, plan(["pending"], { status: "draft" }), false);
    tracker.emit(messages, plan(["pending"], { status: "approved" }), true);
    tracker.emit(messages, plan(["in_progress", "pending"], { status: "approved" }), true);

    const blocks = planBlocks(messages);
    expect(blocks).toHaveLength(3);
    expect(blocks.every((block) => !block.startsWith(PLAN_UPDATE_PREFIX))).toBe(true);
    expect(blocks[2]).toBe(planContextMessage(plan(["in_progress", "pending"], { status: "approved" }), true));
  });

  it("re-snapshots when task steps change", () => {
    const messages: ChatMessage[] = [];
    const tracker = createPlanContextTracker();
    const first = plan(["in_progress", "pending"]);
    const second = plan(["in_progress", "pending"]);
    second.tasks[1]!.steps = ["Add the retry wrapper"];
    tracker.emit(messages, first, true);
    tracker.emit(messages, second, true);

    expect(planBlocks(messages)).toEqual([
      planContextMessage(first, true),
      planContextMessage(second, true),
    ]);
  });

  it("re-snapshots when another writer replaced the latest plan block", () => {
    const messages: ChatMessage[] = [];
    const tracker = createPlanContextTracker();
    tracker.emit(messages, plan(["in_progress", "pending"]), true);
    const compacted: ChatMessage[] = [{ role: "system", content: "memory" }];
    messages.splice(0, messages.length, ...compacted);
    tracker.emit(messages, plan(["done", "in_progress"]), true);

    expect(planBlocks(messages)).toEqual([planContextMessage(plan(["done", "in_progress"]), true)]);
  });

  it("re-snapshots once accumulated update lines exceed the bound", () => {
    const messages: ChatMessage[] = [];
    const tracker = createPlanContextTracker();
    const size = PLAN_UPDATE_RESNAPSHOT_LINES + 2;
    const states = (done: number): TaskState[] =>
      Array.from({ length: size }, (_, index) => (index < done ? "done" : "pending"));
    tracker.emit(messages, plan(states(0)), true);
    for (let done = 1; done <= PLAN_UPDATE_RESNAPSHOT_LINES + 1; done += 1) {
      tracker.emit(messages, plan(states(done)), true);
    }

    const blocks = planBlocks(messages);
    const updates = blocks.filter((block) => block.startsWith(PLAN_UPDATE_PREFIX));
    expect(updates).toHaveLength(PLAN_UPDATE_RESNAPSHOT_LINES);
    expect(blocks.at(-1)).toBe(planContextMessage(plan(states(PLAN_UPDATE_RESNAPSHOT_LINES + 1)), true));
  });

  it("omits the next-task directive for unapproved plans", () => {
    const messages: ChatMessage[] = [];
    const tracker = createPlanContextTracker();
    tracker.emit(messages, plan(["pending", "pending"], { status: "draft" }), false);
    tracker.emit(messages, plan(["skipped", "pending"], { status: "draft" }), false);
    expect(planBlocks(messages)[1]).not.toContain("Next:");
  });
});
