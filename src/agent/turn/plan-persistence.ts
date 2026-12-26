import type { ChatMessage } from "../../types.js";
import type {
  PlanMutationResult,
  SessionPlan,
  TaskEvidence,
} from "../../store/plan.js";
import { patchPlanMeta } from "../../store/plan.js";
import { detectPackageManager } from "../workspace-orient.js";
import {
  buildSessionStateBlock,
  upsertSessionStateMessage,
} from "../session-state.js";
import {
  planContextMessage,
  removePlanContextMessage,
  upsertPlanContextMessage,
} from "../plan-tool.js";
import { buildTurnSessionStateSnapshot } from "./session-state-projection.js";
import type { PlanContextTracker } from "../plan/context-delta.js";
import type { Identity } from "../../identity.js";

export type PlanMutator = (
  mutator: (draft: SessionPlan) => boolean | void,
) => Promise<PlanMutationResult>;

const committedPlan = (
  result: PlanMutationResult,
  operation: string,
): SessionPlan => {
  if (result.ok && result.plan) return result.plan;
  throw new Error(
    `${operation} was not durably committed (${result.reason ?? "persist-failed"})`,
  );
};

export const persistProjectRootOnPlan = async (
  mutatePlan: PlanMutator,
  root: string,
): Promise<SessionPlan | undefined> => {
  const packageManager = detectPackageManager(root);
  const result = await mutatePlan((draft) => {
    patchPlanMeta(draft, {
      projectRoot: root,
      ...(packageManager ? { packageManager } : {}),
    });
  });
  if (!result.ok && result.reason === "missing-plan") return undefined;
  return committedPlan(result, "Plan project-root update");
};

export const persistTaskEvidence = async (
  mutatePlan: PlanMutator,
  taskId: string,
  evidence: TaskEvidence,
): Promise<SessionPlan> => {
  const result = await mutatePlan((draft) => {
    const task = draft.tasks.find((candidate) => candidate.id === taskId);
    if (!task) return false;
    task.evidence = evidence;
  });
  if (!result.ok && result.reason === "no-change" && result.plan) {
    return result.plan;
  }
  return committedPlan(result, `Evidence update for task ${taskId}`);
};

export interface SessionStateRefreshPorts {
  readonly messages: ChatMessage[];
  readonly prompt: string;
  readonly refreshInjectedBlocks: (target: ChatMessage[]) => void;
  readonly suppressed: () => boolean;
  readonly activePlan: () => SessionPlan | undefined;
  readonly planContextTracker: PlanContextTracker | undefined;
  readonly planApproved: () => boolean;
  readonly runningJobs: () => readonly unknown[];
  readonly projectRoot: () => string | undefined;
  readonly identity?: Identity | undefined;
  readonly requiresState: () => boolean;
  readonly snapshotFlags: () => {
    featureAppRequired: boolean;
    featureSeen: boolean;
    scaffoldOk: boolean;
    serverStarted: boolean;
    serverProbedOk: boolean;
    lastProbeFailed: boolean;
    pentestSession: boolean;
  };
}

export const createSessionStateRefresher = (
  ports: SessionStateRefreshPorts,
): ((plan?: SessionPlan | null | undefined, target?: ChatMessage[]) => void) => {
  const planContext = ports.planContextTracker;
  const emitPlanContext = (target: ChatMessage[], live: SessionPlan): void => {
    if (planContext && target === ports.messages) {
      planContext.emit(target, live, ports.planApproved());
      return;
    }
    upsertPlanContextMessage(target, planContextMessage(live, ports.planApproved(), ports.identity));
  };
  return (plan, target = ports.messages): void => {
    ports.refreshInjectedBlocks(target);
    if (ports.suppressed()) return;
    const runningJobs = ports.runningJobs();
    const live = plan === null ? undefined : (plan ?? ports.activePlan());
    if (!ports.requiresState() && !live && runningJobs.length === 0) {
      if (plan === null) removePlanContextMessage(target);
      return;
    }
    const root = ports.projectRoot() ?? live?.meta?.projectRoot;
    const packageManager =
      live?.meta?.packageManager ??
      (root ? detectPackageManager(root) : undefined);
    const flags = ports.snapshotFlags();
    const snapshot = buildTurnSessionStateSnapshot({
      plan: live,
      prompt: ports.prompt,
      projectRoot: root,
      packageManager,
      runningJobs: runningJobs as never,
      ...flags,
      planInContext: planContext !== undefined,
    });
    if (live) emitPlanContext(target, live);
    else removePlanContextMessage(target);
    upsertSessionStateMessage(
      target,
      buildSessionStateBlock(snapshot),
    );
  };
};
