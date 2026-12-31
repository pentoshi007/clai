import { classifyToolCall } from "../../safety/classifier.js";
import { runToolCall } from "../../tools/registry.js";
import { createSessionPolicy, type SessionPolicy } from "../session-policy.js";
import { LoopGuard } from "../loop-guard.js";
import { handlePlanTool } from "../plan/handle-plan-tool.js";
import { createPromptMutex, type PromptMutex } from "../turn/tool-call-preparation.js";
import { askUserQuestions } from "../turn/tool-execution/user-questions.js";
import { LOOP_RESET_OUTPUT } from "../turn/tool-execution/guards.js";
import { decideResponderRead, parseResponderReadRequest } from "../turn/responder-read-tool.js";
import { def } from "../../tools/definitions/define.js";
import { TOOL_DEFINITIONS } from "../../tools/definitions.js";
import { USER_ASK_TOOL_NAME } from "../../tools/user-ask.js";
import type { QuestionPort } from "../../app/ports/question-port.js";
import type { ResponderNotification } from "../../tools/jobs.js";
import type { SessionPlan } from "../../store/plan.js";
import type { Identity } from "../../identity.js";
import type { ToolCall, ToolDefinition, ToolResult } from "../../types.js";
import { MAILBOX_LIMITS } from "./mailbox.js";
import type { SubagentMessagePriority, SubagentToolAuthorizer } from "./types.js";

const titles = { type: "array", minItems: 1, items: { type: "string" } };

const PLAN_TOOLS: readonly ToolDefinition[] = [
  def("plan.create", "List the steps of multi-step work. Skip it for simple assignments.", {
    type: "object", properties: { goal: { type: "string", maxLength: 100 }, tasks: titles }, required: ["goal", "tasks"], additionalProperties: false,
  }, { mutates: true }),
  def("task.add", "Append steps found along the way.", {
    type: "object", properties: { tasks: titles }, required: ["tasks"], additionalProperties: false,
  }, { mutates: true }),
  def("task.update", "Set a task's state as you work.", {
    type: "object",
    properties: { taskId: { type: "string" }, state: { type: "string", enum: ["in_progress", "done", "failed", "skipped"] } },
    required: ["taskId", "state"], additionalProperties: false,
  }, { mutates: true }),
];
const PLAN_TOOL_NAMES: ReadonlySet<string> = new Set(PLAN_TOOLS.map((tool) => tool.name));
export const MAIN_SEND_TOOL = "main.send";
export const JOB_READ_TOOL = "job.read";
export const LOOP_RESET_TOOL = "loop.reset";

const sendTool = def(MAIN_SEND_TOOL, "Send the main agent a short finding or question and keep working. Your report is delivered automatically. Use priority urgent for critical alerts such as auth_revoked or scope_conflict.", {
  type: "object",
  properties: {
    message: { type: "string", maxLength: MAILBOX_LIMITS.toMain },
    priority: { type: "string", enum: ["urgent", "normal"] },
  },
  required: ["message"],
  additionalProperties: false,
}, { readOnly: true });

const definition = (name: string): ToolDefinition => TOOL_DEFINITIONS.find((tool) => tool.name === name)!;

export const SESSION_TOOLS: readonly ToolDefinition[] = [...PLAN_TOOLS, sendTool, definition(USER_ASK_TOOL_NAME), definition(JOB_READ_TOOL)];

export const HACKER_SESSION_TOOLS: readonly ToolDefinition[] = [
  sendTool,
  definition(USER_ASK_TOOL_NAME),
  definition(JOB_READ_TOOL),
  definition(LOOP_RESET_TOOL),
];

export const SESSION_RULES = "The main agent assigned this. Later messages name their sender; the user outranks the main agent. If blocked on a reply, report Status: partial and name it.";

const SESSION_TOOL_NAMES: ReadonlySet<string> = new Set([...SESSION_TOOLS, ...HACKER_SESSION_TOOLS].map((tool) => tool.name));

export function isSessionTool(name: string): boolean {
  return SESSION_TOOL_NAMES.has(name);
}

export interface ChildResponderPorts {
  readonly pendingNotifications: () => readonly ResponderNotification[];
  readonly isClaimed: (notificationId: string) => boolean;
  readonly markRead: (notificationId: string) => boolean;
  readonly releaseClaim: (notificationId: string) => void;
}

export interface SessionToolPorts {
  readonly onPlan: (plan: SessionPlan) => void;
  readonly allowedTools?: ReadonlySet<string> | undefined;
  readonly sendToMain?: ((text: string, priority?: SubagentMessagePriority) => void) | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly authorize?: SubagentToolAuthorizer | undefined;
  readonly askUser?: QuestionPort["ask"] | undefined;
  readonly acquirePrompt?: ((signal?: AbortSignal) => Promise<() => void>) | undefined;
  readonly responder?: ChildResponderPorts | undefined;
  readonly onLoopReset?: (() => void) | undefined;
}

