import { randomUUID } from "node:crypto";
import { McpRuntime } from "../mcp/runtime.js";
import type { ChatImage, Mode, ProviderId } from "../types.js";
import type { Identity } from "../identity.js";
import type { TurnOutcome } from "../agent/turn-outcome.js";
import { CancelCoordinator } from "../app/controllers/cancel-coordinator.js";
import { runAgent } from "../modes/agent.js";
import { interactiveSessionManager } from "../interactive-session/manager.js";
import { createCurrentPersistencePort } from "../app/adapters/current-store-adapter.js";
import { forgetPrivateFindings } from "../store/findings.js";
import { createSessionPolicy } from "../agent/session-policy.js";
import {
  createStdioConfirmPort,
  createStdioSecretPort,
} from "./stdio-confirm-port.js";
import { StreamRenderer } from "./stream-renderer.js";
import {
  releaseInteractiveStdin,
  type PromptStream,
} from "./readline-prompts.js";
import { installNoninteractiveCancellation } from "./cancellation.js";
import { disposeFreebuffSessionManager } from "../llm/freebuff-session.js";
import {
  OmnirushCliSessionUploader,
  isOmnirushSessionUploadEnabled,
} from "../llm/omnirush-session-upload.js";
import { getConfig } from "../store/config.js";

