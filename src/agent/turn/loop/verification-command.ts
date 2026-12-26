import { posix } from "node:path";
import type { ToolCall } from "../../../types.js";

export type Verification = {
  readonly task: string;
  readonly log?: string;
  readonly exitLabel?: string;
};

const PACKAGE_MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"]);
const CHECK_SCRIPTS = new Set(["build", "lint", "typecheck", "type-check", "test"]);
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)(?:__tests__|tests?|spec)\/.+\.native\.[jt]sx?$|(?:^|\/)test_[^/]+\.py$|_test\.py$/;
const LITERAL = /^(?:[\w@./:+\\-]+|"[\w@./:+\\ -]+"|'[\w@./:+\\ -]+')$/;

function literalPath(value: string): string | undefined {
  if (!LITERAL.test(value)) return;
  const path = value.replace(/^["']|["']$/g, "").replaceAll("\\", "/");
  if (!path.replace(/^[a-z]:\//i, "").includes(":")) return path;
}

function resource(path: string): string {
  return posix.normalize(path).normalize("NFC").toLowerCase();
}

function sourceTest(file: string, testRunner: boolean): string | undefined {
  const path = literalPath(file);
  if (!path || path.startsWith("-")) return;
  const key = resource(path);
  if (!testRunner && !TEST_FILE.test(key)) return;
  if (!/\.(?:[cm]?[jt]sx?|py)$/.test(key) || /(?:^|\/)(?:dist|build|out|node_modules)\//.test(key)) return;
  return `test:${posix.basename(key)}`;
}

function packageCheck(runner: string, args: string[]): string | undefined {
  const words = args.filter(arg => arg !== "--silent" && arg !== "-s");
  const script = words[0] === "run" ? words.slice(1) : words;
  if (script.length !== 1) return;
  const name = script[0]!;
  if (CHECK_SCRIPTS.has(name)) return name.replace("-", "");
  if (runner === "bun") return sourceTest(name, false);
}

function verificationTask(text: string): string | undefined {
  const [executable, ...args] = text.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
  if (!executable) return;
  const runner = executable.toLowerCase().replace(/\.(?:exe|cmd)$/, "");
  if (`${runner} ${args.join(" ")}` === "tsc --noEmit") return "typecheck";
  if (/^(?:node --test|vitest run|bun test)$/.test(`${runner} ${args[0]}`)) return testTarget(args.slice(1));
  if (/^python[\d.]* -m pytest$/.test(`${runner} ${args[0]} ${args[1]}`)) return testTarget(args.slice(2));
  if (/^(?:pytest|jest)$/.test(runner)) return testTarget(args);
  if (PACKAGE_MANAGERS.has(runner)) return packageCheck(runner, args);
  if (/^(?:node|tsx)$/.test(runner) && args.length === 1) return sourceTest(args[0]!, false);
}

function testTarget(args: string[]): string | undefined {
  if (!args.length) return "test";
  if (args.length === 1) return sourceTest(args[0]!, true);
}

function logCapture(text: string, trailer: string[]): Omit<Verification, "task"> | undefined {
  const path = literalPath(text.replace(/\s+2>&1$/, ""));
  if (!path || !/\.log$/i.test(path)) return;
  const log = posix.basename(resource(path));
  if (!trailer.length) return { log };
  const [assign, tail, report, exit] = trailer;
  if (assign !== "rc=$?" || !report || trailer.length > 4) return;
  const readBack = tail!.match(/^tail\s+-(?:n\s*)?\d+\s+(.+)$/)?.[1];
  if (readBack && literalPath(readBack) === path) return loggedStatus(log, report, exit);
}

function loggedStatus(log: string, report: string, exit?: string): Omit<Verification, "task"> | undefined {
  const propagate = /^exit (?:"\$rc"|\$rc)$/;
  if (exit !== undefined && !propagate.test(exit)) return;
  if (exit === undefined && propagate.test(report)) return { log };
  const exitLabel = report.match(/^echo\s+"([\w-]+)=\$rc"$/)?.[1];
  if (exitLabel) return { log, exitLabel };
}

function verificationBody(head: string): string | undefined {
  const directory = head.match(/^cd\s+(?:\/d\s+)?([^&]+?)\s*&&\s*/i);
  if (directory && !literalPath(directory[1]!)) return;
  return head.slice(directory?.[0].length ?? 0).replace(/^g?timeout\s+\d+[smh]?\s+/, "");
}

function parseVerification(command: string): Verification | undefined {
  if (command.length > 4096 || /[\r\n\0]/.test(command)) return;
  const [head, ...trailer] = command.split(";").map(part => part.trim());
  const body = verificationBody(head!);
  if (!body) return;
  const redirect = body.match(/\s+>\s*(.+)$/);
  const task = verificationTask(body.slice(0, redirect?.index));
  if (!task) return;
  if (!redirect) return trailer.length ? undefined : { task };
  const capture = logCapture(redirect[1]!, trailer);
  if (capture) return { task, ...capture };
}

export function foregroundVerification(call: ToolCall): Verification | undefined {
  if (call.name !== "shell.exec" || call.args.background === "always" || call.args.responder === true) return;
  if (typeof call.args.command !== "string") return;
  return parseVerification(call.args.command.trim());
}

export function createVerificationOrder() {
  const latest = new Map<string, number>();
  const tests = new Map<string, number>();
  return (check: Verification | undefined, position: number, explicit: boolean): number[] => {
    if (!check) return [];
    const waits = new Set<number>();
    const reserve = (owners: Map<string, number>, key: string) => {
      const previous = owners.get(key);
      if (previous !== undefined) waits.add(previous);
      owners.set(key, position);
    };
    if (check.log) reserve(latest, `log:${check.log}`);
    if (check.task === "test") {
      if (!explicit) reserve(latest, "build");
      for (const test of tests.values()) waits.add(test);
      tests.clear();
    }
    if (check.task.startsWith("test:")) {
      const suite = latest.get("test");
      if (suite !== undefined) waits.add(suite);
      reserve(tests, check.task);
    } else {
      reserve(latest, check.task);
    }
    return [...waits];
  };
}
