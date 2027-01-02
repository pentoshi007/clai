import { expandHeredoc, substitutionBody, substitutionEnd } from "./shell-substitutions.js";

export interface PermissionWord {
  readonly value: string;
  readonly dynamic: boolean;
  readonly homeExpansion?: boolean;
  readonly braceExpansion?: boolean;
  readonly operator?: boolean;
}

export interface PermissionSegment {
  readonly words: readonly PermissionWord[];
  readonly piped: boolean;
  readonly substitutions: readonly string[];
  readonly heredoc?: string;
  readonly heredocSubstitutions?: string[];
  readonly heredocRange?: { readonly start: number; readonly end: number };
}

export interface PermissionSyntax {
  readonly segments: readonly PermissionSegment[];
  readonly uncertain: boolean;
  readonly cwdUncertain: boolean;
  readonly successChain: boolean;
}

interface HeredocOwner {
  readonly segment: number;
  readonly stripTabs: boolean;
}

interface PendingHeredoc extends HeredocOwner {
  readonly delimiter: string;
  readonly expands: boolean;
}

interface HeredocBody {
  readonly text: string;
  readonly next: number;
  readonly terminated: boolean;
}

interface LexState {
  segments: PermissionSegment[];
  words: PermissionWord[];
  substitutions: string[];
  lineBreak: boolean;
  braces: boolean;
  word: string;
  started: boolean;
  dynamic: boolean;
  homeExpansion: boolean;
  quote: string;
  ansiC: boolean;
  undecoded: boolean;
  quotedWord: boolean;
  bodiesUnknown: boolean;
  uncertain: boolean;
  cwdUncertain: boolean;
  successChain: boolean;
  piped: boolean;
  posixShell: boolean;
  delimiterFor: HeredocOwner | undefined;
  heredocs: PendingHeredoc[];
}

const DYNAMIC_CHARS = new Set(["$", "`", "*", "?", "["]);
const SEPARATOR_CHARS = new Set([";", "|", "&"]);
const QUOTE_CHARS = new Set(["'", '"']);
const GROUP_CHARS = new Set(["(", ")"]);
const ANSI_C_CHARS: Readonly<Record<string, string>> = {
  a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", "\\": "\\", "'": "'", '"': '"', "?": "?",
};
const LONGEST_ANSI_C_ESCAPE = 9;
const ANSI_C_CODE = /^(?:([0-7]{1,3})|x([\da-fA-F]{1,2})|u([\da-fA-F]{1,4})|U([\da-fA-F]{1,8}))/;

interface AnsiCEscape {
  readonly value: string;
  readonly length: number;
}

function ansiCCode([, octal, ...hex]: RegExpExecArray): string | undefined {
  const code = octal === undefined ? Number.parseInt(hex.join(""), 16) : Number.parseInt(octal, 8);
  return code > 0 && code < 0x80 ? String.fromCharCode(code) : undefined;
}

function ansiCEscape(text: string): AnsiCEscape | undefined {
  const char = text[0];
  if (char === undefined || char === "c") return undefined;
  const simple = ANSI_C_CHARS[char];
  if (simple !== undefined) return { value: simple, length: 1 };
  const code = ANSI_C_CODE.exec(text);
  if (!code) return { value: `\\${char}`, length: 1 };
  const value = ansiCCode(code);
  return value === undefined ? undefined : { value, length: code[0].length };
}

function queueHeredoc(state: LexState): void {
  if (!state.delimiterFor) return;
  state.bodiesUnknown ||= state.undecoded;
  if (state.bodiesUnknown) state.heredocs = [];
  else state.heredocs.push({ ...state.delimiterFor, delimiter: state.word, expands: !state.quotedWord });
  state.delimiterFor = undefined;
}

function resetWord(state: LexState): void {
  state.word = "";
  state.started = false;
  state.dynamic = false;
  state.braces = false;
  state.homeExpansion = false;
  state.undecoded = false;
  state.quotedWord = false;
}

function flushWord(state: LexState): void {
  if (state.started) {
    state.words.push({
      value: state.word,
      dynamic: state.dynamic,
      ...(state.braces && /\{[^{}]*(?:,|\.\.)[^{}]*\}/.test(state.word) ? { braceExpansion: true } : {}),
      ...(state.homeExpansion ? { homeExpansion: true } : {}),
    });
    queueHeredoc(state);
  }
  resetWord(state);
}

function flushSegment(state: LexState, nextPiped: boolean): void {
  flushWord(state);
  if (state.words.length) {
    if (state.lineBreak) state.successChain = false;
    state.lineBreak = false;
    state.segments.push({ words: state.words, piped: state.piped, substitutions: state.substitutions });
  }
  state.words = [];
  state.substitutions = [];
  state.piped = nextPiped;
}

