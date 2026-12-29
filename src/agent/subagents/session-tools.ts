import { createSessionPolicy, type SessionPolicy } from "../session-policy.js";
import { LoopGuard } from "../loop-guard.js";
import { handlePlanTool } from "../plan/handle-plan-tool.js";
import { def } from "../../tools/definitions/define.js";
import type { SessionPlan } from "../../store/plan.js";
import type { Identity } from "../../identity.js";
import type { ToolCall, ToolDefinition, ToolResult } from "../../types.js";
import { MAILBOX_LIMITS } from "./mailbox.js";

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

const sendTool = def(MAIN_SEND_TOOL, "Send the main agent a short finding or question and keep working. Your report is delivered automatically.", {
  type: "object",
  properties: { message: { type: "string", maxLength: MAILBOX_LIMITS.toMain } },
  required: ["message"],
  additionalProperties: false,
}, { readOnly: true });

export const SESSION_TOOLS: readonly ToolDefinition[] = [...PLAN_TOOLS, sendTool];

export const SESSION_RULES = "The main agent assigned this. Later messages name their sender; the user outranks the main agent. If blocked on a reply, report Status: partial and name it.";

const SESSION_TOOL_NAMES: ReadonlySet<string> = new Set(SESSION_TOOLS.map((tool) => tool.name));

export function isSessionTool(name: string): boolean {
  return SESSION_TOOL_NAMES.has(name);
}

export interface SessionToolPorts {
  readonly onPlan: (plan: SessionPlan) => void;
  readonly sendToMain?: ((text: string) => void) | undefined;
}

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
    if (call.name === MAIN_SEND_TOOL) return this.send(call);
    if (!PLAN_TOOL_NAMES.has(call.name)) throw new Error(`Tool denied: ${call.name}`);
    const result = await handlePlanTool(call, this.policy, { loopGuard: this.guard, step: 0, autoApprove: true });
    if (!result.plan) return { ok: result.ok, output: result.modelNote };
    this.ports.onPlan(result.plan);
    return { ok: result.ok, output: `${result.modelNote}\n${taskList(result.plan)}` };
  }

  private send(call: ToolCall): ToolResult {
    if (!this.ports.sendToMain) return { ok: false, output: "The main agent cannot receive messages in this session. Put this in your report." };
    this.ports.sendToMain(call.args.message as string);
    return { ok: true, output: "Sent to the main agent. Continue your work." };
  }
}
