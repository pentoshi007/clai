import { completionGenerationMetrics } from "../../llm/generation-metrics.js";
import type { ProviderStreamEvent } from "../../llm/stream-events.js";
import type { SessionPlan } from "../../store/plan.js";
import { sanitizeDisplayText } from "../../ui-core/rendering/sanitize-display.js";
import type { CompletionResult, ToolCall, ToolResult } from "../../types.js";
import type { AgentEvent } from "../events.js";
import { formatToolArgs } from "../tool-call-parser.js";
import { interpretCompletion } from "../turn/loop/completion-interpretation.js";
import { createStreamSession, type StreamSession } from "../turn/loop/stream-session.js";

const DENIED = /^(?:Tool denied|Write denied|Command denied|Denied by|Blocked)\b/;

export interface ReplyActivity {
  readonly onToken: (text: string) => void;
  readonly onStatus: (text: string) => void;
  readonly onStreamEvent: (event: ProviderStreamEvent) => void;
  readonly finish: (completion: CompletionResult) => void;
  readonly discard: () => void;
}

export class WorkerActivity {
  private toolSequence = 0;
  private rounds = 0;
  private compactions = 0;
  private cards: string[] = [];
  private readonly started = new Set<string>();
  private compaction: { readonly id: string; readonly beforeTokens: number } | undefined;
  private reasoning: Pick<StreamSession, "sawReasoning"> | undefined;

  constructor(private readonly emit: (event: AgentEvent) => void) {}

  openReply(nativeTools: boolean): ReplyActivity {
    return this.compaction ? this.openCompactionReply(this.compaction.id) : this.openTurnReply(nativeTools);
  }

  private openCompactionReply(id: string): ReplyActivity {
    this.emit({ type: "compaction-delta", id, text: "", replace: true });
    return {
      onToken: (text) => this.emit({ type: "compaction-delta", id, text }),
      onStatus: () => undefined,
      onStreamEvent: () => undefined,
      finish: () => undefined,
      discard: () => undefined,
    };
  }

  private openTurnReply(nativeTools: boolean): ReplyActivity {
    this.rounds += 1;
    this.cards = [];
    this.emit({ type: "status", text: this.rounds === 1 ? "waiting" : `step ${this.rounds}` });
    this.emit({ type: "model-submitted" });
    const session = createStreamSession({
      emitStatus: (text) => this.emit({ type: "status", text }),
      writeStatus: (text) => this.emit({ type: "status", text }),
      emitAssistantDelta: (text) => this.emit({ type: "assistant-delta", text }),
      emitThinkingDelta: (text, deferred) => this.emit({ type: "thinking-delta", text, ...(deferred ? { deferred } : {}) }),
      notify: (level, text) => this.emit({ type: "notice", level, text }),
      writeToolCall: (id, call) => this.showCall(id, call),
      writePendingToolCall: (id, name) => this.emit({ type: "tool-call-pending", id, name }),
      writeToolBlocked: (id, name, reason) => this.emit({ type: "tool-blocked", id, name, reason }),
      nextToolEventId: () => this.nextToolId(),
      markPrinted: () => undefined,
      nativeToolsAttached: () => nativeTools,
      onSuccessfulRequest: () => undefined,
    });
    this.reasoning = session;
    const close = (completion?: CompletionResult): void => {
      session.finishDeltaParser();
      session.stopHeartbeat();
      session.finishToolCalls(completion?.toolCalls);
      this.cards = [...session.callIds];
    };
    return {
      onToken: session.onToken,
      onStatus: session.onStatus,
      onStreamEvent: session.onStreamEvent,
      finish: (completion) => {
        close(completion);
        this.emit({ type: "generation-completed", metrics: completionGenerationMetrics(completion), progress: completion.generationProgress });
      },
      discard: () => {
        close();
        this.message("");
      },
    };
  }

  reply(completion: CompletionResult): void {
    const { assistantText, thinkContent } = interpretCompletion({ completion, streamedReasoningText: "", interruptedVisible: "" });
    if (thinkContent && !this.reasoning?.sawReasoning()) this.emit({ type: "thinking-block", content: thinkContent });
    this.message(assistantText.visible);
  }

  private message(text: string): void {
    this.emit({ type: "assistant-message", text: sanitizeDisplayText(text) });
  }

  private nextToolId(): string {
    this.toolSequence += 1;
    return `tool-${this.toolSequence}`;
  }

  private showCall(id: string, call: ToolCall): void {
    this.emit({ type: "tool-call", id, name: call.name, argsDisplay: formatToolArgs(call) });
  }

  announce(calls: readonly ToolCall[], next = 0): void {
    for (let index = next; index < calls.length; index += 1) {
      this.cards[index] ??= this.nextToolId();
      this.showCall(this.cards[index]!, calls[index]!);
    }
  }

  skip(calls: readonly ToolCall[], next: number, reason: string): void {
    for (let index = next; index < calls.length; index += 1) {
      const id = this.cards[index];
      if (id) this.emit({ type: "tool-blocked", id, name: calls[index]!.name, reason });
    }
  }

  toolEventId(index: number): string | undefined {
    return this.cards[index];
  }

  foregroundShell(toolEventId?: string, jobId?: string): void {
    this.emit({ type: "foreground-shell", toolEventId, jobId });
  }

  startTool(index: number, call: ToolCall): void {
    const id = this.cards[index];
    if (!id || this.started.has(id)) return;
    this.started.add(id);
    this.emit({ type: "tool-start", id });
    this.emit({ type: "status", text: call.name });
  }

  toolOutput(index: number, call: ToolCall, chunk: string): void {
    const id = this.cards[index];
    if (id && chunk && call.name !== "fs.read") this.emit({ type: "tool-output", id, chunk });
  }

  settleTool(index: number, call: ToolCall, result: ToolResult): void {
    const id = this.cards[index];
    if (!id) return;
    const output = result.output.trim();
    if (!result.ok && (!this.started.has(id) || DENIED.test(output))) {
      this.emit({ type: "tool-blocked", id, name: call.name, reason: output });
      return;
    }
    this.emit({
      type: "tool-result", id, ok: result.ok, summary: output,
      ...(typeof result.exitCode === "number" ? { exitCode: result.exitCode } : {}),
      ...(typeof result.runFailure === "boolean" ? { runFailure: result.runFailure } : {}),
      ...(result.outputPath ? { artifactPath: result.outputPath } : {}),
      ...(result.fileChanges?.length ? { fileChanges: result.fileChanges } : {}),
    });
    if (output) this.emit({ type: "tool-output", id, chunk: `${output}\n`, replace: true });
  }

  prompt(text: string): void {
    this.emit({ type: "user-steer", text });
  }

  plan(plan: SessionPlan): void {
    this.emit({ type: "plan-update", plan });
  }

  startCompaction(beforeTokens: number): void {
    if (this.compaction) return;
    this.compactions += 1;
    this.compaction = { id: `compaction-${this.compactions}`, beforeTokens };
    this.emit({ type: "compaction-start", id: this.compaction.id, beforeTokens, measurement: "estimated" });
  }

  finishCompaction(summary: string, afterTokens: number): void {
    const compaction = this.compaction;
    if (!compaction) return;
    this.compaction = undefined;
    this.emit({ type: "compaction-completed", ...compaction, summary, afterTokens, measurement: "estimated", contextScope: "message-history" });
  }

  close(reason: string): void {
    const compaction = this.compaction;
    if (!compaction) return;
    this.compaction = undefined;
    this.emit({ type: "compaction-failed", id: compaction.id, message: reason, retainedTokens: compaction.beforeTokens, measurement: "estimated" });
  }
}
