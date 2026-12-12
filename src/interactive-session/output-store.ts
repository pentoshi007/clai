/**
 * Cursor-addressed output retention.
 *
 * Cursors address the session's canonical safe byte stream — redacted bytes, not
 * raw child bytes and not a rendered view — so plain and encoded views share one
 * stable source and `nextCursor` stays independent of rendered length.
 *
 * Appends are serialized in callback observation order and never ordered by wall
 * clock. Ingestion deliberately takes no session mutation lock so a chatty child
 * cannot block Close.
 */

import { controlStateAfter, presentEvents, type ControlState, type RetainedEvent } from "./output-view.js";
import { Notifier, type Unsubscribe } from "./runtime.js";
import { StreamingSecretRedactor, trailingIncompleteUtf8Bytes, utf8SequenceWidth } from "./streaming-redactor.js";
import {
  sessionError,
  type ArtifactReference,
  type OutputPage,
  type OutputStream,
  type OutputView,
  type SessionOperation,
  type StableError,
} from "./types.js";

/** Durable sink for canonical redacted bytes. */
export interface OutputSink {
  append(bytes: Uint8Array): boolean;
  waitForDrain(): Promise<void>;
  reference(): ArtifactReference;
  readonly limitReached: boolean;
  readonly failed: boolean;
}

export interface OutputStoreOptions {
  readonly memoryWindowBytes: number;
  readonly pageBytes: number;
  readonly redactionOverlapBytes: number;
  readonly sink: OutputSink;
  readonly onPause?: (() => void) | undefined;
  readonly onResume?: (() => void) | undefined;
  readonly onPersistenceStop?: ((reason: "output-limit" | "persist-failed") => void) | undefined;
}

export interface PageOptions {
  readonly cursor: number;
  readonly view: OutputView;
  readonly maxBytes?: number | undefined;
  readonly operation: SessionOperation;
  readonly sessionId: string;
}

export type PageOutcome =
  | { readonly ok: true; readonly page: OutputPage }
  | { readonly ok: false; readonly error: StableError; readonly page: OutputPage };

export class OutputStore {
  private readonly events: (RetainedEvent | undefined)[] = [];
  private readonly controls = new Map<OutputStream, ControlState>();
  private readonly pageStates = new WeakMap<RetainedEvent, { offset: number; state: ControlState }>();
  private head = 0;
  private readonly redactors = new Map<OutputStream, StreamingSecretRedactor>();
  private readonly notifier = new Notifier();
  private retainedBytes = 0;
  private earliest = 0;
  private latest = 0;
  private omittedBytes = 0;
  private paused = false;
  private closed = false;

  constructor(private readonly options: OutputStoreOptions) {}

  get earliestCursor(): number {
    return this.earliest;
  }

  get latestCursor(): number {
    return this.latest;
  }

  get generation(): number {
    return this.notifier.current;
  }

  get artifact(): ArtifactReference {
    return this.options.sink.reference();
  }

  registerExactSecret(value: string): void {
    for (const stream of ["terminal", "stdout", "stderr"] as OutputStream[]) {
      this.redactorFor(stream).registerExactSecret(value);
    }
  }

  subscribe(listener: (generation: number) => void): Unsubscribe {
    return this.notifier.subscribe(listener);
  }

  private redactorFor(stream: OutputStream): StreamingSecretRedactor {
    let redactor = this.redactors.get(stream);
    if (!redactor) {
      redactor = new StreamingSecretRedactor(this.options.redactionOverlapBytes);
      this.redactors.set(stream, redactor);
    }
    return redactor;
  }

  /** Ingest raw transport bytes. Redaction happens before cursor assignment. */
  ingest(stream: OutputStream, raw: Uint8Array, observedAt: number): void {
    if (this.closed) return;
    const safe = this.redactorFor(stream).push(raw);
    this.commit(stream, safe, observedAt);
  }

  /** Flush retained redaction overlap; called once during finalization. */
  finish(): void {
    if (this.closed) return;
    const now = Date.now();
    for (const [stream, redactor] of this.redactors) {
      this.commit(stream, redactor.close(), now);
    }
    this.closed = true;
  }

  private commit(stream: OutputStream, bytes: Uint8Array, observedAt: number): void {
    if (bytes.length === 0) return;
    const startCursor = this.latest;
    this.latest += bytes.length;
    const initialState = this.controls.get(stream);
    const state = controlStateAfter(bytes, initialState);
    if (initialState !== state) this.controls.set(stream, state);
    this.events.push({
      initialState,
      startCursor,
      endCursor: this.latest,
      stream,
      observedAt,
      bytes,
    });
    this.retainedBytes += bytes.length;
    this.evict();
    this.persist(bytes);
    this.notifier.bump();
  }

  private evict(): void {
    while (
      this.retainedBytes > this.options.memoryWindowBytes &&
      this.head < this.events.length
    ) {
      const oldest = this.events[this.head]!;
      const overflow = this.retainedBytes - this.options.memoryWindowBytes;
      const size = oldest.bytes.length;
      if (size <= overflow) {
        this.events[this.head++] = undefined;
        this.retainedBytes -= size;
        this.earliest = oldest.endCursor;
        this.omittedBytes += size;
        continue;
      }
      const drop = overflow;
      this.events[this.head] = {
        ...oldest,
        initialState: controlStateAfter(oldest.bytes.subarray(0, drop), oldest.initialState),
        startCursor: oldest.startCursor + drop,
        bytes: oldest.bytes.subarray(drop),
      };
      this.retainedBytes -= drop;
      this.earliest = oldest.startCursor + drop;
      this.omittedBytes += drop;
    }
    if (this.head >= 1024 && this.head * 2 >= this.events.length) {
      this.events.splice(0, this.head);
      this.head = 0;
    }
  }

