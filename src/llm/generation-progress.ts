import { createIncrementalCounter } from "gpt-tokenizer";
import type { NativeToolCall, TokenUsage } from "../types.js";
import { createThinkingStreamParser } from "../ui/thinking.js";
import { generationTokensPerSecond, type GenerationProgress } from "./generation-metrics.js";
import type { ProviderStreamEvent } from "./stream-events.js";

const UPDATE_INTERVAL_MS = 250;
type Phase = "reasoning" | "response";

class ToolArguments {
  private tokenizer = createIncrementalCounter({ disallowedSpecial: new Set() });
  private counted = "";
  snapshot = "";

  count(): number {
    if (this.snapshot === this.counted) return this.tokenizer.count();
    if (!this.snapshot.startsWith(this.counted)) {
      this.tokenizer = createIncrementalCounter({ disallowedSpecial: new Set() });
      this.counted = "";
    }
    const delta = this.snapshot.slice(this.counted.length);
    this.counted = this.snapshot;
    return this.tokenizer.append(delta);
  }
}

function splitOutput(usage: TokenUsage | undefined) {
  if (!usage?.exact) return undefined;
  const { completionTokens, reasoningTokens = 0 } = usage;
  if (!Number.isSafeInteger(completionTokens) || completionTokens <= 0) return undefined;
  if (!Number.isSafeInteger(reasoningTokens) || reasoningTokens < 0 || reasoningTokens > completionTokens) return undefined;
  return {
    reasoning: reasoningTokens,
    response: completionTokens - reasoningTokens,
    sawReasoning: reasoningTokens > 0 || usage.reasoningObserved === true,
  };
}

class PhaseCounter {
  durationMs = 0;
  streamedMs = 0;
  private readonly tokenizer = createIncrementalCounter({ disallowedSpecial: new Set() });
  private pending = "";
  private reported: number | undefined;
  private correction = 0;

  append(text: string): void {
    this.streamedMs = this.durationMs;
    this.pending += text;
    this.reported = undefined;
  }

  count(): number {
    if (!this.pending) return this.tokenizer.count();
    const total = this.tokenizer.append(this.pending);
    this.pending = "";
    return total;
  }

  report(tokens: number): void {
    this.reported = tokens;
    this.correction = tokens - this.count();
  }

  get hasText(): boolean {
    return this.pending.length > 0 || this.tokenizer.count() > 0;
  }

  sample(durationMs: number, phase: Phase, mixed: boolean): GenerationProgress {
    if (mixed) return { outputTokens: this.count(), durationMs, phase, estimated: true };
    if (this.reported !== undefined) return { outputTokens: this.reported, durationMs, phase };
    return { outputTokens: this.count() + this.correction, durationMs, phase, estimated: true };
  }
}

export class GenerationProgressTracker {
  private counters = { reasoning: new PhaseCounter(), response: new PhaseCounter() };
  private phase: Phase | undefined;
  private positionMs = 0;
  private sawReasoning = false;
  private sawTool = false;
  private readonly tools = new Map<number, ToolArguments>();
  private toolTotal: number | undefined;
  private parser = this.createParser();
  private publishedAt = -Infinity;
  private lastPublished: GenerationProgress | undefined;
  private closed = false;
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly onAbort = (): void => this.close();

  constructor(
    private readonly publish: (metrics: GenerationProgress) => void,
    private startedAt: number,
    private readonly signal?: AbortSignal | undefined,
  ) {
    if (signal?.aborted) this.closed = true;
    else signal?.addEventListener("abort", this.onAbort, { once: true });
  }

  private createParser() {
    return createThinkingStreamParser(
      (text) => this.append("response", text),
      (text) => this.append("reasoning", text),
      { remember: false },
    );
  }

  reset(startedAt: number): void {
    this.stopSampling();
    this.startedAt = startedAt;
    this.counters = { reasoning: new PhaseCounter(), response: new PhaseCounter() };
    this.phase = undefined;
    this.positionMs = 0;
    this.sawReasoning = false;
    this.sawTool = false;
    this.tools.clear();
    this.toolTotal = undefined;
    this.parser = this.createParser();
    this.publishedAt = -Infinity;
    this.lastPublished = undefined;
  }

  close(): void {
    this.closed = true;
    this.stopSampling();
    this.signal?.removeEventListener("abort", this.onAbort);
  }

  private stopSampling(): void {
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
  }

  observe(event: ProviderStreamEvent): void {
    if (this.closed) return;
    switch (event.type) {
      case "answer_delta":
      case "commentary_delta":
        this.parser.push(event.text);
        break;
      case "reasoning_delta":
        if (event.deferred) this.sawReasoning = true;
        else this.append("reasoning", event.text);
        break;
      case "tool_call_started":
      case "tool_call_completed":
      case "tool_arguments_delta":
        this.sawTool = true;
        break;
      case "usage_observed":
        this.observeUsage(event.usage);
    }
  }

