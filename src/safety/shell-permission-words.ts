export interface PermissionWord {
  readonly value: string;
  readonly dynamic: boolean;
  readonly homeExpansion?: boolean;
  readonly operator?: boolean;
}

export interface PermissionSegment {
  readonly words: readonly PermissionWord[];
  readonly piped: boolean;
}

export interface PermissionSyntax {
  readonly segments: readonly PermissionSegment[];
  readonly uncertain: boolean;
  readonly successChain: boolean;
}

interface LexState {
  segments: PermissionSegment[];
  words: PermissionWord[];
  word: string;
  started: boolean;
  dynamic: boolean;
  homeExpansion: boolean;
  quote: string;
  uncertain: boolean;
  successChain: boolean;
  piped: boolean;
}

const DYNAMIC_CHARS = new Set(["$", "`", "*", "?", "["]);
const SEPARATOR_CHARS = new Set([";", "\n", "|", "&"]);

function flushWord(state: LexState): void {
  if (state.started) {
    state.words.push({
      value: state.word,
      dynamic: state.dynamic,
      ...(state.homeExpansion ? { homeExpansion: true } : {}),
    });
  }
  state.word = "";
  state.started = false;
  state.dynamic = false;
  state.homeExpansion = false;
}

function flushSegment(state: LexState, nextPiped: boolean): void {
  flushWord(state);
  if (state.words.length) state.segments.push({ words: state.words, piped: state.piped });
  state.words = [];
  state.piped = nextPiped;
}

function dropLeadingFd(state: LexState): void {
  if (!state.started || !/^\d+$/.test(state.word)) {
    flushWord(state);
    return;
  }
  state.word = "";
  state.started = false;
  state.dynamic = false;
  state.homeExpansion = false;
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
  if (char === "<" && operator === "<<") state.uncertain = true;
  state.words.push({ value: operator, dynamic: false, operator: true });
  return end;
}

function consumeQuoted(state: LexState, char: string): void {
  if (char === state.quote) {
    state.quote = "";
    return;
  }
  state.word += char;
  if (state.quote === '"' && (char === "$" || char === "`")) state.dynamic = true;
}

function consumeComment(command: string, index: number, state: LexState): number {
  let end = index;
  while (end < command.length && command[end] !== "\n") end++;
  state.successChain = false;
  flushSegment(state, false);
  return end;
}

function consumeSeparator(char: string, next: string | undefined, index: number, state: LexState): number {
  const pipeline = char === "|" && next !== "|";
  if (!pipeline && !(char === "&" && next === "&")) state.successChain = false;
  flushSegment(state, char === "|" && next !== "|");
  return next === char || (char === "|" && next === "&") ? index + 1 : index;
}

function appendWordChar(char: string, next: string | undefined, state: LexState): void {
  if (char === "{" || char === "}") state.uncertain = true;
  if (char === "~" && !state.started) {
    state.homeExpansion = true;
    state.dynamic ||= Boolean(next && next !== "/" && !/\s/.test(next));
  }
  if (DYNAMIC_CHARS.has(char)) state.dynamic = true;
  state.started = true;
  state.word += char;
}

function consumeUnquotedChar(command: string, index: number, state: LexState): number {
  const char = command[index]!;
  const next = command[index + 1];
  if (char === "'" || char === '"') {
    state.started = true;
    state.quote = char;
    return index;
  }
  if (char === "#" && !state.started) return consumeComment(command, index, state);
  if (char === ">" || char === "<" || (char === "&" && next === ">")) return readRedirect(command, index, state);
  if (SEPARATOR_CHARS.has(char)) return consumeSeparator(char, next, index, state);
  if (/\s/.test(char)) {
    flushWord(state);
    return index;
  }
  if (char === "(" || char === ")") {
    state.uncertain = true;
    flushSegment(state, false);
    return index;
  }
  appendWordChar(char, next, state);
  return index;
}

function consumeEscape(next: string | undefined, state: LexState): void {
  state.started = true;
  if (next === undefined) state.uncertain = true;
  else if (next !== "\n") state.word += next;
}

export function permissionShellSyntax(command: string, options: { readonly windowsShell?: boolean } = {}): PermissionSyntax {
  const windowsShell = options.windowsShell === true;
  const state: LexState = {
    segments: [], words: [], word: "", started: false, dynamic: false,
    homeExpansion: false, quote: "", uncertain: false, successChain: true, piped: false,
  };
  for (let i = 0; i < command.length; i++) {
    const char = command[i]!;
    if (windowsShell) {
      if (char === "^" && state.quote !== '"') {
        const next = command[++i];
        state.started = true;
        if (next === undefined) state.uncertain = true;
        else state.word += next;
        continue;
      }
      if (char === "\\") {
        state.started = true;
        state.word += char;
        continue;
      }
      if (char === "%") {
        state.started = true;
        state.dynamic = true;
        state.word += char;
        continue;
      }
      if (char === "'" && !state.quote) {
        state.started = true;
        state.word += char;
        continue;
      }
    }
    if (char === "\\" && state.quote !== "'") {
      consumeEscape(command[++i], state);
    } else if (state.quote) {
      consumeQuoted(state, char);
    } else {
      i = consumeUnquotedChar(command, i, state);
    }
  }
  if (state.quote) state.uncertain = true;
  flushSegment(state, false);
  return { segments: state.segments, uncertain: state.uncertain, successChain: state.successChain };
}
