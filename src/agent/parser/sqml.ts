type Block = "calls" | "invoke" | "parameter";

export interface SqmlState {
  readonly block: Block | undefined;
  readonly pending: string;
}

export const SQML_MARKER_RE = /<\s*(?:\/\s*)?[|｜∣│]+\s*SQML\b/i;
const TAG = /<\s*(\/\s*)?[|｜∣│]+\s*SQML\s*[|｜∣│]+\s*(\/\s*)?(\w+)\b[^<>]*(?:>|(?=<))|<\s*\/\s*(invoke|parameter)\s*>/gi;
const PARTIAL = /^<\s*(?:\/\s*)?(?:[|｜∣│]+\s*(?:S(?:Q(?:M(?:L\b[^<>]*)?)?)?)?)?$/i;
const MAX_PENDING_TAG = 256;

function pendingTag(tail: string): string {
  if (tail.length <= MAX_PENDING_TAG) return tail;
  const prefix = tail.replace(/\s+/g, " ").replace(/[|｜∣│]+/g, "|");
  return prefix.slice(0, MAX_PENDING_TAG);
}

export function finishSqml(state: SqmlState | undefined): string {
  if (!state || state.block || /[|｜∣│]/.test(state.pending)) return "";
  return state.pending;
}

function blockFor(name: string): Block | undefined {
  switch (name) {
    case "calls":
    case "tool_calls":
    case "function_calls":
    case "name":
      return "calls";
    case "invoke":
    case "call":
      return "invoke";
    case "parameter":
      return "parameter";
  }
}

export function scanSqml(chunk: string, previous?: SqmlState): {
  text: string;
  state?: SqmlState;
  hasCall: boolean;
} {
  const source = previous?.pending ? previous.pending + chunk : chunk;
  let block = previous?.block;
  let hasCall = false;
  let text = "";
  let cursor = 0;
  for (const match of source.matchAll(TAG)) {
    const [, slash, innerSlash, marked, plain] = match;
    if (plain && !block) continue;
    const name = (plain ?? marked ?? "").toLowerCase();
    const kind = blockFor(name);
    const closing = (slash || innerSlash || plain) && name !== "name";
    if (!block) {
      text += source.slice(cursor, match.index);
      if (!closing && kind) {
        block = kind;
        hasCall = true;
      }
    } else if (closing && (kind === block || kind === "calls")) {
      block = undefined;
    }
    cursor = match.index + match[0].length;
  }
  const start = source.lastIndexOf("<");
  const tail = start >= cursor ? source.slice(start) : "";
  const incomplete = block ? !tail.includes(">") : PARTIAL.test(tail);
  const pending = incomplete ? pendingTag(tail) : "";
  if (!block) text += source.slice(cursor, pending ? start : source.length);
  return block || pending
    ? { text, state: { block, pending }, hasCall }
    : { text, hasCall };
}

export function stripSqml(text: string): string {
  return SQML_MARKER_RE.test(text) ? scanSqml(text).text : text;
}

export function hasSqmlCall(text: string): boolean {
  if (!SQML_MARKER_RE.test(text)) return false;
  const { hasCall, state } = scanSqml(text);
  return hasCall || Boolean(state?.pending && SQML_MARKER_RE.test(state.pending));
}
