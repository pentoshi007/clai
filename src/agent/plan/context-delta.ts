import type { ChatMessage } from "../../types.js";
import { isAgentTaskList, type PlanTask, type SessionPlan, type TaskState } from "../../store/plan.js";
import { planContextMessage, planNextDirective, taskBlock } from "./context-message.js";
import { PLAN_CONTEXT_PREFIX, upsertPlanContextMessage } from "../plan-tool.js";
import type { Identity } from "../../identity.js";

export const PLAN_UPDATE_PREFIX = `${PLAN_CONTEXT_PREFIX} UPDATE`;
export const PLAN_UPDATE_RESNAPSHOT_LINES = 12;

interface EmittedPlanContext {
  readonly blocks: readonly { index: number; content: string }[];
  readonly structure: string;
  readonly goal: string;
  readonly status: SessionPlan["status"];
  readonly states: ReadonlyMap<string, TaskState>;
  readonly deltaLines: number;
}

export interface PlanContextTracker {
  readonly emit: (messages: ChatMessage[], plan: SessionPlan, approved: boolean) => void;
}

const taskStructure = (task: PlanTask): unknown[] => [
  task.id,
  task.title,
  task.parentTaskId,
  task.jobId,
  task.responderOwned,
  task.processId,
  task.aliases,
  task.dependencies,
  task.resourceLocks,
  task.acceptanceCriteria,
  task.steps,
];

const planStructureKey = (plan: SessionPlan, approved: boolean, tasks = plan.tasks): string => {
  const checklist = approved && isAgentTaskList(plan);
  return JSON.stringify([
    plan.sessionId,
    plan.createdAt,
    plan.kind,
    checklist ? "tasks" : [plan.goal, plan.status],
    plan.detail,
    approved,
    plan.meta?.projectRoot,
    plan.meta?.packageManager,
    tasks.map(taskStructure),
  ]);
};

const taskStates = (plan: SessionPlan): Map<string, TaskState> =>
  new Map(plan.tasks.map((task) => [task.id, task.state]));

const taskChanges = (
  previous: ReadonlyMap<string, TaskState>,
  plan: SessionPlan,
): string[] =>
  plan.tasks.flatMap((task, index) => {
    const before = previous.get(task.id);
    if (before === undefined) return taskBlock(task, index);
    return before === task.state ? [] : [`${task.id}: ${before} → ${task.state}`];
  });

const latestPlanBlockIndex = (messages: readonly ChatMessage[]): number => {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.role === "system" && message.content.startsWith(PLAN_CONTEXT_PREFIX)) {
      return index;
    }
  }
  return -1;
};

function retainsPlanContext(messages: readonly ChatMessage[], emitted: EmittedPlanContext): boolean {
  if (latestPlanBlockIndex(messages) !== emitted.blocks.at(-1)?.index) return false;
  return emitted.blocks.every(({ index, content }) => {
    const message = messages[index];
    return message?.role === "system" && message.content === content;
  });
}

const renderPlanUpdate = (
  changes: readonly string[],
  plan: SessionPlan,
  approved: boolean,
): string => {
  const next = approved ? planNextDirective(plan) : undefined;
  return [
    approved && isAgentTaskList(plan)
      ? `${PLAN_UPDATE_PREFIX} (status: ${plan.status}):`
      : `${PLAN_UPDATE_PREFIX} (task states changed since the ACTIVE PLAN above; all other plan details are unchanged):`,
    ...changes,
    ...(next ? [`Next: ${next}`] : []),
  ].join("\n");
};

export const createPlanContextTracker = (identity?: Identity): PlanContextTracker => {
  let emitted: EmittedPlanContext | undefined;

  const snapshot = (messages: ChatMessage[], plan: SessionPlan, approved: boolean, structure: string): void => {
    upsertPlanContextMessage(messages, planContextMessage(plan, approved, identity));
    const index = latestPlanBlockIndex(messages);
    const message = messages[index];
    emitted = message
      ? { blocks: [{ index, content: message.content }], structure, goal: plan.goal, status: plan.status, states: taskStates(plan), deltaLines: 0 }
      : undefined;
  };

  return {
    emit: (messages, plan, approved) => {
      const structure = planStructureKey(plan, approved);
      if (!emitted || !retainsPlanContext(messages, emitted)) {
        snapshot(messages, plan, approved, structure);
        return;
      }
      const previousSize = emitted.states.size;
      const appended = approved && isAgentTaskList(plan) && plan.tasks.length > previousSize &&
        emitted.structure === planStructureKey(plan, approved, plan.tasks.slice(0, previousSize));
      if (!appended && emitted.structure !== structure) {
        snapshot(messages, plan, approved, structure);
        return;
      }
      const changes = taskChanges(emitted.states, plan);
      if (plan.goal !== emitted.goal) changes.unshift(`Goal: ${plan.goal}`);
      if (changes.length === 0 && plan.status === emitted.status) return;
      const deltaLines = emitted.deltaLines + Math.max(1, changes.length);
      if (deltaLines > PLAN_UPDATE_RESNAPSHOT_LINES) {
        snapshot(messages, plan, approved, structure);
        return;
      }
      const content = renderPlanUpdate(changes, plan, approved);
      const blocks = [...emitted.blocks, { index: messages.length, content }];
      messages.push({ role: "system", content });
      emitted = { blocks, structure, goal: plan.goal, status: plan.status, states: taskStates(plan), deltaLines };
    },
  };
};