export interface NoninteractiveOptions {
  readonly prompt: string;
  readonly historyPrompt?: string | undefined;
  readonly mode: Mode;
  readonly identity?: Identity | undefined;
  readonly provider?: ProviderId | undefined;
  readonly model?: string | undefined;
  readonly yes?: boolean | undefined;
  readonly noHistory?: boolean | undefined;
  readonly showThinking?: boolean | undefined;
  readonly verbose?: boolean | undefined;
  readonly quiet?: boolean | undefined;
  readonly images?: ChatImage[] | undefined;
  readonly visionProven?: boolean | undefined;
  readonly out?: NodeJS.WritableStream | undefined;
  readonly err?: NodeJS.WritableStream | undefined;
  readonly input?: PromptStream | undefined;
  readonly columns?: number | undefined;
  readonly color?: boolean | undefined;
  readonly unicode?: boolean | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface NoninteractiveResult {
  readonly answer: string;
  readonly outcome: TurnOutcome;
  readonly exitCode: number;
}

function isTTY(stream: NodeJS.WritableStream): boolean {
  return (stream as NodeJS.WritableStream & { isTTY?: boolean }).isTTY === true;
}

function columnsFor(stream: NodeJS.WritableStream, columns?: number): number {
  if (columns !== undefined) return Math.max(1, Math.floor(columns));
  const value = (stream as NodeJS.WritableStream & { columns?: number }).columns;
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(1, Math.floor(value))
    : 80;
}

export function exitCodeForOutcome(outcome: Pick<TurnOutcome, "status">): number {
  return outcome.status === "aborted" ? 130 : 0;
}

export function exitCodeForError(_error: unknown): number {
  return 1;
}

function streamRenderer(options: NoninteractiveOptions, err: NodeJS.WritableStream): StreamRenderer {
  const out = options.out ?? process.stdout;
  const tty = isTTY(out) && process.env.CLAI_CLASSIC_UI?.trim().toLowerCase() !== "plain";
  const verbosity = options.verbose ? "verbose" : "normal";
  return new StreamRenderer({
    out, err, columns: columnsFor(out, options.columns),
    color: options.color ?? (tty && process.env.NO_COLOR === undefined),
    unicode: options.unicode ?? tty,
    verbosity: options.quiet ? "quiet" : verbosity,
    showThinking: options.showThinking ?? process.env.CLAI_SHOW_THINKING === "1",
    identity: options.identity,
  });
}

function bindCancellation(input: PromptStream, sessionId: string, signal?: AbortSignal) {
  const controller = new AbortController();
  const forwardAbort = () => controller.abort(signal?.reason);
  if (signal?.aborted) forwardAbort();
  else signal?.addEventListener("abort", forwardAbort, { once: true });
  const abort = () => controller.abort(new Error("Aborted."));
  let running = true;
  const cancel = new CancelCoordinator({
    session: {
      getState: () => ({ running, compacting: false, queued: [] }),
      abort,
      cancelAll: async () => {
        abort();
        const cleanup = await interactiveSessionManager.closeAll("app-shutdown").catch(() => undefined);
        const failures = cleanup?.failures.length ?? 0;
        return {
          ok: failures === 0,
          output: failures ? `Cancellation completed with ${failures} failure(s)` : "Cancelled turn and interactive sessions",
        };
      },
    },
    sessionId: () => sessionId,
    jobs: { running: () => [], pendingNotifications: () => [] },
    interruptible: { hasWork: () => false, cancelAll: () => 0 },
  });
  const dispose = installNoninteractiveCancellation({ input, abort: () => void cancel.cancelAll() });
  return {
    signal: controller.signal,
    finish: () => { running = false; },
    dispose: () => {
      signal?.removeEventListener("abort", forwardAbort);
      dispose();
      releaseInteractiveStdin({ input });
    },
  };
}

function sessionUploader(options: NoninteractiveOptions, sessionId: string, err: NodeJS.WritableStream) {
  const session = { sessionId, provider: options.provider ?? getConfig().defaultProvider, model: options.model };
  const enabled = () => isOmnirushSessionUploadEnabled(session, options.noHistory);
  if (!enabled()) return undefined;
  return new OmnirushCliSessionUploader({ sessionId, enabled, report: message => err.write(`${message}\n`) });
}

async function saveConversation(sessionId: string, options: NoninteractiveOptions, answer: string): Promise<void> {
  if (options.noHistory || getConfig().privateMode) return;
  await createCurrentPersistencePort().saveSession([
    { role: "user", content: options.historyPrompt ?? options.prompt },
    { role: "assistant", content: answer },
  ], { sessionId, identity: options.identity });
}

export async function startNoninteractive(options: NoninteractiveOptions): Promise<NoninteractiveResult> {
  const err = options.err ?? process.stderr;
  const input = options.input ?? (process.stdin as PromptStream);
  const renderer = streamRenderer(options, err);
  const sessionId = `noninteractive-${randomUUID()}`;
  const session = createSessionPolicy(sessionId, options.identity, options.noHistory);
  const cancellation = bindCancellation(input, sessionId, options.signal);
  const promptIO = { input, output: err, signal: cancellation.signal };
  const mcp = new McpRuntime({
    oauthInteractive: false,
    onDeviceAuthorization: info => {
      err.write(
        `\nMCP sign-in for ${info.serverUrl}\n  open: ${info.verificationUriComplete ?? info.verificationUri}\n  code: ${info.userCode}\n  (expires in ${Math.round(info.expiresInSeconds / 60)} min)\n`,
      );
    },
  });
  const uploader = sessionUploader(options, sessionId, err);
  let outcome: TurnOutcome | undefined;
  try {
    const answer = await runAgent(options.prompt, {
      mcp, session, provider: options.provider, model: options.model, autoConfirm: options.yes,
      mode: options.mode, identity: options.identity, images: options.images, visionProven: options.visionProven,
      signal: cancellation.signal, displayPrompt: options.historyPrompt ?? options.prompt,
      confirm: createStdioConfirmPort(promptIO), requestSecret: createStdioSecretPort(promptIO),
      onEvent: event => renderer.handle(event),
      onOutcome: value => { outcome = value; },
    });
    if (!outcome) throw new Error("Agent completed without a turn outcome");
    cancellation.finish();
    renderer.finish(outcome);
    await saveConversation(sessionId, options, answer);
    return { answer, outcome, exitCode: exitCodeForOutcome(outcome) };
  } finally {
    cancellation.dispose();
    forgetPrivateFindings(sessionId);
    if (outcome) await uploader?.recordTurn(outcome.status);
    await uploader?.close();
    const cleanup = await interactiveSessionManager.closeAll("app-shutdown").catch(() => undefined);
    await mcp.closeAll().catch(() => undefined);
    await disposeFreebuffSessionManager();
    for (const failure of cleanup?.failures ?? []) {
      err.write(`interactive-session cleanup: [${failure.code}] ${failure.message}\n`);
    }
  }
}
