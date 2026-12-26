import type { ChatMessage } from "../../../types.js";
import type { SessionPlan } from "../../../store/plan.js";
import type { BackgroundJob } from "../../../tools/jobs.js";
import type { TurnEvidenceFlags } from "../evidence-flags.js";
import { createSessionStateRefresher } from "../plan-persistence.js";
import type { PlanContextTracker } from "../../plan/context-delta.js";
import type { Identity } from "../../../identity.js";

export interface SessionStateSetupInput {
  readonly messages: ChatMessage[];
  readonly prompt: string;
  readonly refreshInjectedBlocks: (target: ChatMessage[]) => void;
  readonly suppressed: boolean;
  readonly requiresState: boolean;
  readonly featureAppAsk: boolean;
  readonly pentestSession: boolean;
  readonly evidenceFlags: TurnEvidenceFlags;
  readonly activePlan: () => SessionPlan | undefined;
  readonly planContextTracker: PlanContextTracker | undefined;
  readonly planApproved: () => boolean;
  readonly runningJobs: () => readonly BackgroundJob[];
  readonly projectRoot: () => string | undefined;
  readonly identity?: Identity | undefined;
}

export const buildSessionStateRefresher = (
  input: SessionStateSetupInput,
): ReturnType<typeof createSessionStateRefresher> =>
  createSessionStateRefresher({
    messages: input.messages,
    prompt: input.prompt,
    refreshInjectedBlocks: input.refreshInjectedBlocks,
    suppressed: () => input.suppressed,
    activePlan: input.activePlan,
    planContextTracker: input.planContextTracker,
    planApproved: input.planApproved,
    runningJobs: input.runningJobs,
    projectRoot: input.projectRoot,
    identity: input.identity,
    requiresState: () => input.requiresState,
    snapshotFlags: () => ({
      featureAppRequired: input.featureAppAsk,
      featureSeen: input.evidenceFlags.sawFeatureImplWrite,
      scaffoldOk: input.evidenceFlags.sawScaffoldOk,
      serverStarted: input.evidenceFlags.sawServerStart,
      serverProbedOk: input.evidenceFlags.sawLocalHttpProbe,
      lastProbeFailed: input.evidenceFlags.sawFailedLocalHttpProbe,
      pentestSession: input.pentestSession,
    }),
  });
