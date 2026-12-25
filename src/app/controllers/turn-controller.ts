import { randomUUID } from "node:crypto";
import type { AgentEvent } from "../../agent/events.js";
import { addGenerationMetrics, type GenerationProgress } from "../../llm/generation-metrics.js";
import { renderTurnOutcome, type TurnOutcome } from "../../agent/turn-outcome.js";
import type { ChatMessage, SuccessfulRequestSnapshot } from "../../types.js";
import { isAbortError, type SessionPolicy } from "../../agent/session-policy.js";
import { clearThinking } from "../../ui/thinking.js";
import { asTurnId, type AnyAppEvent, type TurnId } from "../events/app-event.js";
import type { EventSequencer } from "../events/sequencer.js";
import type { OutputSpool } from "../events/event-buffer.js";
import { AgentEventAdapter } from "../adapters/agent-event-adapter.js";
import type { AgentPort, RunTurnRequest } from "../ports/agent-port.js";
import type { ConfirmationPort } from "../ports/confirm-port.js";
import type { SecretPort } from "../ports/secret-port.js";
import type { QuestionPort } from "../ports/question-port.js";
import type { Disposable } from "./disposable.js";

export type TurnResult =
  | {
      readonly status: "completed";
      readonly turnId: TurnId;
      readonly outcome: TurnOutcome;
      readonly finalAnswer: string;
    }
  | { readonly status: "aborted"; readonly turnId: TurnId }
  | { readonly status: "error"; readonly turnId: TurnId; readonly error: Error };

export interface TurnRunOptions {
  readonly confirm?: ConfirmationPort | undefined;
  readonly requestSecret?: SecretPort["request"] | undefined;
  readonly askUser?: QuestionPort["ask"] | undefined;
  readonly session?: SessionPolicy | undefined;
  readonly onMessages?: ((messages: ChatMessage[]) => void) | undefined;
  readonly onSuccessfulRequest?:
    | ((snapshot: SuccessfulRequestSnapshot) => void)
    | undefined;
  readonly onRequestSnapshotInvalidated?: (() => void) | undefined;
  readonly onStarted?: (() => void) | undefined;
  readonly onSubmitted?: (() => void) | undefined;
  readonly onGeneration?: ((metrics: GenerationProgress | undefined) => void) | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly prepareRequest?: ((signal: AbortSignal) => Promise<RunTurnRequest>) | undefined;
}

export interface TurnControllerDeps {
  readonly agent: AgentPort;
  readonly sequencer: EventSequencer;
  readonly spool: OutputSpool;
  readonly emit: (event: AnyAppEvent) => void;
  readonly mintTurnId?: (() => TurnId) | undefined;
}

function compactionUsage(emit: TurnControllerDeps["emit"]) {
  let pending: string | undefined;
  let submitted: string | undefined;
  return {
    onSubmitted() {
      submitted = pending;
      pending = undefined;
    },
    emit(event: AnyAppEvent) {
      if (event.type === "compaction-completed") {
        pending = event.payload.contextScope === "assembled-request" ? event.payload.compactionId : undefined;
        submitted = undefined;
      }
      if (event.type === "user-steer" || event.type === "compaction-started") {
        pending = undefined;
        submitted = undefined;
      }
      if (event.type !== "token-usage" || event.payload.auxiliary || !submitted) return emit(event);
      const afterCompactionId = submitted;
      submitted = undefined;
      emit({ ...event, payload: { ...event.payload, afterCompactionId } });
    },
  };
}

class DeltaCoalescer {
  private pendingToolOutput:
    | {
        id: string;
        chunks: string[];
        replace: boolean;
      }
    | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly sink: (event: AgentEvent) => void,
    private readonly intervalMs = 16,
  ) {}

  push(event: AgentEvent): void {
    if (event.type !== "tool-output") {
      this.flush();
      this.sink(event);
      return;
    }

    const pending = this.pendingToolOutput;
    if (pending && pending.id !== event.id) this.flush();

    if (!this.pendingToolOutput || event.replace) {
      this.pendingToolOutput = {
        id: event.id,
        chunks: [event.chunk],
        replace: event.replace === true,
      };
    } else {
      this.pendingToolOutput.chunks.push(event.chunk);
    }

    if (!this.timer) {
      this.timer = setTimeout(() => this.flush(), this.intervalMs);
      this.timer.unref?.();
    }
  }

  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    const pending = this.pendingToolOutput;
    if (!pending) return;
    this.pendingToolOutput = undefined;
    this.sink({
      type: "tool-output",
      id: pending.id,
      chunk: pending.chunks.join(""),
      ...(pending.replace ? { replace: true } : {}),
    });
  }
}

const defaultMintTurnId = (): TurnId => asTurnId(`turn-${randomUUID()}`);

