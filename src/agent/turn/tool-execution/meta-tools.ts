import type { Mode, ToolCall, ToolResult } from "../../../types.js";
import type { Identity } from "../../../identity.js";
import type { SessionPlan } from "../../../store/plan.js";
import type { ResponderNotification } from "../../../tools/jobs.js";
import type { TaskUpdateWork } from "../../plan/actions/task-update.js";
import type { PlanToolResult } from "../../plan-tool.js";
import type { SingleToolResult } from "../contracts.js";
import { RUNNER_META_TOOL_NAMES, TURN_END_TOOL_NAME } from "../../../tools/definitions.js";
import { FINDING_TOOL_NAMES } from "../../../tools/definitions/findings.js";
import { runFindingsTool } from "./findings.js";
import { USER_ASK_TOOL_NAME } from "../../../tools/user-ask.js";
import { evaluateTurnEndCall, type TurnEndReason } from "../../turn-end.js";
import type { OrchestrationSummary } from "../../subagents/hacker-orchestrator-gate.js";
import type { UserQuestionResult } from "./user-questions.js";
import {
  decideResponderRead,
  parseResponderReadRequest,
  type ResponderReadWakeIdentity,
} from "../responder-read-tool.js";

export interface MetaToolPorts {
  readonly wake: ResponderReadWakeIdentity;
  readonly pendingNotifications: () => readonly ResponderNotification[];
  readonly matchesWakeRevision: (notification: ResponderNotification) => boolean;
  readonly isClaimed: (notificationId: string) => boolean;
  readonly unreadResponderIds?: () => readonly string[];
  readonly isPlanMode?: boolean;
  readonly identity?: Identity | undefined;
  readonly sessionId?: string;
  readonly noHistory?: boolean | undefined;
  readonly mode?: Mode | undefined;
  readonly orchestrationActive?: boolean | undefined;
  readonly orchestrationSummary?: (() => OrchestrationSummary | undefined) | undefined;
  readonly onOrchestratedTurnEnd?: ((reason: TurnEndReason) => void) | undefined;
  readonly markRead: (notificationId: string) => boolean;
  readonly releaseClaim: (notificationId: string) => void;
  readonly queueResponderLedger: (notification: ResponderNotification) => void;
  readonly handlePlanTool: (call: ToolCall) => Promise<PlanToolResult>;
  readonly askUser: (call: ToolCall) => Promise<UserQuestionResult>;
  readonly recordAttempt: (call: ToolCall, ok: boolean) => void;
  readonly showCall: (call: ToolCall) => void;
  readonly notify: (level: "info" | "warn", message: string) => void;
  readonly emitToolResult: (result: ToolResult, contextOutput: string) => void;
  readonly writeToolOutput: (chunk: string) => void;
  readonly renderPlan: (plan: SessionPlan) => void;
  readonly adoptProjectRoot: (plan: SessionPlan) => void;
  readonly setPendingSessionStatePlan: (plan: SessionPlan | null) => void;
  readonly clearPlanContext: () => void;
  readonly setTaskWork: (work: TaskUpdateWork) => void;
}

export type MetaToolOutcome =
  | { readonly kind: "not-meta" }
  | { readonly kind: "handled"; readonly result: SingleToolResult };

export const isRunnerMetaTool = (name: string): boolean =>
  RUNNER_META_TOOL_NAMES.has(name) || FINDING_TOOL_NAMES.has(name) || name === TURN_END_TOOL_NAME;

const turnEndRejection = (ports: MetaToolPorts): string | undefined => {
  if (ports.identity !== "hacker") return `${TURN_END_TOOL_NAME} is only available in the hacker identity.`;
  if (ports.mode === "ask") return `${TURN_END_TOOL_NAME} is only available in agent mode.`;
  if (ports.isPlanMode) return "turn.end is only used in hacker agent mode; in plan mode finish with plan.create.";
  return undefined;
};

const handleTurnEnd = (
  ports: MetaToolPorts,
  call: ToolCall,
): MetaToolOutcome => {
  const rejection = turnEndRejection(ports);
  const summary = ports.orchestrationActive ? ports.orchestrationSummary?.() : undefined;
  const verdict = rejection
    ? { ok: false, output: rejection }
    : evaluateTurnEndCall(call, ports.unreadResponderIds?.() ?? [], summary);
  if (verdict.ok && verdict.reason && ports.orchestrationActive) {
    ports.onOrchestratedTurnEnd?.(verdict.reason);
  }
  ports.showCall(call);
  const result: ToolResult = {
    ok: verdict.ok,
    output: verdict.output,
    ...(verdict.ok ? {} : { exitCode: 1 }),
  };
  ports.recordAttempt(call, verdict.ok);
  ports.emitToolResult(result, verdict.output);
  ports.writeToolOutput(verdict.ok ? "ok\n" : "failed\n");
  return { kind: "handled", result: { ok: verdict.ok, call, result, contextOutput: verdict.output } };
};

