import type { ToolCall, ToolResult } from "../types.js";
import type { SecretPort } from "../app/ports/secret-port.js";
import type { ToolRunOptions } from "./tool-types.js";
import { spawnArgv } from "./shell.js";
import { getMachineSudoPassword } from "../store/credentials.js";
import { registerKnownSecret, redactKnownSecrets } from "../security/known-secrets.js";


export const SUDO_SESSION_TTL_MS = 5 * 60_000;

export function formatSudoStdinPassword(password: string): string {
  return `${password.replace(/[\r\n]+$/g, "")}\n`;
}

export type SudoAuthOutcome =
  | {
      readonly status: "granted";
      readonly password: string;
      readonly fromCache: boolean;
    }
  | { readonly status: "cancelled" }
  | { readonly status: "failed"; readonly detail: string };

export interface SudoAuthOptions {
  readonly requestSecret?: SecretPort["request"] | undefined;
  readonly operation?: ToolCall | undefined;
  readonly title: string;
  readonly prompt: string;
  readonly signal?: AbortSignal | undefined;
  readonly onOutput?: ToolRunOptions["onOutput"];
}

export interface SudoAuthDependencies {
  readonly runAuth?: ((args: {
    command: string;
    argv: string[];
    stdinText?: string | undefined;
    timeoutMs?: number | undefined;
    signal?: AbortSignal | undefined;
    onOutput?: ToolRunOptions["onOutput"];
    noArtifact?: boolean | undefined;
    interactiveStdin?: boolean | "auto" | undefined;
  }) => Promise<ToolResult>) | undefined;
  readonly getStoredPassword?: (() => Promise<string | undefined>) | undefined;
  readonly now?: (() => number) | undefined;
  readonly ttlMs?: number | undefined;
}

let cachedPassword: { value: string; expiresAt: number } | undefined;
let inFlightAuth: Promise<SudoAuthOutcome> | undefined;

function awaitSharedAuth(task: Promise<SudoAuthOutcome>, signal?: AbortSignal): Promise<SudoAuthOutcome> {
  if (!signal) return task;
  return new Promise((resolve, reject) => {
    const abort = () => resolve({ status: "cancelled" });
    signal.addEventListener("abort", abort, { once: true });
    task.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

async function validateSudoPassword(
  password: string,
  stored: boolean,
  options: SudoAuthOptions,
  runAuth: NonNullable<SudoAuthDependencies["runAuth"]>,
): Promise<SudoAuthOutcome> {
  registerKnownSecret(password);
  let auth: ToolResult;
  try {
    auth = await runAuth({
      command: "sudo", argv: ["-S", "-p", "", "-v"], stdinText: formatSudoStdinPassword(password),
      timeoutMs: 30_000, signal: options.signal, onOutput: options.onOutput, noArtifact: true, interactiveStdin: false,
    });
  } catch (error) {
    if (options.signal?.aborted) return { status: "cancelled" };
    const reason = error instanceof Error ? error.message : String(error);
    return { status: "failed", detail: redactKnownSecrets(`sudo authentication could not start: ${reason}`) };
  }
  if (options.signal?.aborted || auth.exitCode === 130) return { status: "cancelled" };
  if (auth.ok) return { status: "granted", password, fromCache: false };
  const prefix = stored ? "Stored machine sudo password was rejected; update or remove it in /creds. " : "";
  return { status: "failed", detail: prefix + redactKnownSecrets(auth.output).trim().slice(0, 400) };
}

async function authenticate(options: SudoAuthOptions, dependencies: SudoAuthDependencies): Promise<SudoAuthOutcome> {
  const { signal, title, prompt, operation, requestSecret } = options;
  let stored: string | undefined;
  try {
    stored = await (dependencies.getStoredPassword ?? getMachineSudoPassword)();
  } catch {
    return { status: "failed", detail: "The machine credential could not be unlocked. Check /creds; no password prompt was opened." };
  }
  if (signal?.aborted) return { status: "cancelled" };
  if (stored === undefined && !requestSecret) {
    return { status: "failed", detail: "No machine sudo credential or secure password prompt is available. Configure /creds or use an interactive terminal." };
  }
  const password = stored ?? await requestSecret?.({ title, prompt, operation, signal }).catch(() => undefined);
  if (password === undefined || signal?.aborted) return { status: "cancelled" };
  return validateSudoPassword(password, stored !== undefined, options, dependencies.runAuth ?? spawnArgv);
}

export function obtainSudoPassword(
  options: SudoAuthOptions,
  dependencies: SudoAuthDependencies = {},
): Promise<SudoAuthOutcome> {
  if (options.signal?.aborted) return Promise.resolve({ status: "cancelled" });
  const now = dependencies.now ?? Date.now;
  if (cachedPassword && now() < cachedPassword.expiresAt) {
    return Promise.resolve({ status: "granted", password: cachedPassword.value, fromCache: true });
  }
  if (inFlightAuth) return awaitSharedAuth(inFlightAuth, options.signal);
  cachedPassword = undefined;
  const task = authenticate(options, dependencies).then((outcome): SudoAuthOutcome => {
    if (inFlightAuth !== task || options.signal?.aborted) return { status: "cancelled" };
    if (outcome.status === "granted") {
      cachedPassword = { value: outcome.password, expiresAt: now() + (dependencies.ttlMs ?? SUDO_SESSION_TTL_MS) };
    }
    return outcome;
  }).finally(() => {
    if (inFlightAuth === task) inFlightAuth = undefined;
  });
  inFlightAuth = task;
  return task;
}

export function looksLikeSudoAuthError(output: string): boolean {
  return /(?:sorry, try again|incorrect password|authentication failure|sudo: \d+ incorrect password)/i.test(
    output,
  );
}

export function evictSudoSession(expected?: string): void {
  if (expected === undefined || cachedPassword?.value === expected) {
    cachedPassword = undefined;
  }
}

export function resetSudoSession(): void {
  cachedPassword = undefined;
  inFlightAuth = undefined;
}
