const HEREDOC = /^ {0,3}<<-?[ \t]*(['"]?)([A-Za-z_][\w-]*)\1[ \t]*\\(?:r\\)?n/gm;
const SHELL_OPTIONS = new Set(["timeoutMs", "background", "responder", "parentTaskId", "after"]);
const SHELL_FIELDS = new Set(["command", "cwd", "name", ...SHELL_OPTIONS]);

function insideCode(text: string, offset: number): boolean {
  const prefix = text.slice(0, offset);
  return (prefix.match(/^[ \t]*(?:`{3,}|~{3,})/gm)?.length ?? 0) % 2 !== 0;
}

function shellArguments(text: string, streaming: boolean): boolean {
  if (!text.endsWith("}")) return streaming;
  try {
    const value: unknown = JSON.parse(text);
    if (!value || typeof value !== "object" || !("command" in value) || typeof value.command !== "string") return false;
    const keys = Object.keys(value);
    const hasExecutionOptions = keys.some(key => SHELL_OPTIONS.has(key));
    return hasExecutionOptions && keys.every(key => SHELL_FIELDS.has(key));
  } catch {
    return streaming;
  }
}

function closedHeredoc(text: string, label: string, start: number): boolean {
  const closing = `\\n${label}"`;
  const index = text.lastIndexOf(closing);
  if (index < start) return false;
  const suffix = text.slice(index + closing.length).trim();
  return suffix === "}" || shellArguments('{"command":""' + suffix, false);
}

export function detachedHeredocStart(text: string, streaming = false): number | undefined {
  if (!text.includes("<<")) return undefined;
  for (const match of text.matchAll(HEREDOC)) {
    if (!streaming && !closedHeredoc(text, match[2]!, match.index + match[0].length - 2)) continue;
    if (!insideCode(text, match.index)) return match.index;
  }
  return undefined;
}

function argumentLine(line: string, streaming: boolean): boolean {
  if (line.startsWith("<<")) return streaming && /^<<-?[ \t]*['"]?[\w-]*['"]?[ \t]*(?:\\r?\\?)?$/.test(line);
  if (!line.startsWith("{")) return false;
  const key = line.slice(1).trimStart();
  if (streaming && ('"command"'.startsWith(key) || '"name"'.startsWith(key))) return true;
  if (/^"command"\s*:/.test(key)) return shellArguments(line, streaming);
  return streaming && /^"name"\s*:/.test(key) && !line.endsWith("}");
}

export function detachedArgumentStart(text: string, streaming = false): number | undefined {
  const heredoc = detachedHeredocStart(text, streaming);
  if (heredoc !== undefined || (!streaming && !text.includes("{"))) return heredoc;
  const trimmed = text.trimEnd();
  const start = trimmed.lastIndexOf("\n") + 1;
  const line = trimmed.slice(start).replace(/^ {0,3}/, "");
  const pending = streaming && !text.includes("\n", trimmed.length);
  if (!argumentLine(line, pending) || insideCode(text, start)) return undefined;
  return start;
}