let fallbackMutex: PromptMutex | undefined;

const defaultAcquirePrompt = (signal?: AbortSignal): Promise<() => void> => (fallbackMutex ??= createPromptMutex()).acquire(signal);

function taskList(plan: SessionPlan): string {
  return plan.tasks.map((task) => `[${task.id}] ${task.state} · ${task.title}`).join("\n");
}

export class SessionTools {
  private readonly policy: SessionPolicy;
  private readonly guard = new LoopGuard();

  constructor(sessionId: string, identity: Identity, private readonly ports: SessionToolPorts) {
    this.policy = createSessionPolicy(sessionId, identity);
    this.policy.planApproved.value = true;
  }

  async run(call: ToolCall): Promise<ToolResult> {
    if (this.ports.allowedTools && !this.ports.allowedTools.has(call.name)) throw new Error(`Tool denied: ${call.name}`);
    if (this.handlesCredential(call.name)) return this.credential(call);
    if (call.name === MAIN_SEND_TOOL) return this.send(call);
    if (call.name === USER_ASK_TOOL_NAME) return this.ask(call);
    if (call.name === JOB_READ_TOOL) return this.readJob(call);
    if (call.name === LOOP_RESET_TOOL) return this.resetLoop();
    return this.plan(call);
  }

  private async plan(call: ToolCall): Promise<ToolResult> {
    if (this.policy.identity === "hacker" || !PLAN_TOOL_NAMES.has(call.name)) throw new Error(`Tool denied: ${call.name}`);
    const result = await handlePlanTool(call, this.policy, { loopGuard: this.guard, step: 0, autoApprove: true });
    if (!result.plan) return { ok: result.ok, output: result.modelNote };
    this.ports.onPlan(result.plan);
    return { ok: result.ok, output: `${result.modelNote}\n${taskList(result.plan)}` };
  }

  handlesCredential(name: string): boolean {
    return this.policy.identity === "developer" && (name === "creds.list" || name === "creds.get");
  }

  private async credential(call: ToolCall): Promise<ToolResult> {
    const { authorize, signal } = this.ports;
    signal?.throwIfAborted();
    const decision = classifyToolCall(call);
    if (decision.level === "block") return { ok: false, output: decision.reason };
    if (call.name === "creds.get" && !await authorize?.(call, decision, { signal })) {
      return { ok: false, output: "Credential access was not approved." };
    }
    signal?.throwIfAborted();
    return runToolCall(call, { signal, sessionId: this.policy.sessionId });
  }

  private send(call: ToolCall): ToolResult {
    if (!this.ports.sendToMain) return { ok: false, output: "The main agent cannot receive messages in this session. Put this in your report." };
    const priority = call.args.priority === "urgent" ? "urgent" : undefined;
    if (priority) this.ports.sendToMain(call.args.message as string, priority);
    else this.ports.sendToMain(call.args.message as string);
    return { ok: true, output: "Sent to the main agent. Continue your work." };
  }

  private async ask(call: ToolCall): Promise<ToolResult> {
    const result = await askUserQuestions({
      ask: this.ports.askUser, signal: this.ports.signal, identity: this.policy.identity,
      acquirePrompt: this.ports.acquirePrompt ?? defaultAcquirePrompt,
    }, call);
    return { ok: result.ok, output: result.output, ...(result.ok ? {} : { exitCode: 1 }) };
  }

  private readJob(call: ToolCall): ToolResult {
    const responder = this.ports.responder;
    if (!responder) return { ok: false, exitCode: 1, output: "No Responder results are available in this session." };
    const decision = decideResponderRead(
      parseResponderReadRequest(call.name, call.args),
      { wakeTurn: false, notificationId: undefined, jobId: undefined, resultRevision: undefined },
      {
        pendingNotifications: responder.pendingNotifications(),
        matchesWakeRevision: () => true,
        isClaimed: responder.isClaimed,
        markRead: responder.markRead,
      },
    );
    if (decision.releaseClaimId) responder.releaseClaim(decision.releaseClaimId);
    return { ok: decision.marked, output: decision.output, ...(decision.marked ? {} : { exitCode: 1 }) };
  }

  private resetLoop(): ToolResult {
    this.ports.onLoopReset?.();
    this.guard.resetAllSequenceCounts();
    return { ok: true, output: LOOP_RESET_OUTPUT };
  }
}