  private firstEventAfter(cursor: number): number {
    if (cursor === this.latest) return this.events.length;
    if (cursor === this.earliest) return this.head;
    let low = this.head;
    let high = this.events.length;
    while (low < high) {
      const mid = low + Math.floor((high - low) / 2);
      if (this.events[mid]!.endCursor <= cursor) low = mid + 1;
      else high = mid;
    }
    return low;
  }

  private controlStateAt(event: RetainedEvent, offset: number): ControlState {
    const previous = this.pageStates.get(event);
    const checkpoint = previous && previous.offset <= offset ? previous : undefined;
    const bytes = event.bytes.subarray(checkpoint?.offset ?? 0, offset);
    const state = controlStateAfter(bytes, checkpoint?.state ?? event.initialState);
    this.pageStates.set(event, { offset, state });
    return state;
  }

  private persist(bytes: Uint8Array): void {
    const sink = this.options.sink;
    const writable = sink.append(bytes);
    if (sink.failed) {
      this.options.onPersistenceStop?.("persist-failed");
      return;
    }
    if (sink.limitReached) {
      this.options.onPersistenceStop?.("output-limit");
      return;
    }
    if (writable || this.paused) return;
    this.paused = true;
    this.options.onPause?.();
    void sink.waitForDrain().then(() => {
      this.paused = false;
      this.options.onResume?.();
    });
  }

  page(options: PageOptions): PageOutcome {
    const limit = Math.min(this.options.pageBytes, Math.max(1, options.maxBytes ?? this.options.pageBytes));
    const requested = options.cursor;
    if (requested < this.earliest) {
      const omitted = this.earliest - requested;
      const gapPage = this.buildPage([], requested, requested, options.view, false, omitted);
      return {
        ok: false,
        page: gapPage,
        error: sessionError({
          code: "OUTPUT_GAP",
          operation: options.operation,
          sessionId: options.sessionId,
          message:
            "Requested output has been evicted from the retention window; read from earliestAvailableCursor or the artifact.",
          details: {
            requestedCursor: requested,
            earliestAvailableCursor: this.earliest,
            omittedBytes: omitted,
            artifactPath: this.artifact.path,
          },
        }),
      };
    }
    if (requested > this.latest) {
      return {
        ok: false,
        page: this.buildPage([], requested, requested, options.view, false),
        error: sessionError({
          code: "INVALID_REQUEST",
          operation: options.operation,
          sessionId: options.sessionId,
          message: "Requested cursor is beyond the latest observed output byte.",
          details: { requestedCursor: requested, latestCursor: this.latest },
        }),
      };
    }

    const selected: RetainedEvent[] = [];
    let cursor = requested;
    const end = requested + limit;
    for (let i = this.firstEventAfter(cursor); i < this.events.length && cursor < end; i++) {
      const event = this.events[i]!;
      if (cursor === event.startCursor && event.endCursor <= end) {
        selected.push(event);
        cursor = event.endCursor;
        continue;
      }
      const offset = cursor - event.startCursor;
      let slice = event.bytes.subarray(offset, end - event.startCursor);
      if (event.endCursor > end && options.view === "plain") {
        const incomplete = trailingIncompleteUtf8Bytes(slice);
        if (incomplete > 0) {
          const boundary = offset + slice.length - incomplete;
          const width = utf8SequenceWidth(event.bytes, boundary);
          if (width > incomplete) {
            const takeFirst = boundary === offset && cursor === requested;
            slice = event.bytes.subarray(offset, takeFirst ? boundary + width : boundary);
          }
        }
      }
      if (slice.length === 0) break;
      selected.push({
        initialState: offset && options.view === "plain" ? this.controlStateAt(event, offset) : event.initialState,
        startCursor: cursor,
        endCursor: cursor + slice.length,
        stream: event.stream,
        observedAt: event.observedAt,
        bytes: slice,
      });
      cursor += slice.length;
      if (cursor < event.endCursor) break;
    }
    const hasMore = cursor < this.latest;
    return { ok: true, page: this.buildPage(selected, requested, cursor, options.view, hasMore) };
  }

  private buildPage(
    events: readonly RetainedEvent[],
    requestedCursor: number,
    nextCursor: number,
    view: OutputView,
    hasMore: boolean,
    omittedBytes?: number,
  ): OutputPage {
    const presented = presentEvents(events, view);
    return {
      events: presented.events,
      requestedCursor,
      nextCursor,
      hasMore,
      earliestAvailableCursor: this.earliest,
      latestCursor: this.latest,
      view,
      decodingLoss: presented.decodingLoss,
      ...(omittedBytes !== undefined && omittedBytes > 0
        ? { omittedBytes }
        : this.omittedBytes > 0
          ? { omittedBytes: this.omittedBytes }
          : {}),
      artifact: this.artifact,
    };
  }

  dispose(retainOutput = false): void {
    this.finish();
    this.notifier.clear();
    this.redactors.clear();
    this.controls.clear();
    if (retainOutput) return;
    this.events.length = 0;
    this.head = 0;
    this.retainedBytes = 0;
  }
}
