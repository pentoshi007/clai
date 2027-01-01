import { commandAvailable } from "../os/pkgmgr.js";
import { getMachineSudoPassword } from "../store/credentials.js";
import type { ToolResult } from "../types.js";
import type { BackgroundSpawnSpec } from "./jobs.js";
import type { ToolRunOptions } from "./tool-types.js";
import { interactiveStdinKind, resolveShell, spawnArgv } from "./shell.js";
import {
  formatSudoStdinPassword,
  obtainSudoPassword,
} from "./sudo-session.js";

export { formatSudoStdinPassword } from "./sudo-session.js";

export type PreparedElevation =
  | { prepared: true; spec: BackgroundSpawnSpec }
  | { prepared: false; result: ToolResult };

const TTY_ONLY_MESSAGE =
  "This command needs a real terminal for its password/passphrase prompt (ssh, scp, rsync, gpg, passwd). " +
  "Start an interactive session with terminal.start and answer the prompt via terminal.send kind:\"secret\", " +
  "or rephrase it as a sudo command so clai can use the secure password modal.";

const WINDOWS_ELEVATION_MESSAGE =
  "This command needs elevation, which clai cannot automate on Windows without a terminal. " +
  "You can run without elevation, start an interactive session with terminal.start, or use an elevated terminal.";

type ShellEnv = ToolRunOptions["env"];

interface ElevatedShell {
  readonly program: string;
  readonly argv: readonly string[];
}

function elevatedShell(command: string, env: ShellEnv): ElevatedShell {
  const shell = resolveShell() ?? "sh";
  const assignments = Object.entries(env ?? {}).map(([name, value]) => `${name}=${value}`);
  return assignments.length ? { program: "env", argv: [...assignments, shell, "-c", command] } : { program: shell, argv: ["-c", command] };
}

function truncateForPrompt(command: string, max = 160): string {
  const oneLine = command.replace(/\s+/g, " ").trim();
  return oneLine.length <= max ? oneLine : `${oneLine.slice(0, max - 1)}…`;
}

export async function preparePrivilegedBackgroundArgv(
  command: string,
  argv: string[],
  options: {
    cwd?: string | undefined;
    signal?: AbortSignal | undefined;
    onOutput?: ToolRunOptions["onOutput"];
    requestSecret?: ToolRunOptions["requestSecret"];
    title?: string | undefined;
    prompt?: string | undefined;
  },
  dependencies: {
    available?: ((command: string) => Promise<boolean>) | undefined;
    runAuth?: (typeof spawnArgv) | undefined;
    isRoot?: (() => boolean) | undefined;
  } = {},
): Promise<PreparedElevation> {
  const isRoot = dependencies.isRoot ?? (() => process.getuid?.() === 0);
  if (isRoot()) {
    return { prepared: true, spec: { command, argv: [...argv] } };
  }
  const available = dependencies.available ?? commandAvailable;
  if (!(await available("sudo"))) {
    return {
      prepared: false,
      result: {
        ok: false,
        exitCode: 1,
        output: "This background command requires administrator access, but sudo is unavailable.",
      },
    };
  }
  const outcome = await obtainSudoPassword(
    {
      requestSecret: options.requestSecret,
      operation: { name: "shell.exec", args: { executable: "sudo", argv: ["-S", "-p", "", command, ...argv], cwd: options.cwd } },
      title: options.title ?? "Administrator access",
      prompt:
        options.prompt ??
        "Enter your password for sudo. It is sent only to sudo stdin, kept in memory for a few minutes so parallel privileged commands don't ask again, and never written to disk. Esc cancels.",
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.onOutput ? { onOutput: options.onOutput } : {}),
    },
    { ...(dependencies.runAuth ? { runAuth: dependencies.runAuth } : {}) },
  );
  if (outcome.status === "cancelled") {
    return {
      prepared: false,
      result: {
        ok: false,
        exitCode: 130,
        output: "Administrator authentication cancelled; no background job was started.",
      },
    };
  }
  if (outcome.status === "failed") {
    return {
      prepared: false,
      result: {
        ok: false,
        exitCode: 1,
        output: `sudo authentication failed; no background job was started.\n${outcome.detail}`.trim(),
      },
    };
  }

  const stdinText = formatSudoStdinPassword(outcome.password);
  return {
    prepared: true,
    spec: {
      command: "sudo",
      argv: ["-S", "-p", "", command, ...argv],
      stdinText,
      display: ["sudo", command, ...argv].join(" "),
    },
  };
}

