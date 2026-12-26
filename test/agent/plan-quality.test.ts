import { afterEach, describe, expect, it } from "vitest";
import { handlePlanTool } from "../../src/agent/plan-tool.js";
import { planContextMessage } from "../../src/agent/plan/context-message.js";
import { normalizeTaskSteps } from "../../src/agent/plan/normalization.js";
import { PLAN_DETAIL_MIN_CHARS, planDraftGaps } from "../../src/agent/plan/quality.js";
import { LoopGuard } from "../../src/agent/loop-guard.js";
import { createSessionPolicy } from "../../src/agent/session-policy.js";
import { formatPlanPagerDocument } from "../../src/ui-core/rendering/plan-view.js";
import { clearAllPlans, loadPlan, savePlan } from "../../src/store/plan.js";
import type { ToolCall } from "../../src/types.js";

const detail = `SCOPE: retry webhook deliveries. EVIDENCE: src/webhooks/deliver.ts sends once. ${"Risks and validation are listed. ".repeat(10)}`;

const completeTasks = [
  {
    title: "Retry failed deliveries",
    steps: ["Wrap sendDelivery in retryWithBackoff in src/webhooks/deliver.ts", "Skip retries for 4xx"],
    acceptanceCriteria: "5xx retried three times; 4xx not retried",
  },
  {
    title: "Cover retries with tests",
    steps: "- Add 503 then 200 case\n- Add exhausted retry case",
    acceptanceCriteria: "npm test passes",
    note: "mirror existing fixtures",
  },
];

const planCreate = (args: ToolCall["args"]): ToolCall => ({ name: "plan.create", args });

const run = (sessionId: string, call: ToolCall, qualityGate: boolean, autoApprove = false) =>
  handlePlanTool(call, createSessionPolicy(sessionId), {
    loopGuard: new LoopGuard(),
    step: 1,
    autoApprove,
    qualityGate,
  });