function addResponseProgress(
  previous: GenerationProgress | null | undefined,
  next: GenerationProgress | null | undefined,
): GenerationProgress | null | undefined {
  if (next === null) return previous;
  if (!next) return null;
  if (next.phase === "reasoning" || next.phase === "tool") return previous;
  const total = addGenerationMetrics(previous, next);
  if (!total) return null;
  return {
    ...total,
    ...(next.phase ? { phase: next.phase } : {}),
    ...(previous?.estimated || next.estimated ? { estimated: true } : {}),
  };
}

export class TurnController implements Disposable {
  private ac: AbortController | undefined;
  private active = false;
  private disposed = false;
  private abortReason: string | undefined;

  constructor(private readonly deps: TurnControllerDeps) {}

  get running(): boolean {
    return this.active;
  }

  abort(reason?: string): void {
    this.abortReason = reason;
    this.ac?.abort();
  }

  private turnEvents(turnId: TurnId, signal: AbortSignal, options: TurnRunOptions) {
    let acceptingEvents = true;
    let responses: GenerationProgress | null | undefined;
    const close = () => { acceptingEvents = false; };
    const usage = compactionUsage(this.deps.emit);
    const adapter = new AgentEventAdapter(
      this.deps.sequencer,
      this.deps.spool,
      (event) => {
        if (event.type === "turn-ended" || event.type === "turn-aborted" || event.type === "turn-error") {
          close();
          if (responses) options.onGeneration?.(responses);
        }
        usage.emit(event);
      },
      () => this.abortReason,
    );
    adapter.setTurn(turnId);
    let submitted = false;
    const acknowledge = (): void => {
      if (submitted) return;
      options.onSubmitted?.();
      submitted = true;
    };
    const recordCompletion = (progress: GenerationProgress | null | undefined) => {
      responses = addResponseProgress(responses, progress);
      if (progress) options.onGeneration?.(progress);
    };
    const coalescer = new DeltaCoalescer((event) => {
      if (!acceptingEvents) return;
      if (event.type === "turn-start" && options.prepareRequest) return;
      if (event.type === "model-submitted") {
        usage.onSubmitted();
        acknowledge();
      }
      if (event.type === "generation-progress" && !signal.aborted) options.onGeneration?.(event.metrics);
      if (event.type === "generation-completed") {
        const { progress = event.metrics } = event;
        recordCompletion(progress);
      }
      adapter.ingest(event);
    });
    return { coalescer, adapter, acknowledge, close };
  }

  private beginTurn(external: AbortSignal | undefined) {
    if (this.disposed) throw new Error("TurnController is disposed");
    if (this.active) throw new Error("a turn is already running");
    const turnId = (this.deps.mintTurnId ?? defaultMintTurnId)();
    clearThinking();
    const ac = new AbortController();
    this.ac = ac;
    this.active = true;
    this.abortReason = undefined;
    const abort = () => ac.abort();
    if (external?.aborted) abort();
    else external?.addEventListener("abort", abort, { once: true });
    const release = () => {
      external?.removeEventListener("abort", abort);
      this.active = false;
      this.ac = undefined;
    };
    return { turnId, ac, release };
  }

  async run(request: RunTurnRequest, options: TurnRunOptions = {}): Promise<TurnResult> {
    const { turnId, ac, release } = this.beginTurn(options.signal);
    const { adapter, coalescer, acknowledge, close } = this.turnEvents(turnId, ac.signal, options);

    let preparing = options.prepareRequest !== undefined;
    try {
      if (preparing) {
        adapter.ingest({ type: "turn-start", prompt: request.prompt,
          ...(request.displayPrompt !== undefined ? { displayPrompt: request.displayPrompt } : {}) });
      }
      options.onStarted?.();
      const prepared = options.prepareRequest ? await options.prepareRequest(ac.signal) : request;
      ac.signal.throwIfAborted();
      preparing = false;
      const outcome = await this.deps.agent.runTurn(prepared, {
        onEvent: (event) => coalescer.push(event),
        onMessages: options.onMessages,
        onSuccessfulRequest: options.onSuccessfulRequest,
        onRequestSnapshotInvalidated: options.onRequestSnapshotInvalidated,
        signal: ac.signal,
        confirm: options.confirm,
        requestSecret: options.requestSecret,
        askUser: options.askUser,
        session: options.session,
      });
      coalescer.flush();
      if (!this.deps.agent.reportsModelSubmission) acknowledge();
      return { status: "completed", turnId, outcome, finalAnswer: renderTurnOutcome(outcome) };
    } catch (error) {
      coalescer.flush();
      const aborted = isAbortError(error, ac.signal);
      const failure = error instanceof Error ? error : new Error(String(error));
      if (preparing) adapter.ingest(aborted ? { type: "turn-aborted" } : { type: "turn-error", message: failure.message });
      if (aborted) return { status: "aborted", turnId };
      return { status: "error", turnId, error: failure };
    } finally {
      close();
      release();
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.ac?.abort();
    this.ac = undefined;
    this.active = false;
  }
}
