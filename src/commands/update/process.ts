import { spawn, type ChildProcess } from "node:child_process";

export interface UpdateCommand {
  readonly file: string;
  readonly args: readonly string[];
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
}

export interface RunOptions {
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number;
  readonly log?: ((line: string) => void) | undefined;
  readonly input?: string;
  readonly terminal?: boolean;
  readonly platform?: NodeJS.Platform;
}

export function throwIfCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error("update cancelled");
}

export function psQuote(value: string): string {
  if (/[\0\r\n]/.test(value)) throw new Error("invalid update command argument");
  return `'${value.replace(/'/g, "''")}'`;
}

export function windowsCommand(command: UpdateCommand): UpdateCommand {
  if (!/\.(?:cmd|bat|ps1)$/i.test(command.file)) return command;
  if (/\.(?:cmd|bat)$/i.test(command.file) && [command.file, ...command.args].some((value) => value.includes("%"))) {
    throw new Error("cannot safely pass percent-containing paths or arguments through an unidentified Windows command wrapper; use the original manager's Node/Bun entrypoint");
  }
  const invocation = `& ${psQuote(command.file)} ${command.args.map(psQuote).join(" ")}; if (-not $?) { exit 1 }; exit $LASTEXITCODE`;
  return { ...command, file: "powershell.exe", args: ["-NoProfile", "-NonInteractive", "-Command", invocation] };
}

function killTree(child: ChildProcess, platform: NodeJS.Platform, terminal: boolean, force: boolean): void {
  const signal = force ? "SIGKILL" : "SIGTERM";
  if (terminal || !child.pid) { child.kill(signal); return; }
  try {
    if (platform === "win32") {
      const killer = spawn("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
      killer.on("error", () => child.kill("SIGKILL"));
      return;
    }
    process.kill(-child.pid, signal);
  } catch { child.kill(signal); }
}

function capture(stream: ChildProcess["stdout"], log: RunOptions["log"]): () => string {
  let output = "";
  let tail = "";
  stream?.on("data", (chunk: Buffer) => {
    const text = chunk.toString();
    output = (output + text).slice(-16_384);
    const lines = (tail + text).split(/\r?\n/);
    tail = (lines.pop() ?? "").slice(-2048);
    for (const line of lines) if (line.trim()) log?.(line.slice(-2048).trimEnd());
  });
  return () => {
    if (tail.trim()) log?.(tail.trimEnd());
    return output.trim();
  };
}

function exitError(file: string, code: number | null, output: string): Error | undefined {
  if (code === 0) return undefined;
  const detail = output.split("\n").slice(-4).join(" ");
  return new Error(`${file} exited with status ${code ?? "error"}${detail ? ` — ${detail}` : ""}`);
}

export function runUpdateCommand(command: UpdateCommand, options: RunOptions = {}): Promise<string> {
  throwIfCancelled(options.signal);
  const platform = options.platform ?? process.platform;
  const launch = platform === "win32" ? windowsCommand(command) : command;
  const terminal = options.terminal === true;
  return new Promise((resolve, reject) => {
    const child = spawn(launch.file, [...launch.args], {
      ...(launch.cwd ? { cwd: launch.cwd } : {}),
      env: { ...process.env, ...launch.env, CI: "1" },
      stdio: terminal ? "inherit" : [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      detached: !terminal && platform !== "win32", windowsHide: true,
    });
    const stdout = capture(child.stdout, options.log);
    const stderr = capture(child.stderr, options.log);
    let failure: Error | undefined;
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let stopTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (error?: Error, output = ""): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      clearTimeout(stopTimer);
      options.signal?.removeEventListener("abort", abort);
      if (error) reject(error); else resolve(output);
    };
    const stop = (error: Error): void => {
      if (settled || failure) return;
      failure = error;
      killTree(child, platform, terminal, false);
      killTimer = setTimeout(() => killTree(child, platform, terminal, true), 1000);
      stopTimer = setTimeout(() => finish(error), 3000);
    };
    const abort = (): void => stop(new Error("update cancelled"));
    const timer = setTimeout(() => stop(new Error(`${command.file} timed out during update`)), options.timeoutMs ?? 600_000);
    options.signal?.addEventListener("abort", abort, { once: true });
    child.on("error", (error) => finish(failure ?? new Error(`could not run ${command.file}: ${error.message}`)));
    child.on("close", (code) => {
      const output = stdout();
      const diagnostic = stderr();
      finish(failure ?? exitError(command.file, code, diagnostic || output), output);
    });
    if (options.signal?.aborted) abort();
    if (options.input !== undefined) {
      child.stdin?.on("error", () => {});
      child.stdin?.end(options.input);
    }
  });
}
