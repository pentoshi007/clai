import type { AgentEvent } from "../../agent/events.js";
import { addGenerationMetrics, type GenerationMetrics } from "../../llm/generation-metrics.js";
import {
  asPlanId,
  asToolCallId,
  type AnyAppEvent,
  type AppEventPayloads,
  type AppEventType,
  type TurnId,
} from "../events/app-event.js";
import type { OutputSpool } from "../events/event-buffer.js";
import { readArtifactTail } from "../events/artifact-output.js";
import type { EventSequencer } from "../events/sequencer.js";
import { isQuietMetaTool, shouldHideQuietMetaToolInChat } from "./quiet-meta-tools.js";
import { TURN_END_TOOL_NAME } from "../../agent/turn-end.js";

const STEP_STATUS = /^step (\d+)$/;

type BufferedMetaTool = {
  name: string;
  argsDisplay: string;
  outputRef?: ReturnType<OutputSpool["append"]> | undefined;
};

export class AgentEventAdapter {
  private turnId: TurnId | undefined;
  private reasoningSpan = 0;
  private reasoningSpanOpen = false;
  private generationStartSequence: number | undefined;
  private deferredReasoningText: string | undefined;
  private generation: GenerationMetrics | null | undefined;
  private readonly bufferedMetaTools = new Map<string, BufferedMetaTool>();
  private readonly bufferedTurnEnds = new Set<string>();

  constructor(
    private readonly sequencer: EventSequencer,
    private readonly spool: OutputSpool,
    private readonly emit: (event: AnyAppEvent) => void,
    private readonly getAbortReason?: () => string | undefined,
  ) {}

  setTurn(turnId: TurnId | undefined): void {
    if (this.turnId !== turnId) {
      this.bufferedMetaTools.clear();
      this.bufferedTurnEnds.clear();
      this.reasoningSpan = 0;
      this.reasoningSpanOpen = false;
      this.generationStartSequence = undefined;
      this.deferredReasoningText = undefined;
      this.generation = undefined;
    }
    this.turnId = turnId;
  }

  private currentReasoningId(): string {
    if (!this.reasoningSpanOpen) {
      this.reasoningSpan += 1;
      this.reasoningSpanOpen = true;
    }
    return `reasoning-${this.reasoningSpan}`;
  }

  private closeReasoningSpan(): void {
    this.reasoningSpanOpen = false;
  }

  private ingestPendingTool(event: Extract<AgentEvent, { type: "tool-call-pending" }>): void {
    const reasoningId = this.reasoningSpanOpen ? this.currentReasoningId() : undefined;
    this.closeReasoningSpan();
    if (isQuietMetaTool(event.name) || event.name === TURN_END_TOOL_NAME) {
      if (reasoningId) {
        this.push("thinking-block", { messageId: this.sequencer.ids.message(), reasoningId, content: "" });
      }
      return;
    }
    this.push("tool-call", {
      toolCallId: this.toolCallId(event.id), name: event.name, argsDisplay: "", pending: true,
    });
  }

  private ingestThinkingDelta({ text, deferred }: Extract<AgentEvent, { type: "thinking-delta" }>): void {
    const reasoningId = this.currentReasoningId();
    if (!deferred) {
      this.push("thinking-delta", { text, reasoningId });
      return;
    }
    this.deferredReasoningText = text.trim();
    this.closeReasoningSpan();
    this.push("thinking-block", {
      messageId: this.sequencer.ids.message(),
      reasoningId,
      content: text,
      beforeOutput: {
        afterSequence: this.generationStartSequence ?? this.sequencer.current,
        ...(deferred.kind === "private" ? { privateReasoningTokens: deferred.tokens } : {}),
      },
    });
  }