function dropLeadingFd(state: LexState): void {
  if (!state.started || !/^\d+$/.test(state.word)) {
    flushWord(state);
    return;
  }
  resetWord(state);
}

function readHeredocOperator(command: string, end: number, state: LexState): number {
  const after = command[end + 1];
  const suffix = after === "<" || after === "-" ? after : "";
  state.uncertain = true;
  if (state.posixShell && suffix !== "<") state.delimiterFor = { segment: state.segments.length, stripTabs: suffix === "-" };
  state.words.push({ value: `<<${suffix}`, dynamic: false, operator: true });
  return end + suffix.length;
}

function readRedirect(command: string, index: number, state: LexState): number {
  const char = command[index]!;
  const next = command[index + 1];
  if (char === "&" && next === ">") {
    flushWord(state);
    const operator = command[index + 2] === ">" ? "&>>" : "&>";
    state.words.push({ value: operator, dynamic: false, operator: true });
    return index + operator.length - 1;
  }
  dropLeadingFd(state);
  let operator = char;
  let end = index;
  if (next === char || next === "&" || next === "|") {
    operator += command[++end];
  }
  if (operator === "<<") return readHeredocOperator(command, end, state);
  state.words.push({ value: operator, dynamic: false, operator: true });
  return end;
}

function readHeredocBody(command: string, start: number, heredoc: PendingHeredoc): HeredocBody {
  const lines: string[] = [];
  let position = start;
  while (position < command.length) {
    const newline = command.indexOf("\n", position);
    const end = newline < 0 ? command.length : newline;
    const raw = command.slice(position, end);
    const line = heredoc.stripTabs ? raw.replace(/^\t+/, "") : raw;
    position = end + 1;
    if (line === heredoc.delimiter) return { text: lines.join("\n"), next: position, terminated: true };
    lines.push(line);
  }
  return { text: lines.join("\n"), next: position, terminated: false };
}

function attachHeredoc(state: LexState, pending: PendingHeredoc, body: HeredocBody, start: number): void {
  const segment = state.segments[pending.segment]!;
  const commands = segment.heredocSubstitutions ?? [];
  const heredoc = pending.expands ? expandHeredoc(body.text, commands) : body.text;
  const range = { start: segment.heredocRange?.start ?? start, end: body.next };
  state.segments[pending.segment] = { ...segment, heredoc, heredocSubstitutions: commands, heredocRange: range };
}

function consumeNewline(command: string, index: number, state: LexState): number {
  flushSegment(state, false);
  state.lineBreak = state.segments.length > 0;
  state.cwdUncertain ||= Boolean(state.delimiterFor);
  state.delimiterFor = undefined;
  let position = index + 1;
  for (const pending of state.heredocs.splice(0)) {
    const body = readHeredocBody(command, position, pending);
    attachHeredoc(state, pending, body, position);
    if (!body.terminated) {
      state.uncertain = true;
      state.cwdUncertain = true;
      return command.length;
    }
    position = body.next;
  }
  return position - 1;
}

function consumeQuoted(state: LexState, char: string): void {
  if (char === state.quote) {
    state.quote = "";
    state.ansiC = false;
    return;
  }
  state.word += char;
  if (state.quote === '"' && (char === "$" || char === "`")) state.dynamic = true;
}

function consumeComment(command: string, index: number): number {
  let end = index;
  while (end < command.length && command[end] !== "\n") end++;
  return end - 1;
}

function consumeSeparator(char: string, next: string | undefined, index: number, state: LexState): number {
  const pipeline = char === "|" && next !== "|";
  if (!pipeline && !(char === "&" && next === "&")) state.successChain = false;
  flushSegment(state, char === "|" && next !== "|");
  return next === char || (char === "|" && next === "&") ? index + 1 : index;
}

function isBrace(char: string): boolean {
  return char === "{" || char === "}";
}

function endsToken(next: string | undefined): boolean {
  return next === undefined || /[\s;|&]/.test(next);
}

function appendWordChar(char: string, next: string | undefined, state: LexState): void {
  if (isBrace(char)) {
    state.uncertain = true;
    state.braces = state.posixShell;
    state.cwdUncertain ||= !state.started && !state.words.length && endsToken(next);
  }
  if (char === "~" && !state.started) {
    state.homeExpansion = true;
    state.dynamic ||= Boolean(next && next !== "/" && !/\s/.test(next));
  }
  if (DYNAMIC_CHARS.has(char)) state.dynamic = true;
  state.started = true;
  state.word += char;
}

function startsRedirect(char: string, next: string | undefined): boolean {
  return char === ">" || char === "<" || (char === "&" && next === ">");
}