describe("plan draft quality", () => {
  afterEach(async () => {
    await clearAllPlans();
  });

  it("normalizes steps from arrays, bullet text, and numbered text", () => {
    expect(normalizeTaskSteps(["  a ", "", 3, "b"])).toEqual(["a", "b"]);
    expect(normalizeTaskSteps("- first\n2) second\n\n3. third")).toEqual(["first", "second", "third"]);
    expect(normalizeTaskSteps(undefined)).toEqual([]);
  });

  it("lists thin detail and tasks without steps or acceptance criteria by position", () => {
    const gaps = planDraftGaps({
      detail: "short",
      entries: [
        { title: "a", aliases: [], dependencies: [], dependenciesSpecified: false, resourceLocks: [], steps: ["x"], acceptanceCriteria: "ok" },
        { title: "b", aliases: [], dependencies: [], dependenciesSpecified: false, resourceLocks: [], steps: [] },
      ],
    });
    expect(gaps).toHaveLength(3);
    expect(gaps[0]).toContain(`detail has 5 characters`);
    expect(gaps[1]).toContain("tasks #2 need steps");
    expect(gaps[2]).toContain("tasks #2 need observable acceptanceCriteria");
    expect(planDraftGaps({ detail: "x".repeat(PLAN_DETAIL_MIN_CHARS), entries: [] })).toEqual([]);
  });

  it("rejects a thin plan-mode draft without saving it", async () => {
    const result = await run("thin", planCreate({ goal: "Retry webhooks", detail: "short", kind: "coding", tasks: ["Do it", "Test it"] }), true);
    expect(result.ok).toBe(false);
    expect(result.qualityRejected).toBe(true);
    expect(result.modelNote).toContain("tasks #1, #2 need steps");
    expect(await loadPlan("thin")).toBeUndefined();
  });

  it("accepts the same draft once the gate is spent and outside plan mode", async () => {
    const thin = planCreate({ goal: "Retry webhooks", detail: "short", kind: "coding", tasks: ["Do it", "Test it"] });
    expect((await run("spent", thin, false)).ok).toBe(true);
    expect((await run("auto", thin, true, true)).ok).toBe(true);
  });

  it("accepts just tasks in Agent mode and keeps task metadata through later discoveries", async () => {
    const create = planCreate({ tasks: completeTasks });
    expect((await run("review", create, true)).ok).toBe(false);
    expect(await loadPlan("review")).toBeUndefined();
    const created = await run("agent", create, true, true);
    expect(created.ok).toBe(true);
    expect(created.plan).toMatchObject({
      goal: completeTasks[0]!.title,
      status: "approved",
      detail: "",
      tasks: [
        { id: "t1", steps: completeTasks[0]!.steps, acceptanceCriteria: completeTasks[0]!.acceptanceCriteria },
        { id: "t2", dependencies: ["t1"], note: "mirror existing fixtures" },
      ],
    });
    expect(created.modelNote).not.toMatch(/approval|plan saved|server/i);
    const view = formatPlanPagerDocument(created.plan!);
    expect(view).toContain("## Task details");
    expect(view).not.toMatch(/## Approach|approved|\/implement/i);
    const added = await run("agent", {
      name: "task.add",
      args: { tasks: [{ title: "Check delivery metrics", dependencies: ["t1"], resourceLocks: ["metrics"] }] },
    }, true, true);
    expect(added.ok).toBe(true);
    const stored = (await loadPlan("agent"))!;
    expect(stored.meta?.tasksOnly).toBe(true);
    expect(stored.meta?.inferredGoal).toBe(true);
    const renamed = await run("agent", { name: "plan.update", args: { goal: "Webhook retries and metrics" } }, true, true);
    expect(renamed.plan?.goal).toBe("Webhook retries and metrics");
    expect(renamed.plan?.meta?.inferredGoal).toBeUndefined();
    expect(stored.tasks.slice(0, 2)).toEqual(created.plan!.tasks);
    expect(stored.tasks[2]).toMatchObject({ id: "t3", dependencies: ["t1"], resourceLocks: ["metrics"] });
  });

  it("uses the model-provided kind and defaults to general when omitted", async () => {
    const chosen = await run("agent-kind", planCreate({ kind: "coding", tasks: completeTasks }), true, true);
    expect(chosen.plan?.kind).toBe("coding");
    const omitted = await run("agent-default-kind", planCreate({ tasks: completeTasks }), true, true);
    expect(omitted.plan?.kind).toBe("general");
  });

  it("keeps one evolving Agent goal across follow-ups without recreating the plan", async () => {
    const { plan } = await run("evolving", planCreate({ goal: "Retry webhooks", tasks: completeTasks }), true, true);
    plan!.status = "completed";
    for (const task of plan!.tasks) task.state = "done";
    await savePlan(plan!);
    const extend = (goal: string, title: string) =>
      run("evolving", { name: "plan.update", args: { goal, tasks: [title] } }, true, true);
    const metrics = await extend("Webhook retries and delivery metrics", "Record retry counts");
    expect(metrics.plan?.goal).toBe("Webhook retries and delivery metrics");
    const goal = "Webhook retries, delivery metrics and alerts";
    const alerts = await extend(goal, "Configure delivery alerts");
    expect(alerts.plan?.goal).toBe(goal);
    const added = await run("evolving", { name: "task.add", args: { tasks: ["Check alert thresholds"] } }, true, true);
    expect(added.ok).toBe(true);
    const saved = (await loadPlan("evolving"))!;
    expect(saved).toMatchObject({ goal, detail: "", meta: { tasksOnly: true } });
    expect(saved.tasks.slice(0, 2)).toEqual(plan!.tasks);
    expect(saved.tasks.map(task => task.id)).toEqual(["t1", "t2", "t3", "t4", "t5"]);
    expect(formatPlanPagerDocument(saved)).toContain(goal);
  });

  it("keeps completed work closed for run-only requests with or without a legacy brief", async () => {
    const { plan } = await run("ready", planCreate({ tasks: completeTasks }), true, true);
    plan!.status = "completed";
    for (const task of plan!.tasks) task.state = "done";
    await savePlan(plan!);
    const completed = await loadPlan("ready");
    for (const args of [
      { goal: "Runtime check", detail: "Run existing app", tasks: ["Check the homepage"] },
      { tasks: ["Start the existing app"] },
    ]) {
      const result = await run("ready", planCreate(args), true, true);
      expect(result.ok).toBe(false);
      expect(result.modelNote).toContain("preserve completed work");
      expect(await loadPlan("ready")).toEqual(completed);
    }
  });

  it("keeps legacy Agent calls usable without persisting a separate brief", async () => {
    const created = await run("legacy", planCreate({ goal: "Retry webhooks", detail, kind: "coding", tasks: completeTasks }), true, true);
    expect(created.plan).toMatchObject({ goal: "Retry webhooks", kind: "coding", detail: "" });
    expect(planContextMessage(created.plan!, true)).not.toContain(detail);
    const edit = await run("legacy", { name: "plan.update", args: { detail, tasks: ["Verify alerts"] } }, true, true);
    expect(edit.plan?.detail).toBe("");
    expect(edit.plan?.tasks).toHaveLength(3);
    const briefOnly = { name: "plan.update", args: { detail } };
    const ignored = await run("legacy", briefOnly, true, true);
    expect(ignored.modelNote).toContain("No change");
    expect(await loadPlan("legacy")).toEqual(edit.plan);
    expect((await run("missing", briefOnly, true, true)).ok).toBe(false);
  });

  it("saves steps and notes and surfaces them in the plan context and the plan view", async () => {
    const result = await run("complete", planCreate({ goal: "Retry webhooks", detail, kind: "coding", tasks: completeTasks }), true);
    expect(result.ok).toBe(true);
    const plan = (await loadPlan("complete"))!;
    expect(plan.tasks.map((task) => task.steps)).toEqual([
      ["Wrap sendDelivery in retryWithBackoff in src/webhooks/deliver.ts", "Skip retries for 4xx"],
      ["Add 503 then 200 case", "Add exhausted retry case"],
    ]);
    expect(plan.tasks[1]!.note).toBe("mirror existing fixtures");

    const context = planContextMessage(plan, false);
    expect(context).toContain("     - Wrap sendDelivery in retryWithBackoff in src/webhooks/deliver.ts");
    const done = { ...plan, tasks: plan.tasks.map((task, index) => (index === 0 ? { ...task, state: "done" as const } : task)) };
    expect(planContextMessage(done, true)).not.toContain("Skip retries for 4xx");
    expect(planContextMessage(done, true)).toContain("     - Add exhausted retry case");

    const view = formatPlanPagerDocument(plan);
    expect(view).toContain("## Task details");
    expect(view).toContain("### 1. Retry failed deliveries\n\n1. Wrap sendDelivery");
    expect(view).toContain("**Done when:** npm test passes");
  });

  it("keeps earlier steps when a revision omits them for the same task", async () => {
    await run("revise", planCreate({ goal: "Retry webhooks", detail, kind: "coding", tasks: completeTasks }), true);
    const revised = await run("revise", planCreate({
      goal: "Retry webhooks",
      detail,
      kind: "coding",
      tasks: [{ title: "Retry failed deliveries", acceptanceCriteria: "5xx retried" }, completeTasks[1]!],
    }), false);
    expect(revised.ok).toBe(true);
    const plan = (await loadPlan("revise"))!;
    expect(plan.tasks[0]!.steps).toEqual(completeTasks[0]!.steps);
    expect(plan.tasks[0]!.acceptanceCriteria).toBe("5xx retried");
  });
});
