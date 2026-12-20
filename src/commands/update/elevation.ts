import { evictSudoSession, formatSudoStdinPassword, looksLikeSudoAuthError, obtainSudoPassword } from "../../tools/sudo-session.js";
import { ELEVATION_TIMEOUT_MS, type PerformUpdateOptions } from "./installers.js";
import { runUpdateCommand, throwIfCancelled, type UpdateCommand } from "./process.js";

export async function authorizeUpdate(destination: string, options: PerformUpdateOptions) {
  throwIfCancelled(options.signal);
  if (!options.elevation && !options.requestSecret) return undefined;
  const auth = options.elevation?.auth ?? await obtainSudoPassword({
    requestSecret: options.requestSecret,
    operation: { name: "clai.update", args: { version: options.version, destination, manager: options.method.type, elevation: "sudo" } },
    title: "Administrator access",
    prompt: `Updating clai at ${destination} needs administrator permission. Enter your sudo password; Esc cancels.`,
    signal: options.signal,
  });
  if (auth.status === "cancelled") throw new Error("update cancelled before installation");
  if (auth.status === "failed") throw new Error(`sudo authentication failed — could not update ${destination}`);
  return { auth };
}

function sudoMode(stdio: PerformUpdateOptions["stdio"], password: string | undefined) {
  if (password !== undefined) return { flags: ["-S", "-p", ""], terminal: false, input: formatSudoStdinPassword(password) };
  if (stdio === "inherit" && process.stdin.isTTY && process.stderr.isTTY) return { flags: [], terminal: true };
  return { flags: ["-n"], terminal: false };
}

function sudoFailure(error: unknown, destination: string, method: string, interactive: boolean): Error {
  const detail = error instanceof Error ? error.message : String(error);
  const operation = method === "binary" ? `replace ${destination}` : `update protected ${method} installation at ${destination}`;
  const hint = interactive ? "" : " Open an interactive terminal for the administrator prompt or use /update inside clai.";
  return new Error(`could not ${operation} — ${detail}.${hint}`);
}

export async function runElevatedUpdate(command: UpdateCommand, destination: string, options: PerformUpdateOptions): Promise<void> {
  const elevation = await authorizeUpdate(destination, options);
  const password = elevation?.auth.password;
  const { flags, ...mode } = sudoMode(options.stdio, password);
  const binary = options.method.type === "binary";
  const timeoutMs = mode.terminal ? 180_000 : ELEVATION_TIMEOUT_MS;
  if (mode.terminal) options.log?.(`Administrator permission needed for ${destination}. sudo may ask for your password.`);
  throwIfCancelled(options.signal);
  try {
    await runUpdateCommand({ ...command, file: "sudo", args: [...flags, "--", command.file, ...command.args] }, {
      ...mode,
      signal: binary && !mode.terminal ? undefined : options.signal,
      log: options.log,
      ...(binary ? { timeoutMs } : {}),
    });
  } catch (error) {
    throwIfCancelled(options.signal);
    if (elevation && looksLikeSudoAuthError(String(error))) evictSudoSession(password);
    throw sudoFailure(error, destination, options.method.type, mode.terminal || !!elevation);
  }
}
