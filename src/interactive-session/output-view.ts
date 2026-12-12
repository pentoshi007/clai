/**
 * Presentation views over canonical redacted output bytes.
 *
 * `encoded` is base64: it round-trips the exact canonical bytes and cannot
 * execute a control sequence anywhere. `plain` is a bounded linearizer, not a
 * terminal emulator: it keeps no screen grid, no alternate screen, and no
 * cursor-addressable replay, and it guarantees that no host-terminal control
 * byte survives into model, transcript, log, or UI output.
 */

import type { OutputEvent, OutputView, PresentedOutputEvent } from "./types.js";

const REPLACEMENT = "\uFFFD";

const PLAIN_TOKENS = {
  backspace: "⌫",
  osc: "[osc]",
  dcs: "[dcs]",
  nul: "^@",
} as const;

interface DecodeResult {
  readonly text: string;
  readonly loss: boolean;
}

function asBuffer(bytes: Uint8Array): Buffer {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function decodeUtf8(bytes: Uint8Array): DecodeResult {
  const text = asBuffer(bytes).toString("utf8");
  return { text, loss: text.includes(REPLACEMENT) };
}

function controlToken(code: number): string {
  if (code === 0) return PLAIN_TOKENS.nul;
  if (code < 0x20) return `^${String.fromCharCode(code + 64)}`;
  return `^[0x${code.toString(16).padStart(2, "0")}]`;
}

export type ControlState = "text" | "escape" | "csi" | "string" | "terminator" | "cr";

export interface RetainedEvent extends OutputEvent {
  readonly initialState?: ControlState | undefined;
}

function scanControls(input: string, state: ControlState, render: boolean): { text: string; state: ControlState } {
  if (state === "text" && !/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(input)) return { text: input, state };
  let text = "";
  for (let i = 0; i < input.length; i++) {
    const char = input[i]!;
    if (state === "string" || state === "terminator") {
      if (char === "\x07" || char === "\x9c" || (state === "terminator" && char === "\\")) state = "text";
      else state = char === "\x1b" ? "terminator" : "string";
      continue;
    }
    if (state === "escape") {
      if (char === "[") state = "csi";
      else if (char === "]" || char === "P" || char === "X" || char === "^" || char === "_") {
        state = "string";
        if (render) text += char === "]" ? PLAIN_TOKENS.osc : PLAIN_TOKENS.dcs;
      } else state = "text";
      continue;
    }
    if (state === "csi") {
      if (!/[\x20-\x3f]/.test(char)) state = "text";
      continue;
    }
    if (state === "cr") {
      state = "text";
      if (char === "\n") continue;
    }
    if (char === "\x1b") state = "escape";
    else if (char === "\r") {
      state = "cr";
      if (render) text += "\n";
    } else if (render) {
      const code = input.charCodeAt(i);
      if (char === "\b") text += PLAIN_TOKENS.backspace;
      else if (char === "\n" || char === "\t") text += char;
      else if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) text += controlToken(code);
      else text += char;
    }
  }
  return { text, state };
}

export function controlStateAfter(bytes: Uint8Array, state: ControlState = "text"): ControlState {
  if (!bytes.length) return state;
  if ((state === "text" || state === "cr") && !bytes.includes(0x1b)) {
    return bytes.at(-1) === 0x0d ? "cr" : "text";
  }
  return scanControls(asBuffer(bytes).toString("utf8"), state, false).state;
}

export function neutralizeTerminalControls(input: string, state: ControlState = "text"): string {
  return scanControls(input, state, true).text;
}

export function presentEvent(
  event: RetainedEvent,
  view: OutputView,
): PresentedOutputEvent {
  if (view === "encoded") {
    return {
      startCursor: event.startCursor,
      endCursor: event.endCursor,
      stream: event.stream,
      observedAt: event.observedAt,
      content: asBuffer(event.bytes).toString("base64"),
    };
  }
  const decoded = decodeUtf8(event.bytes);
  return {
    startCursor: event.startCursor,
    endCursor: event.endCursor,
    stream: event.stream,
    observedAt: event.observedAt,
    content: neutralizeTerminalControls(decoded.text, event.initialState),
    ...(decoded.loss ? { decodingLoss: true } : {}),
  };
}

export function presentEvents(
  events: readonly RetainedEvent[],
  view: OutputView,
): { events: PresentedOutputEvent[]; decodingLoss: boolean } {
  const presented: PresentedOutputEvent[] = [];
  let group: RetainedEvent[] = [];
  const flush = (): void => {
    const first = group[0];
    if (!first) return;
    const combined = group.length === 1 ? first : {
      ...first,
      endCursor: group.at(-1)!.endCursor,
      bytes: Buffer.concat(group.map(event => event.bytes)),
    };
    presented.push(presentEvent(combined, view));
    group = [];
  };
  for (const event of events) {
    if (view === "encoded") {
      presented.push(presentEvent(event, view));
      continue;
    }
    if (group[0] && group[0].stream !== event.stream) flush();
    group.push(event);
  }
  flush();
  return {
    events: presented,
    decodingLoss: presented.some((event) => event.decodingLoss === true),
  };
}
