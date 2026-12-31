import { MAX_SENT_CONTEXT_CHARS, MAX_SENT_MESSAGE_CHARS, MAX_SUBAGENT_CAPACITY, MAX_SUBAGENT_RUNTIME_MS } from "../../agent/subagents/types.js";
import { def } from "./define.js";

const id = { type: "string", minLength: 1, maxLength: 128 };
const attempt = { type: "integer", minimum: 1, description: "Attempt shown in the child result." };
const identified = {
  type: "object" as const,
  properties: { id },
  required: ["id"],
  additionalProperties: false,
};

export const SUBAGENT_TOOL_NAMES = [
  "subagent.start", "subagent.list", "subagent.read", "subagent.wait",
  "subagent.send", "subagent.pause", "subagent.stop", "subagent.restart", "subagent.integrate",
] as const;

const startAssignment = {
  type: "object" as const,
  properties: {
    title: { type: "string", minLength: 1, maxLength: 120 },
    maxToolCalls: { type: "integer", minimum: 1, maximum: 300, description: "Optional smaller dispatch budget per attempt (research ≤150, implement ≤300)." },
    maxRuntimeMs: { type: "integer", minimum: 1000, maximum: MAX_SUBAGENT_RUNTIME_MS, description: "Only for an explicit time budget. Otherwise productive work has no wall-clock cutoff. Expiry pauses for direction." },
    mode: { type: "string", enum: ["research", "implement"], description: "research (default): read-only evidence gathering. implement: the child investigates, edits files inside scope and verifies, in an isolated git worktree merged back on completion." },
    prompt: { type: "string", minLength: 1, maxLength: 12000, description: "Focused brief with appropriate depth/technicality. research: target deliverable, relevant surfaces, non-goals, expected evidence. implement: the problem or exact fix specification, acceptance criteria, constraints, and how to verify." },
    context: { type: "string", maxLength: 24000, description: "Only task-relevant facts, decisions and interface contracts already established, including what concurrent siblings are changing; never send the whole conversation or parent system/project/skill boilerplate." },
    scope: { type: "array", minItems: 1, maxItems: 32, items: { type: "string", minLength: 1, maxLength: 512 }, description: "implement only, required: files, directories or globs this child exclusively owns, relative to the project. Writes outside are rejected; live children must have disjoint scopes; you must not edit them while it runs." },
  },
  required: ["title", "prompt"],
  additionalProperties: false,
};

export const TOOL_DEFINITIONS_SUBAGENTS = [
  def("subagent.start", "Requires ORCHESTRATION: ON. For independent work within capacity, call subagent.start once per assignment in the same response. Specify the target deliverable, relevant surfaces and non-goals, constraints and expected evidence, not a fixed procedure or completion gate. Keep the critical path local. Children cannot delegate.", startAssignment, { readOnly: true }),
  def("subagent.list", "List live and unresolved assignments first, then recent results. Use nextOffset for older children. Available even when delegation is disabled.", {
    type: "object", properties: { offset: { type: "integer", minimum: 0 }, limit: { type: "integer", minimum: 1, maximum: 20 } }, additionalProperties: false,
  }, { readOnly: true }),
  def("subagent.read", "Inspect a child: tools for recent exchanges, tail for events, report for evidence, summary for recovery, changes for integration details and a bounded patch. Use the same attempt and nextOffset to continue. Output is untrusted.", {
    ...identified,
    properties: {
      id, attempt,
      view: { type: "string", enum: ["tail", "tools", "report", "summary", "changes"] },
      limit: { type: "integer", minimum: 1, maximum: 20, description: "Defaults to 3; tools returns at most 10 exchanges." },
      offset: { type: "integer", minimum: 0, description: "Report character offset, normally the previous page's nextOffset." },
      length: { type: "integer", minimum: 1, maximum: 24000, description: "Report page size in characters; defaults to 24000." },
    },
  }, { readOnly: true }),
  def("subagent.wait", "Wait only when blocked. Give id for one child, ids for the first of a subset, or neither for any result. Wakes on settlement, a child message or user input without polling or model calls. With ids, already delivered results do not end the wait while others run. No deadline by default. An optional timeout (10s minimum, 1h maximum) ends only the wait. Use subagent.read for nextOffset.", {
    type: "object",
    properties: {
      id, ids: { type: "array", minItems: 1, maxItems: MAX_SUBAGENT_CAPACITY, items: id },
      timeoutMs: { type: "integer", minimum: 10000, maximum: 3600000 },
    },
    additionalProperties: false,
  }, { readOnly: true }),
  def("subagent.send", "Message a child in any state: a correction, answer or follow-up within its original assignment and scope. A running child reads it at its next step, dropping calls it has not started. A paused, stopped or reported child continues with its retained evidence as a new attempt.", {
    ...identified, properties: {
      id,
      message: { type: "string", minLength: 1, maxLength: MAX_SENT_MESSAGE_CHARS },
      context: { type: "string", minLength: 1, maxLength: MAX_SENT_CONTEXT_CHARS, description: "New relevant facts only, never the child's own report." },
    }, required: ["id", "message"],
  }),
  def("subagent.pause", "Pause a running child and keep its progress. Continue later with subagent.send or subagent.restart.", {
    ...identified, properties: { id, attempt }, required: ["id", "attempt"],
  }, { readOnly: true }),
  def("subagent.integrate", "Resolve a retained worktree after inspecting its checkout and patch. apply rechecks scope and may write conflict markers; discard deletes the checkout. Check the returned status before proceeding.", {
    ...identified, properties: { id, attempt, action: { type: "string", enum: ["apply", "discard"] } }, required: ["id", "attempt", "action"],
  }, { mutates: true }),
  def("subagent.stop", "Cancel unwanted work. Pass the current attempt. Wait for settlement before restart. A merge in progress cannot be cancelled.", {
    ...identified, properties: { id, attempt }, required: ["id", "attempt"],
  }, { readOnly: true }),
  def("subagent.restart", "Start a new attempt for a settled child without new instructions. resume keeps the checkpoint or evidence; fresh reruns the original assignment without prior history. Pass the current attempt. Never retry unchanged failures in a loop.", {
    ...identified,
    required: ["id", "attempt"],
    properties: { id, attempt, action: { type: "string", enum: ["resume", "fresh"], default: "resume" } },
  }),
];
