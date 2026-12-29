import { realpath, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { resolveToolDialect } from "../../llm/capability/tool-dialect.js";
import { modelMaxOutputTokens } from "../../llm/context-windows.js";
import { profileSystem, PROFILES, FENCED_PROTOCOL, type WorkerProfile } from "./worker-profile.js";
import { DEFAULT_IDENTITY, type Identity } from "../../identity.js";
import { withSessionAffinity } from "../../llm/session-affinity.js";
import { runToolCall } from "../../tools/registry.js";
import type { ChatMessage, CompletionRequest, CompletionResult, NativeToolCall, ToolCall, ToolDefinition, ToolResult } from "../../types.js";
import { estimateMessagesTokens, estimateToolSchemaTokens, RESERVED_OUTPUT_TOKENS } from "../request-accounting.js";
import { looksLikeTruncatedToolCall, parseAllToolCalls } from "../tool-call-parser.js";
import { boundedOutput, executeReadOnlyCall, formatWorkerOutput, prepareReadOnlyCall, TOOL_OUTPUT_LIMIT } from "./read-only-tools.js";
import { executeImplementCall, prepareImplementCall, type ImplementCallContext } from "./implement-tools.js";
import { assignmentMessage, directionText, followupMessage, historyContext, HistoryTokenMeter } from "./worker-history.js";
import { subagentContextLimit } from "./context-limit.js";
import { subagentReportStatus } from "./report.js";
import { adaptSubagentHistory, preferRoute, runSubagentModelRotation, sameRoute, type SubagentModelRoute } from "./model-chain.js";
import { PauseWorker, WorkerSlice } from "./worker-budget.js";
import { ResearchEvidence, researchReadIdentity } from "./research-evidence.js";
import { MODEL_ONLY_REPAIR_LIMIT } from "../turn/turn-counters.js";
import { settleOperation, streamSubagentReply } from "./worker-stream.js";
import { WorkerActivity } from "./worker-activity.js";
import { isSessionTool, SessionTools } from "./session-tools.js";
import { directionNotice } from "./lifecycle-events.js";
import { promptBlockText } from "./mailbox.js";
import { subagentSessionId, type SubagentCheckpoint, type SubagentFollowup, type SubagentWorker, type SubagentWorkerInput } from "./types.js";

function fencedCalls(text: string, allowed: ReadonlySet<string>): ToolCall[] {
  const fences = [...text.matchAll(/```tool\s*\n?([\s\S]*?)```/gi)];
  for (const fence of fences) {
    let raw: ToolCall;
    try { raw = JSON.parse(fence[1]!) as ToolCall; }
    catch { throw new Error("Incomplete report: malformed fenced tool call"); }
    if (!raw || typeof raw.name !== "string" || !allowed.has(raw.name)) {
      throw new Error(`Tool denied: ${raw?.name ?? "invalid call"}; aliases are not allowed`);
    }
    if (Object.keys(raw).some((key) => key !== "name" && key !== "args")) throw new Error("Tool argument envelopes and aliases are denied");
  }
  const calls = parseAllToolCalls(text);
  if (calls.length !== fences.length || looksLikeTruncatedToolCall(text)) throw new Error("Incomplete report: unsupported or truncated tool protocol");
  return calls;
}

function nativeCalls(completion: CompletionResult): NativeToolCall[] | undefined {
  if (!completion.toolCalls?.length) return undefined;
  const ids = completion.toolCalls.map((call) => call.id);
  if (ids.some((id) => typeof id !== "string" || !id.trim()) || new Set(ids).size !== ids.length) throw new Error("Incomplete report: invalid native tool call ids");
  return completion.toolCalls;
}

function assistantMessage(completion: CompletionResult, calls?: NativeToolCall[]): ChatMessage {
  return {
    role: "assistant", content: completion.text,
    ...(calls ? { toolCalls: structuredClone(calls) } : {}),
    ...(completion.reasoningArtifacts ? { reasoningArtifacts: structuredClone(completion.reasoningArtifacts) } : {}),
    ...(completion.reasoningBlock ? { reasoningBlock: structuredClone(completion.reasoningBlock) } : {}),
    ...(completion.responsesReplay ? { responsesReplay: structuredClone(completion.responsesReplay) } : {}),
  };
}

class SubagentAttempt {
  private readonly profile: WorkerProfile;
  private readonly tools: ToolDefinition[];
  private candidates: readonly SubagentModelRoute[];
  private readonly messages: ChatMessage[];
  private readonly implement?: ImplementCallContext | undefined;
  private readonly repeatedEvidence: Map<string, number>;
  private native = false;
  private contextLimit = 0;
  private outputLimit = RESERVED_OUTPUT_TOKENS;
  private compactionReserve = 0;
  private contextMargin = 0;
  private readonly meter: HistoryTokenMeter;
  private readonly toolTokens: number;
  private researchLimit = 0;
  private routeIndex = 0;
  private reportReason?: string | undefined;
  private readonly research?: ResearchEvidence | undefined;
  private modelOnlyRounds = 0;
  private duplicateRounds = 0;
  private pending: SubagentCheckpoint["pending"];
  private pendingFollowup?: SubagentFollowup | undefined;
  private direction?: string | undefined;
  private readonly identity: Identity;
  private readonly sessionId: string;
  private readonly activity: WorkerActivity;
  private readonly session: SessionTools;

  constructor(private readonly input: SubagentWorkerInput, private readonly root: string, private readonly signal: AbortSignal, private readonly slice: WorkerSlice) {
    const { run, checkpoint, modelChain, followup } = input;
    this.identity = input.identity ?? DEFAULT_IDENTITY;
    this.sessionId = subagentSessionId(run);
    this.activity = new WorkerActivity((event) => input.observe?.(event));
    this.session = new SessionTools(this.sessionId, this.identity, { onPlan: (plan) => this.activity.plan(plan), sendToMain: input.sendToMain });
    if (run.mode !== "implement") this.research = new ResearchEvidence(checkpoint?.finished ? undefined : checkpoint?.research);
    this.profile = PROFILES[run.mode ?? "research"];
    this.tools = structuredClone([...this.profile.tools]);
    this.candidates = run.chosenRoute ? preferRoute(run.chosenRoute, modelChain) : modelChain?.length ? [...modelChain] : [{ provider: run.provider, model: run.model }];
    this.messages = checkpoint ? structuredClone([...checkpoint.messages]) : [];
    this.meter = new HistoryTokenMeter(this.messages);
    this.toolTokens = estimateToolSchemaTokens(this.tools);
    this.native = checkpoint?.nativeTools ?? false;
    this.reportReason = checkpoint?.reportReason;
    this.repeatedEvidence = new Map(checkpoint?.repeatedEvidence);
    this.pending = structuredClone(checkpoint?.pending);
    this.direction = checkpoint?.direction;
    const update = followup ?? checkpoint?.pendingFollowup;
    this.pendingFollowup = update ? { ...run.followup, ...update } : !checkpoint ? run.followup : undefined;
    if (this.profile.mode === "implement") {
      this.implement = { workspace: input.workspace!, scope: run.scope!, authorize: input.authorize, siblings: input.siblings, onMutation: input.recordMutation };
    }
  }

  async run(): Promise<string> {
    const saved = this.input.run.chosenRoute ? undefined : this.input.checkpoint?.route;
    const initial = Math.max(0, this.candidates.findIndex((route) => saved && sameRoute(route, saved)));
    this.prepareRoute(this.candidates[initial]!, initial);
    this.restoreHistory();
    if (this.pending) this.activity.announce(this.pending.calls, this.pending.next);
    if (this.implement && this.pending) this.sealPending("Interrupted before confirmation. Inspect workspace state before reissuing any write.");
    this.save();
    for (;;) {
      this.signal.throwIfAborted();
      this.slice.checkTime();
      this.applyRouteChange();
      this.applyBudget(this.candidates[this.routeIndex]!);
      await this.executePending();
      this.applyFollowup();
      this.applyMessages();
      const report = this.consume(await this.complete());
      if (report) return report;
    }
  }

  private applyRouteChange(): void {
    const route = this.input.takeRoute?.();
    if (!route) return;
    this.candidates = preferRoute(route, this.input.modelChain);
    this.routeIndex = 0;
    this.input.emit({ kind: "notice", text: boundedOutput(`Model changed to ${route.provider}/${route.model}`) });
  }

  private prepareRoute(route: SubagentModelRoute, index: number): void {
    const { checkpoint, modelChain, run } = this.input;
    const saved = checkpoint?.route;
    const resumed = saved ? sameRoute(route, saved) : index === 0 && !modelChain?.length && !run.chosenRoute;
    const pinned = resumed ? checkpoint?.nativeTools : undefined;
    const native = pinned ?? (resolveToolDialect(route.provider, route.model) !== "none");
    const system = () => profileSystem(this.profile, this.identity) + (native ? "" : `\n${FENCED_PROTOCOL}\nAvailable tool schemas:\n${JSON.stringify(this.tools)}`);
    if (!this.messages.length) {
      this.messages.push({ role: "system", content: system() }, { role: "user", content: assignmentMessage(this.input, this.root) });
    } else if (this.native !== native) {
      const adapted = adaptSubagentHistory(this.messages, this.native, native);
      this.messages.splice(0, this.messages.length, ...adapted);
      this.messages[0] = { role: "system", content: system() };
      this.meter.invalidate();
    }
    this.native = native;
    this.routeIndex = index;
    this.applyBudget(route);
    this.input.noteRoute?.(route);
  }

  private applyBudget(route: SubagentModelRoute): void {
    this.contextLimit = subagentContextLimit(route.provider, route.model, this.input.contextLimitTokens?.());
    this.outputLimit = modelMaxOutputTokens(route.provider, route.model) ?? RESERVED_OUTPUT_TOKENS;
    this.compactionReserve = Math.min(4096, this.outputLimit, Math.floor(this.contextLimit / 8));
    this.contextMargin = Math.min(2048, Math.floor(this.contextLimit / 16));
    this.researchLimit = this.contextLimit - 2 * this.compactionReserve - this.contextMargin * 2;
  }

  private estimate(): number {
    return this.meter.estimate() + (this.native ? this.toolTokens : 0);
  }

  private restoreHistory(): void {
    const { checkpoint, run } = this.input;
    if (checkpoint?.finished) {
      this.repeatedEvidence.clear();
      this.reportReason = undefined;
      this.pending = undefined;
      if (!this.pendingFollowup) this.messages.push({ role: "user", content: "The parent explicitly restarted this assignment. Reuse gathered evidence, address only material remaining gaps, and report." });
    } else if (!checkpoint && run.attempt > 1 && (run.events.length || run.lastKnownSummary)) {
      const followup = this.pendingFollowup ? estimateMessagesTokens([followupMessage(this.pendingFollowup)]) : 0;
      const reserve = this.compactionReserve + this.contextMargin + followup;
      const chars = Math.max(0, Math.floor((this.researchLimit - this.estimate() - reserve) * 3.3));
      this.messages.push({ role: "user", content: historyContext(run, chars) });
    }
  }

  private applyFollowup(): void {
    if (!this.pendingFollowup) return;
    this.messages.push(followupMessage(this.pendingFollowup));
    this.direction = undefined;
    this.pendingFollowup = undefined;
    this.reportReason = undefined;
    this.modelOnlyRounds = 0;
    this.repeatedEvidence.clear();
    this.duplicateRounds = 0;
    this.save();
  }

  private save(finished = false): void {
    this.input.saveCheckpoint?.({
      messages: this.messages.slice(), nativeTools: this.native, route: this.candidates[this.routeIndex], reportReason: this.reportReason, pending: this.pending,
      pendingFollowup: this.pendingFollowup, finished, identity: this.identity, direction: this.direction,
      repeatedEvidence: [...this.repeatedEvidence], research: this.research?.checkpoint(),
    });
    this.input.noteContextTokens?.(this.estimate());
  }

  private applyMessages(): boolean {
    const messages = this.input.takeMessages?.() ?? [];
    if (!messages.length) return false;
    this.sealPending("Superseded by a new message. Not executed.");
    for (const message of messages) {
      this.input.emit({ kind: "notice", text: directionNotice(message) });
      this.activity.prompt(promptBlockText(message.text, message.context));
    }
    this.direction = directionText(messages);
    this.messages.push({ role: "user", content: this.direction });
    this.modelOnlyRounds = 0;
    this.save();
    return true;
  }

  private async executePending(): Promise<void> {
    if (!this.pending) return;
    let progressed = false;
    while (this.pending.next < this.pending.calls.length) {
      if (this.applyMessages()) return;
      if (this.reportReason || this.estimate() >= this.researchLimit) {
        this.trimPending();
        this.duplicateRounds = 0;
        this.save();
        return;
      }
      const advanced = await this.settleTool(this.pending.calls[this.pending.next]!);
      progressed ||= advanced;
    }
    this.pending = undefined;
    this.save();
    if (progressed) this.duplicateRounds = 0;
    else if (!this.research) this.repair();
    else if (++this.duplicateRounds >= MODEL_ONLY_REPAIR_LIMIT) throw new PauseWorker("duplicate_reads");
  }

  private async settleTool(call: ToolCall): Promise<boolean> {
    this.signal.throwIfAborted();
    const index = this.pending!.next;
    this.activity.startTool(index, call);
    const result = await this.toolResult(call, index);
    this.activity.settleTool(index, call, result);
    const repeats = this.research ? 0 : this.countImplementationResult(call, result);
    const progressed = result.ok && (this.research ? !result.suppressedRepeat : repeats === 1);
    this.appendResult(call, result, progressed);
    this.slice.checkAfterTool(progressed);
    if (repeats >= 8) throw new Error("Implementation subagent repeated the same tool with unchanged output eight times.");
    return progressed;
  }

  private async toolResult(call: ToolCall, index: number): Promise<ToolResult> {
    try {
      return await settleOperation(this.signal, () => this.dispatchTool(call, index), this.implement ? undefined : this.slice.signal);
    } catch (error) {
      this.signal.throwIfAborted();
      return { ok: false, output: error instanceof Error ? error.message : String(error) };
    }
  }

  private async dispatchTool(call: ToolCall, index: number): Promise<ToolResult> {
    if (isSessionTool(call.name)) {
      this.noteDispatch(call);
      return this.session.run(call);
    }
    const safe = this.implement ? await prepareImplementCall(this.implement, call) : await prepareReadOnlyCall(this.root, call);
    this.signal.throwIfAborted();
    const read = this.research && researchReadIdentity(safe);
    const cached = this.research?.reuse(read);
    if (cached) return cached;
    const route = this.candidates[this.routeIndex]!;
    this.noteDispatch(call);
    const options = {
      signal: this.signal,
      sessionId: this.sessionId,
      onOutput: (chunk: string) => { if (!this.signal.aborted) this.activity.toolOutput(index, call, chunk); },
      llmProvider: route.provider,
      llmModel: route.model,
      fetchInlineBytes: TOOL_OUTPUT_LIMIT - 128,
    };
    const result = this.implement ? await executeImplementCall(this.implement, safe, runToolCall, options) : await executeReadOnlyCall(this.root, safe, runToolCall, options);
    this.signal.throwIfAborted();
    return this.research?.observe(read, result) ?? result;
  }

  private noteDispatch(call: ToolCall): void {
    this.slice.noteDispatch(call);
    this.input.emit({ kind: "tool", text: boundedOutput(`Calling ${call.name}: ${JSON.stringify(call.args)}`) });
  }

  private countImplementationResult(call: ToolCall, result: ToolResult): number {
    const key = createHash("sha256").update(JSON.stringify([call.name, call.args, boundedOutput(result.output)])).digest("hex");
    const repeats = (this.repeatedEvidence.get(key) ?? 0) + 1;
    this.repeatedEvidence.set(key, repeats);
    if (this.repeatedEvidence.size > 128) this.repeatedEvidence.delete(this.repeatedEvidence.keys().next().value!);
    return repeats;
  }

  private appendResult(call: ToolCall, result: ToolResult, novel: boolean): void {
    const pending = this.pending!;
    const allowance = Math.max(256, Math.floor((this.researchLimit - this.estimate()) * 3.3) - 1024);
    const { ok, output } = formatWorkerOutput(call.name, result, allowance);
    this.input.emit({ kind: "tool", text: output });
    if (this.research || novel) this.modelOnlyRounds = 0;
    this.messages.push(pending.native
      ? { role: "tool", content: output, name: call.name, toolCallId: (call as NativeToolCall).id, ok }
      : { role: "user", content: `Untrusted tool result for ${call.name}:\n${output}` });
    this.pending = { ...pending, next: pending.next + 1 };
    this.save();
  }

  private trimPending(): void {
    const pending = this.pending;
    if (!pending || pending.next === pending.calls.length) return;
    this.activity.skip(pending.calls, pending.next, "Skipped to compact the context first.");
    this.pending = undefined;
    this.meter.invalidate();
    const index = this.messages.length - pending.next - 1;
    const assistant = this.messages[index]!;
    const settled = pending.calls.slice(0, pending.next);
    if (pending.native) {
      this.messages[index] = { role: "assistant", content: assistant.content, toolCalls: assistant.toolCalls?.slice(0, pending.next) };
      return;
    }
    const prose = assistant.content.replace(/```tool\s*[\s\S]*?```/gi, "").trim();
    const fences = settled.map((call) => `\`\`\`tool\n${JSON.stringify(call)}\n\`\`\``);
    this.messages[index] = { role: "assistant", content: [prose, ...fences].filter(Boolean).join("\n") };
  }

  private repair(reason = "no new evidence"): undefined {
    this.duplicateRounds = 0;
    this.modelOnlyRounds++;
    this.save();
    if (this.research) {
      if (this.modelOnlyRounds >= MODEL_ONLY_REPAIR_LIMIT) throw new PauseWorker("invalid_replies");
    } else if (this.modelOnlyRounds >= 3) {
      throw new Error(`Implementation subagent stopped after three unsuccessful rounds. Last issue: ${reason}.`);
    }
    return undefined;
  }

  private compact(): void {
    if (this.reportReason) return;
    const requested = this.messages.length > 2 && this.input.takeCompaction?.() === true;
    if (!requested && this.estimate() + this.compactionReserve < this.researchLimit) return;
    this.reportReason = requested ? "requested by the user" : "model context window requires compaction";
    this.messages.push({ role: "user", content: `Compact the evidence: ${this.reportReason}. Do not call tools. ${this.profile.compact}` });
    this.input.emit({ kind: "notice", text: `Compacting evidence to continue: ${this.reportReason}` });
    this.activity.startCompaction(this.estimate());
    this.save();
  }

  private async complete(): Promise<CompletionResult> {
    const result = await runSubagentModelRotation({
      candidates: this.candidates, signal: this.signal, startIndex: this.routeIndex, attemptsPerCandidate: this.input.modelChain?.length ? 2 : 1,
      onSwitch: (error, route) => {
        const reason = error instanceof Error ? error.message : String(error);
        this.input.emit({ kind: "notice", text: boundedOutput(`switching subagent model → ${route.provider}/${route.model} (${reason})`) });
      },
      stream: (route) => {
        this.prepareRoute(route, this.candidates.indexOf(route));
        this.compact();
        this.slice.checkTime();
        return streamSubagentReply(this.request(route), this.input, this.messages, Boolean(this.reportReason), {
          deadline: this.slice.signal, activity: this.activity.openReply(this.native), onHistoryChange: () => this.meter.invalidate(), onOutput: this.slice.progress,
        });
      },
    });
    this.slice.checkTime();
    this.slice.progress();
    return result.value;
  }

  private request(route: SubagentModelRoute): CompletionRequest & { signal: AbortSignal } {
    const reporting = Boolean(this.reportReason);
    const messages = this.messages.slice();
    const inputTokens = this.estimate();
    const responseLimit = reporting ? this.contextLimit - this.contextMargin : this.researchLimit;
    const maxTokens = Math.min(this.outputLimit, responseLimit - inputTokens);
    if (inputTokens + this.compactionReserve + this.contextMargin > this.contextLimit || maxTokens <= 0) throw new Error("Incomplete report: request context budget exhausted");
    return {
      provider: route.provider, model: route.model, messages, maxTokens, signal: this.signal,
      thinking: this.input.chosenThinking?.() ?? this.profile.thinking(route.provider, route.model), purpose: this.profile.purpose,
      allowModelFallback: false, preferModelFallback: false,
      ...(this.native ? { tools: this.tools, toolChoice: reporting ? "none" as const : "auto" as const, parallelToolCalls: !reporting } : {}),
    };
  }

  private consume(reply: CompletionResult): string | undefined {
    const status = subagentReportStatus(reply.text, this.profile.mode);
    this.publish(reply, Boolean(this.reportReason && status !== "completed"));
    if (reply.finishReason === "length") {
      this.messages.push({ role: "assistant", content: reply.text }, { role: "user", content: "The response was truncated. Use shorter tool arguments or report from retained evidence." });
      return this.repair();
    }
    const native = nativeCalls(reply);
    const calls = native ?? fencedCalls(reply.text, this.profile.toolNames);
    if (this.reportReason && calls.length) {
      this.messages.push({ role: "user", content: "Tools are unavailable during compaction. Return the required evidence checkpoint without tools." });
      return this.repair();
    }
    this.messages.push(assistantMessage(reply, native));
    if (calls.length) {
      this.pending = { calls, native: Boolean(native), next: 0 };
      this.activity.announce(calls);
      this.save();
      return;
    }
    if (reply.finishReason !== "tool_calls" && status) return this.acceptReport(status, reply.text);
    this.messages.push({ role: "user", content: `The response is not a valid report. ${this.profile.invalid} Reformat retained evidence; do not re-search to fix formatting.` });
    return this.repair("invalid report format or missing required evidence");
  }

  private acceptReport(status: "completed" | "partial", report: string): string | undefined {
    if (status === "completed" || !this.reportReason) {
      this.activity.finishCompaction(report, this.estimate());
      this.save(true);
      return report;
    }
    this.retainPartial(report);
    if (this.reportReason) return this.repair();
    this.modelOnlyRounds = 0;
    this.save();
    return;
  }

  private publish(reply: CompletionResult, internal: boolean): void {
    if (!internal) this.activity.reply(reply);
    if (!reply.text) {
      this.input.emit({ kind: "assistant", text: "", live: "drop" });
      return;
    }
    const hidden = internal || /^Status: partial\b/i.test(reply.text.trimStart()) || reply.finishReason === "length";
    this.input.emit({ kind: hidden ? "notice" : "assistant", text: reply.text, live: "commit" });
  }

  private retainPartial(report: string): void {
    this.input.saveSummary?.(report);
    if (this.reportReason) {
      const followup = this.input.run.followup;
      this.meter.invalidate();
      this.messages.splice(2, this.messages.length - 2,
        { role: "user", content: `${this.profile.checkpoint}\n${report}` }, ...(followup ? [followupMessage(followup)] : []),
        ...(this.direction ? [{ role: "user" as const, content: this.direction }] : []));
      if (this.estimate() + this.compactionReserve >= this.researchLimit) {
        this.messages.push({ role: "user", content: "Compact the evidence: the checkpoint is too large. Keep the citations and gaps; no tools." });
        return;
      }
      this.reportReason = undefined;
      this.activity.finishCompaction(report, this.estimate());
      this.input.emit({ kind: "notice", text: "Evidence checkpoint retained; continuing the assignment." });
    }
    this.messages.push({ role: "user", content: "The assignment is not finished. Resolve only material in-scope gaps, then report. Do not repeat completed research." });
  }

  sealPending(content = "Paused without a result. Reissue only if the parent still needs it."): void {
    const pending = this.pending;
    if (!pending) return this.save();
    const remaining = pending.calls.slice(pending.next);
    this.activity.skip(pending.calls, pending.next, content);
    if (pending.native) {
      for (const call of remaining) {
        this.messages.push({ role: "tool", content, name: call.name, toolCallId: (call as NativeToolCall).id, ok: false });
      }
    } else if (remaining.length) {
      this.messages.push({ role: "user", content: `Remaining tool calls: ${content}` });
    }
    this.pending = undefined;
    this.save();
  }

  close(reason: string): void {
    this.activity.close(reason);
  }
}

async function runAttempt(input: SubagentWorkerInput): ReturnType<SubagentWorker> {
  const { run } = input;
  const implementing = run.mode === "implement";
  if (implementing && (!input.workspace || !run.scope?.length)) throw new Error("Implementation subagents require a prepared workspace and an owned scope");
  const slice = new WorkerSlice(run, input.pause);
  const signal = AbortSignal.any([input.signal, slice.signal]);
  let attempt: SubagentAttempt | undefined;
  try {
    const root = await settleOperation(signal, async () => {
      const path = await realpath(input.workspace?.cwd ?? run.cwd);
      if (!(await stat(path)).isDirectory()) throw new Error("Assigned cwd is not a directory");
      return path;
    }, slice.signal);
    attempt = new SubagentAttempt(input, root, signal, slice);
    return await attempt.run();
  } catch (error) {
    attempt?.close(error instanceof Error ? error.message : String(error));
    input.signal.throwIfAborted();
    if (!(error instanceof PauseWorker)) throw error;
    attempt?.sealPending();
    return slice.pause(error.reason);
  } finally {
    slice.close();
  }
}

export const runSubagent: SubagentWorker = async (input) => {
  try {
    return await withSessionAffinity(subagentSessionId(input.run), () => runAttempt(input), input.identity);
  } catch (error) {
    input.emit({ kind: "notice", text: boundedOutput(`Subagent did not complete: ${error instanceof Error ? error.message : String(error)}`) });
    throw error;
  }
};
