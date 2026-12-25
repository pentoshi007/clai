const STRING = /"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y;
const SCALAR = /(?:-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)(?![\w.+-])/y;

type Expected = "value" | "value or ]" | "key" | "key or }" | "colon" | "separator" | "end";

const EXPECTATIONS: Readonly<Record<Expected, string>> = {
  value: "a value",
  "value or ]": "a value or ]",
  key: "a name in double quotes",
  "key or }": "a name in double quotes or }",
  colon: "a colon",
  separator: "a comma or closing bracket",
  end: "the end of the file",
};

function blank(text: string): string {
  return text.replace(/[^\r\n]/g, " ");
}

function stringEnd(text: string, start: number): number {
  let index = start + 1;
  while (index < text.length && text[index] !== '"') index += text[index] === "\\" ? 2 : 1;
  return Math.min(text.length, index + 1);
}

function commentEnd(text: string, start: number): number {
  const block = text[start + 1] === "*";
  const end = text.indexOf(block ? "*/" : "\n", start + 2);
  if (end < 0) return text.length;
  return block ? end + 2 : end;
}

function blankComments(text: string): string {
  let out = "";
  let index = 0;
  while (index < text.length) {
    const comment = text[index] === "/" && (text[index + 1] === "/" || text[index + 1] === "*");
    const end = comment ? commentEnd(text, index) : text[index] === '"' ? stringEnd(text, index) : index + 1;
    const part = text.slice(index, end);
    out += comment ? blank(part) : part;
    index = end;
  }
  return out;
}

function blankTrailingCommas(text: string): string {
  return text.replace(/"(?:[^"\\]|\\[^])*"?|,(?=\s*[}\]])/g, (match) => match === "," ? " " : match);
}

function toJson(text: string): string {
  return blankTrailingCommas(blankComments(text.replace(/^\uFEFF/, " ")));
}

export function parseJsonc(text: string): unknown {
  return JSON.parse(toJson(text));
}

export function parseJsoncConfig(text: string): unknown {
  const json = toJson(text);
  return json.trim() ? JSON.parse(json) : {};
}

function tokenEnd(pattern: RegExp, text: string, start: number): number | undefined {
  pattern.lastIndex = start;
  return pattern.test(text) ? pattern.lastIndex : undefined;
}

function firstMistake(json: string): { offset: number; expected: Expected } | undefined {
  const closers: string[] = [];
  let expected: Expected = "value";
  let offset = 0;
  const afterValue = (): Expected => closers.length ? "separator" : "end";
  while (true) {
    while (/[ \t\r\n]/.test(json[offset] ?? "")) offset += 1;
    const char = json[offset];
    if (char === undefined) return expected === "end" ? undefined : { offset, expected };
    const wantsValue = expected.startsWith("value");
    const wantsKey = expected.startsWith("key");
    let end = offset + 1;
    if (char === closers.at(-1) && (expected === "separator" || expected.endsWith(char))) {
      closers.pop();
      expected = afterValue();
    } else if (expected === "separator" && char === ",") {
      expected = closers.at(-1) === "}" ? "key" : "value";
    } else if (expected === "colon" && char === ":") {
      expected = "value";
    } else if (wantsValue && (char === "{" || char === "[")) {
      closers.push(char === "{" ? "}" : "]");
      expected = char === "{" ? "key or }" : "value or ]";
    } else {
      const token = char === '"' && (wantsValue || wantsKey) ? tokenEnd(STRING, json, offset)
        : wantsValue ? tokenEnd(SCALAR, json, offset) : undefined;
      if (token === undefined) return { offset, expected };
      end = token;
      expected = wantsKey ? "colon" : afterValue();
    }
    offset = end;
  }
}

export function describeJsoncError(text: string): string | undefined {
  const mistake = firstMistake(toJson(text));
  if (!mistake) return undefined;
  const before = text.slice(0, mistake.offset).split(/\r\n?|\n/);
  return `line ${before.length}, column ${before.at(-1)!.length + 1}: expected ${EXPECTATIONS[mistake.expected]}`;
}