async function sessionAction(ports: MetaToolPorts, call: ToolCall): Promise<UserQuestionResult> {
  if (call.name === USER_ASK_TOOL_NAME) return ports.askUser(call);
  const supported = ports.identity === "hacker" && !ports.isPlanMode && (ports.mode ?? "agent") === "agent";
  if (supported && ports.sessionId && FINDING_TOOL_NAMES.has(call.name)) {
    return runFindingsTool(ports.sessionId, call, ports.noHistory);
  }
  return { ok: false, output: "Tool unavailable in this session." };
}

const handleSessionAction = async (
  ports: MetaToolPorts,
  call: ToolCall,
): Promise<MetaToolOutcome> => {
  ports.showCall(call);
  const { ok, output } = await sessionAction(ports, call);
  const result: ToolResult = ok ? { ok, output } : { ok, output, exitCode: 1 };
  ports.recordAttempt(call, ok);
  ports.emitToolResult(result, output);
  ports.writeToolOutput(ok ? "ok\n" : "failed\n");
  return { kind: "handled", result: { ok, call, result, contextOutput: output } };
};

const handleResponderRead = (
  ports: MetaToolPorts,
  call: ToolCall,
): MetaToolOutcome => {
  const decision = decideResponderRead(
    parseResponderReadRequest(call.name, call.args),
    ports.wake,
    {
      pendingNotifications: ports.pendingNotifications(),
      matchesWakeRevision: ports.matchesWakeRevision,
      isClaimed: ports.isClaimed,
      markRead: ports.markRead,
    },
  );
  if (decision.ledgerNotification) {
    ports.queueResponderLedger(decision.ledgerNotification);
  }
  if (decision.releaseClaimId) ports.releaseClaim(decision.releaseClaimId);
  ports.showCall(call);
  const result: ToolResult = {
    ok: decision.marked,
    output: decision.output,
    ...(decision.marked ? {} : { exitCode: 1 }),
  };
  ports.recordAttempt(call, decision.marked);
  ports.emitToolResult(result, decision.output);
  ports.writeToolOutput(decision.marked ? "read\n" : "failed\n");
  return {
    kind: "handled",
    result: {
      ok: decision.marked,
      call,
      result,
      contextOutput: decision.output,
    },
  };
};

const applyPlanResult = (
  ports: MetaToolPorts,
  call: ToolCall,
  planResult: PlanToolResult,
): SingleToolResult => {
  if (!planResult.reminder) ports.recordAttempt(call, planResult.ok);
  const livePlan = planResult.plan;
  if (planResult.ok && planResult.taskWork) ports.setTaskWork(planResult.taskWork);
  if (planResult.ok && livePlan) {
    ports.setPendingSessionStatePlan(livePlan);
  }
  ports.showCall(call);
  if (planResult.reminder && planResult.toast) {
    ports.notify("warn", planResult.toast);
  }
  if (livePlan) {
    ports.renderPlan(livePlan);
    ports.adoptProjectRoot(livePlan);
  }
  if (planResult.ok && planResult.cleared) {
    ports.setPendingSessionStatePlan(null);
    ports.clearPlanContext();
  }
  const result: ToolResult = {
    ok: planResult.ok,
    output: planResult.modelNote,
  };
  ports.emitToolResult(result, planResult.modelNote);
  ports.writeToolOutput(result.ok ? "ok\n" : "failed\n");
  return {
    ok: planResult.ok,
    call,
    result,
    contextOutput: planResult.modelNote,
  };
};

export const runMetaTool = async (
  ports: MetaToolPorts,
  call: ToolCall,
): Promise<MetaToolOutcome> => {
  if (!isRunnerMetaTool(call.name)) return { kind: "not-meta" };
  if (call.name === "job.read") {
    return handleResponderRead(ports, call);
  }
  if (call.name === TURN_END_TOOL_NAME) {
    return handleTurnEnd(ports, call);
  }
  if (ports.identity === "hacker" || FINDING_TOOL_NAMES.has(call.name) || call.name === USER_ASK_TOOL_NAME) {
    return handleSessionAction(ports, call);
  }
  const planResult = await ports.handlePlanTool(call);
  if (!planResult.handled) return { kind: "not-meta" };
  return { kind: "handled", result: applyPlanResult(ports, call, planResult) };
};
