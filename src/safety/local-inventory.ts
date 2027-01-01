import { permissionShellSyntax, type PermissionWord } from "./shell-permission-words.js";

const lookup = new Set(["which", "where", "whereis", "type", "Get-Command"]);
const local = new Set(["ls", "pwd", "echo", "true", "false"]);
const identifier = /^[a-zA-Z_][a-zA-Z_0-9]*$/;
const executable = /^[a-zA-Z0-9_.+-]+$/;

function literalArguments(words: readonly PermissionWord[], variable?: string): string[] | undefined {
  const args: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    if (word.operator) {
      const dest = words[++i];
      if (!dest || dest.dynamic || dest.operator) return;
      if (word.value === ">&" && /^[012]$/.test(dest.value)) continue;
      if (word.value === ">" && dest.value === "/dev/null") continue;
      return;
    }
    if (word.dynamic && (!variable || word.value !== `$${variable}`)) return;
    args.push(word.value);
  }
  return args;
}

function isInventoryStep([head, ...args]: string[]): boolean {
  if (!head) return false;
  if (head === "set") return args.length === 1 && /^[-+][exu]+$/.test(args[0]!);
  if (head === "command") return /^-[vV]$/.test(args[0] ?? "") && args.length > 1;
  if (head === "printf") return args.length > 0 && !args[0]!.startsWith("-");
  return lookup.has(head) || local.has(head);
}

export function isLocalInventory(command: string): boolean {
  if (/[`\\(){}]|\$[('"\[]|\r/.test(command)) return false;
  const { segments, uncertain } = permissionShellSyntax(command);
  if (uncertain || !segments.length) return false;
  let variable: string | undefined;
  let expectingDo = false;
  for (const { words } of segments) {
    const args = literalArguments(words, variable);
    if (!args) return false;
    if (!variable && args[0] === "for") {
      if (!identifier.test(args[1] ?? "") || args[2] !== "in" || args.length < 4 || !args.slice(3).every(name => executable.test(name))) return false;
      variable = args[1];
      expectingDo = true;
      continue;
    }
    if (expectingDo && args.shift() !== "do") return false;
    expectingDo = false;
    if (variable && args.length === 1 && args[0] === "done") {
      variable = undefined;
      continue;
    }
    if (!isInventoryStep(args)) return false;
  }
  return !variable;
}