  ingest(event: AgentEvent): void {
    if (event.type === "tool-call-pending") return this.ingestPendingTool(event);
    switch (event.type) {
      case "model-submitted":
        this.generationStartSequence = this.sequencer.current;
        this.deferredReasoningText = undefined;
        return;
      case "user-steer":
        this.closeReasoningSpan();
        this.push("user-steer", {
          text: event.text,
          ...(event.displayPrompt !== undefined
            ? { displayPrompt: event.displayPrompt }
            : {}),
        });
        return;
      case "turn-start":
        this.push("turn-started", {
          prompt: event.prompt,
          ...(event.displayPrompt !== undefined
            ? { displayPrompt: event.displayPrompt }
            : {}),
        });
        return;
      case "status": {
        const match = STEP_STATUS.exec(event.text);
        this.push("status", {
          text: event.text,
          step: match ? Number(match[1]) : undefined,
        });
        return;
      }
      case "token-usage":
        this.push("token-usage", {
          promptTokens: event.usage.promptTokens,
          completionTokens: event.usage.completionTokens,
          totalTokens: event.usage.totalTokens,
          exact: event.usage.exact,
          ...(event.usage.promptTokensKnown === false
            ? { promptTokensKnown: false }
            : {}),
          ...(event.usage.promptTokensSource
            ? { promptTokensSource: event.usage.promptTokensSource }
            : {}),
          ...(event.usage.contextWindowTokens !== undefined
            ? { contextWindowTokens: event.usage.contextWindowTokens }
            : {}),
          ...(event.usage.cachedPromptTokens !== undefined
            ? { cachedPromptTokens: event.usage.cachedPromptTokens }
            : {}),
          ...(event.usage.cacheCreationTokens !== undefined
            ? { cacheCreationTokens: event.usage.cacheCreationTokens }
            : {}),
          ...(event.usage.uncachedPromptTokens !== undefined
            ? { uncachedPromptTokens: event.usage.uncachedPromptTokens }
            : {}),
          ...(event.usage.reasoningTokens !== undefined
            ? { reasoningTokens: event.usage.reasoningTokens }
            : {}),
          ...(event.usage.charges ? { charges: event.usage.charges } : {}),
          ...(event.model !== undefined ? { model: event.model } : {}),
          ...(event.provider !== undefined ? { provider: event.provider } : {}),
          ...(event.api !== undefined ? { api: event.api } : {}),
          ...(event.attempt?.kind === "generation"
            ? { attempt: event.attempt }
            : {}),
          ...(event.auxiliary ? { auxiliary: true as const } : {}),
        });
        return;
      case "thinking-delta":
        return this.ingestThinkingDelta(event);
      case "thinking-block": {
        if (event.content.trim() === this.deferredReasoningText) return;
        const reasoningId = this.currentReasoningId();
        this.closeReasoningSpan();
        this.push("thinking-block", {
          messageId: this.sequencer.ids.message(),
          content: event.content,
          reasoningId,
        });
        return;
      }
      case "assistant-delta":
        this.closeReasoningSpan();
        this.push("assistant-delta", { text: event.text });
        return;
      case "assistant-message":
        this.closeReasoningSpan();
        this.push("assistant-message", {
          messageId: this.sequencer.ids.message(),
          text: event.text,
        });
        return;
      case "notice":
        this.push("notice", { level: event.level, text: event.text });
        return;
      case "tool-call": {
        this.closeReasoningSpan();
        const toolCallId = this.toolCallId(event.id);
        if (event.name === TURN_END_TOOL_NAME) {
          this.bufferedTurnEnds.add(toolCallId);
          return;
        }
        if (isQuietMetaTool(event.name)) {
          this.bufferedMetaTools.set(toolCallId, {
            name: event.name,
            argsDisplay: event.argsDisplay,
          });
          return;
        }
        this.push("tool-call", {
          toolCallId,
          name: event.name,
          argsDisplay: event.argsDisplay,
        });
        return;
      }
      case "tool-start": {
        const toolCallId = this.toolCallId(event.id);
        if (this.bufferedTurnEnds.has(toolCallId) || this.bufferedMetaTools.has(toolCallId)) return;
        this.push("tool-started", {
          toolCallId,
        });
        return;
      }
      case "foreground-shell":
        this.push("foreground-shell", {
          toolEventId: event.toolEventId,
          jobId: event.jobId,
        });
        return;
      case "tool-output": {
        const id = this.toolCallId(event.id);
        const ref = event.replace
          ? this.spool.replace(id, event.chunk)
          : this.spool.append(id, event.chunk);
        if (this.bufferedTurnEnds.has(id)) return;
        const buffered = this.bufferedMetaTools.get(id);
        if (buffered) {
          buffered.outputRef = ref;
          return;
        }
        this.push("tool-output", { ref });
        return;
      }
      case "tool-result": {
        const toolCallId = this.toolCallId(event.id);
        if (event.artifactPath) {
          const path = event.artifactPath;
          this.spool.retainArtifact(toolCallId, () => readArtifactTail(path));
        }
        if (this.bufferedTurnEnds.delete(toolCallId)) {
          if (!event.ok) {
            this.push("notice", {
              level: "warn",
              text: event.summary.split("\n")[0]?.trim() || "turn.end rejected",
            });
          }
          return;
        }
        const buffered = this.bufferedMetaTools.get(toolCallId);
        if (buffered) {
          const status = event.ok ? "ok" : "failed";
          if (event.ok || shouldHideQuietMetaToolInChat(buffered.name, status)) {
            this.bufferedMetaTools.delete(toolCallId);
            return;
          }
          this.flushBufferedMetaTool(toolCallId, buffered);
        }
        this.push("tool-result", {
          toolCallId,
          ok: event.ok,
          exitCode: event.exitCode,
          ...(event.runFailure !== undefined
            ? { runFailure: event.runFailure }
            : {}),
          summary: event.summary,
          artifactPath: event.artifactPath,
          ...(event.fileChanges ? { fileChanges: event.fileChanges } : {}),
        });
        return;
      }
      case "tool-blocked": {
        const toolCallId = this.toolCallId(event.id);
        if (this.bufferedTurnEnds.delete(toolCallId)) {
          this.push("notice", { level: "warn", text: event.reason });
          return;
        }
        const buffered = this.bufferedMetaTools.get(toolCallId);
        if (buffered) {
          if (shouldHideQuietMetaToolInChat(buffered.name, "blocked")) {
            this.bufferedMetaTools.delete(toolCallId);
            return;
          }
          this.flushBufferedMetaTool(toolCallId, buffered);
        }
        this.push("tool-blocked", {
          toolCallId,
          name: event.name,
          reason: event.reason,
        });
        return;
      }
      case "plan-update":
        this.push("plan-updated", {
          planId: asPlanId(event.plan.sessionId),
          plan: event.plan,
        });
        return;
      case "plan-cleared":
        this.push("plan-cleared", {
          planId: asPlanId(event.sessionId),
        });
        return;
      case "confirm-request":
        this.push("confirm-requested", {
          requestId: event.id,
          kind: event.kind,
          prompt: event.prompt,
        });
        return;
      case "compaction-start":
        this.push("compaction-started", {
          compactionId: event.id,
          beforeTokens: event.beforeTokens,
          ...(event.measurement ? { measurement: event.measurement } : {}),
        });
        return;
      case "compaction-delta":
        this.push("compaction-delta", {
          compactionId: event.id,
          text: event.text,
          ...(event.replace ? { replace: true } : {}),
        });
        return;
      case "compaction-completed":
        this.push("compaction-completed", {
          compactionId: event.id,
          summary: event.summary,
          beforeTokens: event.beforeTokens,
          ...(event.afterTokens !== undefined
            ? { afterTokens: event.afterTokens }
            : {}),
          ...(event.measurement ? { measurement: event.measurement } : {}),
          contextScope: event.contextScope,
        });
        return;
      case "compaction-failed":
        this.push("compaction-failed", {
          compactionId: event.id,
          message: event.message,
          retainedTokens: event.retainedTokens,
          ...(event.measurement ? { measurement: event.measurement } : {}),
        });
        return;
      case "compacted":
        this.push("compacted", {
          summary: event.summary,
          beforeTokens: event.beforeTokens,
          afterTokens: event.afterTokens,
        });
        return;
      case "generation-progress":
        return;
      case "generation-completed":
        this.generation = addGenerationMetrics(this.generation, event.metrics);
        return;
      case "turn-end":
        this.push("turn-ended", {
          finalAnswer: event.finalAnswer,
          steps: event.steps,
          ...(this.generation ? { generation: this.generation } : {}),
          ...(event.turnEnd ? { turnEnd: event.turnEnd } : {}),
        });
        return;
      case "turn-aborted": {
        const reason = this.getAbortReason?.();
        this.push("turn-aborted", {
          ...(reason ? { reason } : {}),
          ...(event.notice ? { notice: event.notice } : {}),
          ...(this.generation ? { generation: this.generation } : {}),
        });
        return;
      }
      case "turn-error":
        this.push("turn-error", {
          message: event.message,
          ...(this.generation ? { generation: this.generation } : {}),
        });
        return;
      default: {
        const unreachable: never = event;
        throw new Error(
          `unhandled AgentEvent: ${JSON.stringify(unreachable)}`,
        );
      }
    }
  }

  private flushBufferedMetaTool(
    toolCallId: ReturnType<typeof asToolCallId>,
    buffered: BufferedMetaTool,
  ): void {
    this.push("tool-call", {
      toolCallId,
      name: buffered.name,
      argsDisplay: buffered.argsDisplay,
    });
    if (buffered.outputRef) {
      this.push("tool-output", { ref: buffered.outputRef });
    }
    this.bufferedMetaTools.delete(toolCallId);
  }

  private push<K extends AppEventType>(
    type: K,
    payload: AppEventPayloads[K],
  ): void {
    
    this.emit(this.sequencer.build(type, payload, this.turnId) as AnyAppEvent);
  }

  
  private toolCallId(sourceId: string) {
    return asToolCallId(this.turnId ? `${this.turnId}:${sourceId}` : sourceId);
  }
}