function consumeUnquotedChar(command: string, index: number, state: LexState): number {
  const char = command[index]!;
  const next = command[index + 1];
  if (QUOTE_CHARS.has(char)) {
    state.started = true;
    state.quotedWord = true;
    state.quote = char;
    return index;
  }
  if (char === "#" && state.posixShell && !state.started) return consumeComment(command, index);
  if (startsRedirect(char, next)) return readRedirect(command, index, state);
  if (char === "\n") return consumeNewline(command, index, state);
  if (SEPARATOR_CHARS.has(char)) return consumeSeparator(char, next, index, state);
  if (/\s/.test(char)) {
    flushWord(state);
    return index;
  }
  if (GROUP_CHARS.has(char)) {
    state.uncertain = true;
    state.cwdUncertain = true;
    flushSegment(state, false);
    return index;
  }
  appendWordChar(char, next, state);
  return index;
}

function consumeEscape(next: string | undefined, state: LexState): void {
  state.started = true;
  state.quotedWord = true;
  if (next === undefined) {
    state.uncertain = true;
    state.cwdUncertain = true;
  } else if (next !== "\n") state.word += next;
}

function consumeAnsiCEscape(command: string, index: number, state: LexState): number {
  const escape = ansiCEscape(command.slice(index + 1, index + 1 + LONGEST_ANSI_C_ESCAPE));
  if (escape) {
    state.word += escape.value;
    return index + escape.length;
  }
  state.undecoded = true;
  state.uncertain = true;
  state.cwdUncertain = true;
  return index + 1;
}

function consumeDollarQuote(command: string, index: number, state: LexState): number | undefined {
  const quote = command[index + 1];
  if (command[index] !== "$" || !state.posixShell || (quote !== "'" && quote !== '"')) return undefined;
  state.started = true;
  state.dynamic = true;
  state.quotedWord = true;
  state.quote = quote;
  state.ansiC = quote === "'";
  return index + 1;
}

function consumeSubstitution(command: string, index: number, state: LexState): number | undefined {
  if (!state.posixShell || state.quote === "'" || state.delimiterFor) return;
  const end = substitutionEnd(command, index);
  if (end === undefined) return;
  state.uncertain = true;
  state.cwdUncertain ||= end === command.length;
  state.started = true;
  state.dynamic = true;
  state.substitutions.push(substitutionBody(command, index, end));
  state.word += "${_}";
  return end;
}

function consumeChar(command: string, index: number, state: LexState): number {
  const char = command[index]!;
  if (char === "\\" && state.ansiC) return consumeAnsiCEscape(command, index, state);
  if (char === "\\" && state.quote !== "'") {
    consumeEscape(command[index + 1], state);
    return index + 1;
  }
  const end = consumeSubstitution(command, index, state);
  if (end !== undefined) return end;
  if (state.quote) {
    consumeQuoted(state, char);
    return index;
  }
  return consumeDollarQuote(command, index, state) ?? consumeUnquotedChar(command, index, state);
}

function consumeWindowsChar(command: string, index: number, state: LexState): number {
  const char = command[index]!;
  if (char === "^" && state.quote !== '"') {
    const next = command[index + 1];
    state.started = true;
    if (next === undefined) {
      state.uncertain = true;
      state.cwdUncertain = true;
    } else state.word += next;
    return index + 1;
  }
  const literal = char === "\\" || char === "%" || (char === "'" && !state.quote);
  if (!literal) return consumeChar(command, index, state);
  if (char === "%") state.dynamic = true;
  state.started = true;
  state.word += char;
  return index;
}

export function permissionShellSyntax(command: string, options: { readonly windowsShell?: boolean } = {}): PermissionSyntax {
  const windowsShell = options.windowsShell === true;
  const state: LexState = {
    segments: [], words: [], word: "", started: false, dynamic: false, braces: false, substitutions: [],
    homeExpansion: false, quote: "", ansiC: false, undecoded: false, quotedWord: false, bodiesUnknown: false,
    uncertain: false, cwdUncertain: false, successChain: true, lineBreak: false, piped: false,
    posixShell: !windowsShell, delimiterFor: undefined, heredocs: [],
  };
  for (let i = 0; i < command.length; i++) {
    i = windowsShell ? consumeWindowsChar(command, i, state) : consumeChar(command, i, state);
  }
  flushSegment(state, false);
  if (state.quote || state.delimiterFor || state.heredocs.length) {
    state.uncertain = true;
    state.cwdUncertain = true;
  }
  return { segments: state.segments, uncertain: state.uncertain, cwdUncertain: state.cwdUncertain, successChain: state.successChain };
}