  observeToolArguments(index: number, snapshot: string): void {
    if (this.closed || !snapshot) return;
    const tool = this.tools.get(index) ?? new ToolArguments();
    if (snapshot === tool.snapshot) return;
    this.sawTool = true;
    this.toolTotal = undefined;
    tool.snapshot = snapshot;
    this.tools.set(index, tool);
    this.update(false);
  }

  private get measuringTools(): boolean {
    return this.tools.size > 0 || (this.sawTool && !this.counters.response.hasText);
  }

  private toolSample(durationMs: number): GenerationProgress | undefined {
    if (this.toolTotal !== undefined) return { phase: "tool", outputTokens: this.toolTotal, durationMs };
    if (!this.tools.size) return undefined;
    let outputTokens = this.counters.response.count() + this.counters.reasoning.count();
    for (const tool of this.tools.values()) outputTokens += tool.count();
    return { phase: "tool", outputTokens, durationMs, estimated: true };
  }

  private advance(phase: Phase): void {
    const elapsed = performance.now() - this.startedAt;
    this.counters[phase].durationMs += elapsed - this.positionMs;
    this.positionMs = elapsed;
    this.phase = phase;
  }

  private append(phase: Phase, text: string): void {
    if (!text) return;
    this.toolTotal = undefined;
    this.advance(phase);
    this.counters[phase].append(text);
    if (phase === "reasoning") this.sawReasoning = true;
    this.update(false);
  }

  private applyUsage(usage: TokenUsage | undefined): boolean {
    const counts = splitOutput(usage);
    if (!counts) return false;
    if (this.measuringTools) {
      this.toolTotal = counts.reasoning + counts.response;
      return true;
    }
    return this.reportTextUsage(counts);
  }

  private reportTextUsage(counts: NonNullable<ReturnType<typeof splitOutput>>): boolean {
    this.sawReasoning ||= counts.sawReasoning;
    const phase = this.phase ?? (counts.response > 0 ? "response" : "reasoning");
    if (!counts[phase]) return false;
    const unsplit = this.sawReasoning && !counts.reasoning;
    if (phase === "response" && (unsplit || this.sawTool)) return false;
    this.advance(phase);
    this.counters[phase].report(counts[phase]);
    return true;
  }

  observeUsage(usage: TokenUsage | undefined): void {
    if (!this.closed && this.applyUsage(usage)) this.update(true);
  }

  finish(elapsed: number, usage?: TokenUsage, calls?: readonly NativeToolCall[]): GenerationProgress | undefined {
    this.close();
    if (elapsed < UPDATE_INTERVAL_MS) return undefined;
    this.parser.finish();
    if (calls?.length) {
      const counts = splitOutput(usage);
      if (counts) return { phase: "tool", outputTokens: counts.reasoning + counts.response, durationMs: elapsed };
      if (!this.tools.size) this.loadBufferedTools(calls);
    }
    this.applyUsage(usage);
    return this.sample(elapsed);
  }

  private loadBufferedTools(calls: readonly NativeToolCall[]): void {
    for (const [index, call] of calls.entries()) {
      const tool = new ToolArguments();
      tool.snapshot = call.rawArguments ?? JSON.stringify(call.args);
      this.tools.set(index, tool);
    }
  }

  private sample(elapsed: number): GenerationProgress | undefined {
    if (this.measuringTools) return this.toolSample(elapsed);
    if (!this.phase) return undefined;
    const counter = this.counters[this.phase];
    const other = this.phase === "reasoning" ? this.counters.response : this.counters.reasoning;
    const buffered = counter.streamedMs < UPDATE_INTERVAL_MS;
    const durationMs = buffered ? elapsed : elapsed - other.durationMs;
    const mixed = this.phase === "response" && this.sawTool;
    const metrics = counter.sample(durationMs, this.phase, mixed);
    return generationTokensPerSecond(metrics) === undefined ? undefined : metrics;
  }

  private update(exact: boolean): void {
    if (this.closed) return;
    if (this.timer === undefined) {
      this.timer = setInterval(() => this.emit(false), UPDATE_INTERVAL_MS);
      this.timer.unref?.();
    }
    this.emit(exact);
  }

  private emit(exact: boolean): void {
    const elapsed = performance.now() - this.startedAt;
    if (this.closed || elapsed < UPDATE_INTERVAL_MS) return;
    const previous = this.lastPublished;
    if (previous && elapsed - this.publishedAt < UPDATE_INTERVAL_MS) {
      const phase = this.measuringTools ? "tool" : this.phase;
      if (previous.phase === phase && !(exact && previous.estimated)) return;
    }
    const metrics = this.sample(elapsed);
    if (!metrics) return;
    this.publishedAt = elapsed;
    this.lastPublished = metrics;
    this.publish(metrics);
  }
}
