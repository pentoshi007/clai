function opening(text: string, index: number, context: string): string | undefined {
  const char = text[index];
  if (context === "'") return;
  if (char === "`") return "`";
  if (char === "(" && (context === ")" || text[index - 1] === "$")) return ")";
  if (context === ")" && (char === "'" || char === '"')) return char;
  return;
}

export function substitutionEnd(text: string, index: number): number | undefined {
  const opener = text[index] === "`" ? "`" : "$(";
  if (!text.startsWith(opener, index)) return;
  const stack = [opener === "`" ? "`" : ")"];
  for (let i = index + opener.length; i < text.length; i++) {
    const context = stack.at(-1)!;
    if (text[i] === context) {
      stack.pop();
      if (!stack.length) return i;
    } else if (text[i] === "\\" && context !== "'") i++;
    else {
      const closer = opening(text, i, context);
      if (closer) stack.push(closer);
    }
  }
  return text.length;
}

export function substitutionBody(text: string, start: number, end: number): string {
  return text.slice(start + (text[start] === "`" ? 1 : 2), end);
}

export function expandHeredoc(text: string, commands: string[]): string {
  const parts: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\\") {
      i++;
      continue;
    }
    const end = substitutionEnd(text, i);
    if (end === undefined) continue;
    commands.push(substitutionBody(text, i, end));
    parts.push(text.slice(start, i), "${_}");
    i = end;
    start = end + 1;
  }
  return parts.length ? parts.join("") + text.slice(start) : text;
}