export async function prepareElevatedBackgroundCommand(
  shellCommand: string,
  options: Parameters<typeof preparePrivilegedBackgroundArgv>[2] & { readonly env?: ShellEnv },
  dependencies?: Parameters<typeof preparePrivilegedBackgroundArgv>[3],
): Promise<PreparedElevation | undefined> {
  const kind = interactiveStdinKind(shellCommand);
  if (!kind) return undefined;
  if (kind === "tty") {
    return {
      prepared: false,
      result: { ok: false, exitCode: 1, output: TTY_ONLY_MESSAGE },
    };
  }
  if (process.platform === "win32") {
    return {
      prepared: false,
      result: { ok: false, exitCode: 1, output: WINDOWS_ELEVATION_MESSAGE },
    };
  }
  const { program, argv } = elevatedShell(shellCommand, options.env);
  return preparePrivilegedBackgroundArgv(
    program,
    [...argv],
    {
      ...options,
      prompt:
        options.prompt ??
        `Enter your password for sudo. Command: ${truncateForPrompt(shellCommand)}. It is sent only to sudo stdin and is never stored. Esc cancels.`,
    },
    dependencies,
  );
}

async function elevationGate(
  command: string,
  requestSecret: ToolRunOptions["requestSecret"],
  isRoot: () => boolean,
  available: (name: string) => Promise<boolean>,
): Promise<"ready" | ToolResult | undefined> {
  const kind = interactiveStdinKind(command);
  if (!kind) return undefined;
  if (kind === "tty") return { ok: false, exitCode: 1, output: TTY_ONLY_MESSAGE };
  if (process.platform === "win32") return { ok: false, exitCode: 1, output: WINDOWS_ELEVATION_MESSAGE };
  if (isRoot()) return undefined;
  if (!requestSecret) {
    try {
      if (await getMachineSudoPassword() === undefined) return undefined;
    } catch {
      return { ok: false, exitCode: 1, output: "Machine sudo credentials could not be unlocked. Check /creds; no command was started." };
    }
  }
  if (await available("sudo")) return "ready";
  return {
    ok: false, exitCode: 1,
    output: "This command needs administrator access, but sudo is unavailable. " +
      "Run it without elevation or in an interactive session via terminal.start.",
  };
}

export async function tryRunElevatedWithoutTty(
  command: string,
  options: Pick<import("./shell.js").SpawnArgvArgs, "cwd" | "timeoutMs" | "signal" | "onOutput" | "offerForeground"> & Pick<ToolRunOptions, "requestSecret" | "env">,
  dependencies: {
    available?: ((command: string) => Promise<boolean>) | undefined;
    run?: (typeof spawnArgv) | undefined;
    isRoot?: (() => boolean) | undefined;
  } = {},
): Promise<ToolResult | undefined> {
  const isRoot = dependencies.isRoot ?? (() => process.getuid?.() === 0);
  const gate = await elevationGate(command, options.requestSecret, isRoot, dependencies.available ?? commandAvailable);
  if (gate !== "ready") return gate;
  const run = dependencies.run ?? spawnArgv;
  const shell = elevatedShell(command, options.env);
  const argv = ["-S", "-p", "", shell.program, ...shell.argv];
  const outcome = await obtainSudoPassword(
    {
      requestSecret: options.requestSecret,
      operation: { name: "shell.exec", args: { command, cwd: options.cwd, executable: "sudo", argv, timeoutMs: options.timeoutMs } },
      title: "Administrator access",
      prompt: `Enter your password for sudo. Command: ${truncateForPrompt(command)}. It is sent only to sudo stdin, kept in memory for a few minutes so parallel privileged commands don't ask again, and never written to disk. Esc cancels.`,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.onOutput ? { onOutput: options.onOutput } : {}),
    },
    { ...(dependencies.run ? { runAuth: dependencies.run } : {}) },
  );
  if (outcome.status === "cancelled") {
    return {
      ok: false,
      exitCode: 130,
      output:
        "Administrator authentication cancelled. Re-run and enter your password, or run without sudo.",
    };
  }
  if (outcome.status === "failed") {
    return {
      ok: false,
      exitCode: 1,
      output: `sudo authentication failed.\n${outcome.detail}`.trim(),
    };
  }

  const stdinPassword = formatSudoStdinPassword(outcome.password);
  return run({
    command: "sudo",
    argv,
    stdinText: stdinPassword,
    offerForeground: options.offerForeground,
    cwd: options.cwd,
    timeoutMs: options.timeoutMs,
    signal: options.signal,
    onOutput: options.onOutput,
    interactiveStdin: false,
  });
}
