import { MAX_SENT_CONTEXT_CHARS, MAX_SENT_MESSAGE_CHARS, MAX_SUBAGENT_CAPACITY, MAX_SUBAGENT_RUNTIME_MS } from "../../agent/subagents/types.js";
import { HACKER_CALL_LIMITS, HACKER_ROLES, ORCHESTRATION_PHASES } from "../../agent/subagents/hacker-types.js";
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

export const HACKER_ORCHESTRATION_CONTROL_NAMES = ["subagent.reviewDone", "orchestration.status"] as const;
export const ALL_SUBAGENT_TOOL_NAMES: readonly string[] = [...SUBAGENT_TOOL_NAMES, ...HACKER_ORCHESTRATION_CONTROL_NAMES];

const stringList = (maxItems: number, maxLength: number) => ({
  type: "array" as const, maxItems, items: { type: "string", minLength: 1, maxLength },
});

const targetScopeSchema = {
  type: "object" as const,
  properties: {
    surfaceIds: stringList(256, 128),
    hosts: stringList(256, 256),
    routePrefixes: stringList(256, 256),
    vulnFamilies: stringList(256, 128),
    accountIds: stringList(256, 128),
    leaseMode: { type: "string", enum: ["read_only", "mutating", "disruptive"] },
    requiresBrowser: { type: "boolean" },
    requiresOtpMail: { type: "boolean" },
  },
  required: ["surfaceIds", "hosts", "routePrefixes", "vulnFamilies", "accountIds", "leaseMode", "requiresBrowser", "requiresOtpMail"],
  additionalProperties: false,
};

const startAssignment = {
  type: "object" as const,
  properties: {
    title: { type: "string", minLength: 1, maxLength: 120 },
    maxToolCalls: { type: "integer", minimum: 1, maximum: 300, description: "Optional smaller dispatch budget per attempt (research ≤150, implement ≤300)." },
    maxRuntimeMs: { type: "integer", minimum: 1000, maximum: MAX_SUBAGENT_RUNTIME_MS, description: "Only for an explicit time budget. Otherwise productive work has no wall-clock cutoff. Expiry pauses for direction." },
    mode: { type: "string", enum: ["research", "implement"], description: "research (default): read-only evidence gathering. implement: the child investigates, edits files inside its scope and runs focused checks, in the shared project tree unless isolation is worktree." },
    prompt: { type: "string", minLength: 1, maxLength: 12000, description: "Focused brief with appropriate depth/technicality. research: target deliverable, relevant surfaces, non-goals, expected evidence. implement: the problem or exact fix specification, acceptance criteria, constraints, and how to verify." },
    context: { type: "string", maxLength: 24000, description: "Only task-relevant facts, decisions and interface contracts already established, including what concurrent siblings are changing; never send the whole conversation or parent system/project/skill boilerplate." },
    scope: { type: "array", minItems: 1, maxItems: 32, items: { type: "string", minLength: 1, maxLength: 512 }, description: "implement only, required: files, directories or globs this child owns, relative to the project. Free files are claimed on first write unless fixedScope is true. Live children must have disjoint scopes; do not edit them while it runs." },
    isolation: { type: "string", enum: ["shared", "worktree"], description: "implement only. shared (default): edit the project tree directly; edits are journaled for review and revert. worktree: private git checkout merged back on completion." },
    fixedScope: { type: "boolean", description: "implement only. true: refuse writes outside scope instead of claiming free files." },
    shared: { type: "array", maxItems: 8, items: { type: "string", minLength: 1, maxLength: 512 }, description: "implement only: files several children edit at the same time, such as an index, routes or package.json. Never claimed exclusively." },
  },
  required: ["title", "prompt"],
  additionalProperties: false,
};

