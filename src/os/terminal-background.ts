import type { RescueProcess } from "./terminal-rescue.js";
import { writeTerminalDirect, type TerminalWriteStream } from "./terminal-write.js";

export interface BackgroundTerminal {
  readonly stdin?: Pick<NodeJS.ReadStream, "on" | "off" | "isRaw">;
  readonly stdout?: TerminalWriteStream;
  readonly proc?: RescueProcess;
  readonly env?: NodeJS.ProcessEnv;
}

const query = "\x1b]11;?\x07";
const report = /\x1b\]11;(rgb:([\da-f]{1,4})\/([\da-f]{1,4})\/([\da-f]{1,4}))(?:\x07|\x1b\\)/i;

function channel(hex: string): number {
  return Math.round(parseInt(hex, 16) * 255 / (16 ** hex.length - 1));
}

function isLight(rgb: number): boolean {
  return 0.299 * (rgb >> 16) + 0.587 * ((rgb >> 8) & 255) + 0.114 * (rgb & 255) >= 128;
}

export function installTerminalBackground(
  target: string,
  terminal: BackgroundTerminal = {},
): () => void {
  const { stdin = process.stdin, stdout = process.stdout, proc = process, env = process.env } = terminal;
  if (!/^#[\da-f]{6}$/i.test(target) || !stdin.isRaw ||
    env.TMUX || env.STY || /^(?:dumb|screen|tmux)(?:-|$)/i.test(env.TERM ?? "")) return () => {};

  const rgb = parseInt(target.slice(1), 16);
  let original: string | undefined;
  let partial = "";
  const timer = setTimeout(stop, 500);
  timer.unref?.();

  function stop(): void {
    clearTimeout(timer);
    stdin.off("data", observe);
    partial = "";
  }

  function restore(): void {
    stop();
    if (!original) return;
    proc.off("exit", restore);
    writeTerminalDirect("\x1b]11;" + original + "\x07", stdout);
    original = undefined;
  }

  function observe(chunk: Buffer | string): void {
    if (chunk.length > 4096) return stop();
    const text = partial + chunk.toString();
    if (text.includes("\x1b[200~")) return stop();
    const match = report.exec(text);
    if (!match) {
      const prefix = text.lastIndexOf("\x1b]11;");
      const start = prefix >= 0 ? prefix : text.lastIndexOf("\x1b");
      partial = start >= 0 && text.length - start <= 32 ? text.slice(start) : "";
      return;
    }
    stop();
    const red = channel(match[2]!);
    const green = channel(match[3]!);
    const blue = channel(match[4]!);
    const current = (red << 16) | (green << 8) | blue;
    if (current === rgb || isLight(current) !== isLight(rgb)) return;
    original = match[1]!;
    proc.on("exit", restore);
    writeTerminalDirect("\x1b]11;" + target + "\x07", stdout);
  }

  stdin.on("data", observe);
  writeTerminalDirect(query, stdout);
  return restore;
}