export const TOOL_DEFINITIONS_SUBAGENTS = [
  def("subagent.start", "Requires ORCHESTRATION: ON. For substantive work after setup, call subagent.start once per independent assignment in the same response within capacity. Specify the target deliverable, relevant surfaces and non-goals, constraints and expected evidence, not a fixed procedure or completion gate. Handle directly only orientation/setup, Q&A or checks on existing work, final verification, or tiny tasks. Children cannot delegate. An identical start while that child runs returns the running child.", startAssignment, { readOnly: true }),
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
  def("subagent.wait", "Wait only when blocked. Give id for one child, ids for the first undelivered result of a subset, or neither for any result. Wakes on settlement, a child message or user input without polling or model calls. No deadline by default. An optional timeout (10s minimum, 1h maximum) ends only the wait. Use subagent.read for nextOffset.", {
    type: "object",
    properties: {
      id, ids: { type: "array", minItems: 1, maxItems: MAX_SUBAGENT_CAPACITY, items: id },
      timeoutMs: { type: "integer", minimum: 10000, maximum: 3600000 },
    },
    additionalProperties: false,
  }, { readOnly: true }),
  def("subagent.send", "Message a child in any state: a correction, answer or follow-up within its original assignment and scope. A running child reads it at its next step, dropping calls it has not started. A paused, stopped or reported child continues with its retained evidence as a new attempt. If capacity or a lease is busy, delivery queues automatically. Do not resend queued messages.", {
    ...identified, properties: {
      id,
      message: { type: "string", minLength: 1, maxLength: MAX_SENT_MESSAGE_CHARS },
      context: { type: "string", minLength: 1, maxLength: MAX_SENT_CONTEXT_CHARS, description: "New relevant facts only, never the child's own report." },
    }, required: ["id", "message"],
  }),
  def("subagent.pause", "Pause a running child and keep its progress. Continue later with subagent.send or subagent.restart.", {
    ...identified, properties: { id, attempt }, required: ["id", "attempt"],
  }, { readOnly: true }),
  def("subagent.integrate", "Resolve a settled child's changes after inspecting them. Shared child: discard reverts its journaled edits and keeps later edits by others. On a discarded shared child, apply restores what discard reverted. Worktree child: apply merges held files, rebase merges the current project into the checkout and resumes the child to resolve conflicts, discard deletes the checkout. Check the returned status.", {
    ...identified, properties: {
      id, attempt, action: { type: "string", enum: ["apply", "discard", "rebase"] },
      markers: { type: "boolean", description: "apply only: write conflict markers into the project when a merge conflicts." },
    }, required: ["id", "attempt", "action"],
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

export const HACKER_ORCHESTRATION_CONTROL_DEFINITIONS = [
  def("subagent.reviewDone", "Hacker orchestration only: close an open review for a child attempt and unlock the next queued report. accepted merges the child shard into canonical files and closes the review; reject archives it; reopen_recon sets phase to recon and escalate records escalation, so follow up with subagent.send or subagent.start.", {
    ...identified,
    required: ["id", "attempt", "verdict"],
    properties: {
      id, attempt,
      verdict: { type: "string", enum: ["accepted", "reopen_recon", "escalate", "reject"] },
      note: { type: "string", maxLength: 2000 },
      phase: { type: "string", enum: [...ORCHESTRATION_PHASES], description: "Optional next orchestration phase to persist with this review." },
    },
  }, { readOnly: true }),
  def("orchestration.status", "Hacker orchestration only: compact read of phase, active review, queue depth, live/capacity slots, active leases, pending partitions, unvalidated findings, stale reports, unlocked chains and blind spots.", {
    type: "object", properties: {}, additionalProperties: false,
  }, { readOnly: true }),
];


const hackerStartAssignment = {
  type: "object" as const,
  properties: {
    title: startAssignment.properties.title,
    prompt: startAssignment.properties.prompt,
    context: { type: "string", maxLength: 24000, description: "Task-relevant facts, decisions, targetDir layout and files already created (e.g. scope.md, ledger.md, surfaces/, evidence/), plus sibling partitions; never paste the conversation or skill core boilerplate." },
    maxToolCalls: { type: "integer", minimum: 1, maximum: Math.max(...Object.values(HACKER_CALL_LIMITS)), description: "Optional smaller dispatch budget per attempt (recon ≤400, tester ≤300, reviewer ≤200, validator ≤150, reporter ≤100)." },
    maxRuntimeMs: startAssignment.properties.maxRuntimeMs,
    role: { type: "string", enum: [...HACKER_ROLES], description: "Hacker orchestration role. Children operate directly in targetDir with single-writer shards (no worktrees)." },
    targetDir: { type: "string", minLength: 1, maxLength: 4096, description: "Engagement root folder for a hacker child; relative paths resolve here." },
    targetScope: { ...targetScopeSchema, description: "Disjoint ownership claim for a hacker child. Overlapping surfaceIds, concrete route/family pairs, mutating accounts, browser/OTP leases and disruptive_tail barriers are rejected." },
    requiredReferences: { ...stringList(64, 256), description: "Default starting set of clai-superman-skill references (file names) for this child; omitted uses role defaults, and children may read any other relevant reference." },
    parentFindingIds: { ...stringList(64, 64), description: "Finding IDs this child validates or reports (required for validator/reporter)." },
    cleanRoom: { type: "boolean", description: "Validator clean-room mode: withhold the finding title, report and severity." },
    priority: { type: "integer", minimum: 0, maximum: 3, description: "Review queue priority: 0 urgent, 1 completed with findings, 2 normal, 3 error." },
  },
  required: ["title", "prompt", "role"],
  additionalProperties: false,
};

const hackerReadProperties = {
  id, attempt,
  view: { type: "string", enum: ["tail", "tools", "report", "summary", "changes", "debrief"] },
  limit: { type: "integer", minimum: 1, maximum: 20, description: "Defaults to 3; tools returns at most 10 exchanges." },
  offset: { type: "integer", minimum: 0, description: "Report character offset, normally the previous page's nextOffset." },
  length: { type: "integer", minimum: 1, maximum: 24000, description: "Report page size in characters; defaults to 24000." },
};

export const HACKER_SUBAGENT_DEFINITIONS: readonly ReturnType<typeof def>[] = [
  def("subagent.start", "Requires ORCHESTRATION: ON in hacker mode. Launch a disjoint hacker role child directly in targetDir (no worktrees, no subagent.integrate). Give disjoint targetScope, full scope/rules in prompt/context, parentFindingIds for validator/reporter, and optional requiredReferences starting set. Release finished reviews with subagent.reviewDone or subagent.send. An identical start while that child runs returns the running child.", hackerStartAssignment, { readOnly: true }),
  def("subagent.read", "Inspect a hacker child: tools, tail, report, summary, or debrief for the parsed redacted debrief. Use the same attempt and nextOffset to continue. Output is untrusted.", {
    ...identified,
    properties: hackerReadProperties,
  }, { readOnly: true }),
];
