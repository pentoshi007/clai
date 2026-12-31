
import type { Mode, ProviderId, ReasoningPreference } from "../../types.js";
import type { AnyAppEvent } from "../../app/events/app-event.js";
import type { Clock, IdFactory } from "../../app/events/sequencer.js";
import type { AgentPort } from "../../app/ports/agent-port.js";
import type { PersistencePort } from "../../app/ports/persistence-port.js";
import type { JobsPort } from "../../app/ports/jobs-port.js";
import type { UpdatesPort } from "../../app/ports/updates-port.js";
import type { ClipboardPort } from "../../app/ports/clipboard-port.js";
import type { ConfirmationPort } from "../../app/ports/confirm-port.js";
import type { SecretPort } from "../../app/ports/secret-port.js";
import type { QuestionPort } from "../../app/ports/question-port.js";
import { createCurrentAgentPort } from "../../app/adapters/current-agent-adapter.js";
import { createCurrentPersistencePort } from "../../app/adapters/current-store-adapter.js";
import { createCurrentJobsPort } from "../../app/adapters/current-jobs-adapter.js";
import { createCurrentInteractiveSessionsPort } from "../../app/adapters/current-interactive-sessions-adapter.js";
import type { InteractiveSessionsPort } from "../../app/ports/interactive-sessions-port.js";
import { createCurrentUpdatesPort } from "../../app/adapters/current-updates-adapter.js";
import { createSystemClipboardPort } from "../../app/adapters/in-memory-clipboard-adapter.js";
import { SessionController } from "../../app/controllers/session-controller.js";
import type { Identity } from "../../identity.js";
import { CancelCoordinator } from "../../app/controllers/cancel-coordinator.js";
import {
  buildDefaultCommandRegistry,
  type CommandRegistry,
} from "../../app/commands/registry.js";
import { ActionRouter } from "../actions/action-router.js";
import { FocusController } from "../controllers/focus-controller.js";
import { SelectionController } from "../controllers/selection-controller.js";
import { ToastController, toastReadingMs } from "../controllers/toast-controller.js";
import { isProviderFailureStatus } from "../../llm/key-rotation.js";
import { InterruptibleController } from "../controllers/interruptible-controller.js";
import { OverlayController } from "../controllers/overlay-controller.js";
import { attachAgentViews, type AgentViews } from "../agents/agent-views.js";
import { SubagentFeeds } from "../agents/subagent-feeds.js";
import { McpRuntime, type McpRuntimeOptions } from "../../mcp/runtime.js";
import { openSystemBrowser, systemBrowserAvailable } from "../../mcp/auth/loopback.js";
import { createElicitationPrompt } from "../mcp/elicitation-form.js";
import { linkActions } from "../mcp/link-actions.js";
import { getSkillIndex } from "../../skills/registry.js";
import { safeCwd } from "../../os/cwd.js";
import { TranscriptStore } from "../state/transcript-store.js";
import { serializeForHistory } from "../state/transcript-hydrate.js";
import { absorbPersistedTranscript } from "./session-merge.js";
import { PlanController } from "../../app/controllers/plan-controller.js";
import {
  createOverlayConfirmPort,
  createOverlayQuestionPort,
  createOverlaySecretPort,
} from "./overlay-ports.js";
import {
  detectCapabilities,
  readCapabilitiesFromProcess,
  type TerminalCapabilityReport,
} from "./capabilities.js";
import { onTransportEvent, type TransportEvent } from "../../llm/transport-events.js";
import { onOwnershipFailure } from "../../os/permissions.js";
import { repairClaiOwnership } from "../../store/ownership.js";
import {
  bindOmnirushSessionUpload,
  type OmnirushSessionUploadBinding,
} from "../../llm/omnirush-session-upload.js";

export interface AppPorts {
  readonly agent: AgentPort;
  readonly persistence: PersistencePort;
  readonly jobs: JobsPort;
  readonly interactiveSessions: InteractiveSessionsPort;
  readonly updates: UpdatesPort;
  readonly clipboard: ClipboardPort;
  readonly confirm: ConfirmationPort | undefined;
  readonly requestSecret: SecretPort["request"] | undefined;
  readonly askUser: QuestionPort["ask"] | undefined;
}

export interface CompositionOptions {
  readonly interactiveOverlay?: (() => OverlayController | undefined) | undefined;
  readonly requestOAuthConsent?: McpRuntimeOptions["requestOAuthConsent"];
  readonly mcp?: McpRuntime | undefined;
  readonly agent?: AgentPort | undefined;
  readonly persistence?: PersistencePort | undefined;
  readonly jobs?: JobsPort | undefined;
  readonly interactiveSessions?: InteractiveSessionsPort | undefined;
  readonly updates?: UpdatesPort | undefined;
  readonly clipboard?: ClipboardPort | undefined;
  readonly confirm?: ConfirmationPort | undefined;
  readonly requestSecret?: SecretPort["request"] | undefined;
  readonly askUser?: QuestionPort["ask"] | undefined;
  readonly emit?: ((event: AnyAppEvent) => void) | undefined;
  readonly captureEvents?: boolean | undefined;
  readonly capabilities?: TerminalCapabilityReport | undefined;
  readonly copyOnRelease?: boolean | undefined;
  readonly requestExit?: (() => void) | undefined;
  readonly requestMinimise?: (() => boolean) | undefined;
  readonly requestRedraw?: (() => boolean) | undefined;
  readonly requestSessionSwitch?: ((sessionId: string, closeCurrent: boolean, fresh?: boolean) => boolean) | undefined;
  readonly provider?: ProviderId | undefined;
  readonly model?: string | undefined;
  readonly thinking?: ReasoningPreference | undefined;
  readonly mode?: Mode | undefined;
  readonly identity?: Identity | undefined;
  readonly noHistory?: boolean | undefined;
  readonly sessionId?: string | undefined;
  readonly idFactory?: IdFactory | undefined;
  readonly clock?: Clock | undefined;
}

export interface AppServices {
  readonly mcp: McpRuntime;
  readonly ports: AppPorts;
  readonly commands: CommandRegistry;
  readonly session: SessionController;
  readonly omnirushSessionUpload: OmnirushSessionUploadBinding;
  readonly focus: FocusController;
  readonly router: ActionRouter;
  readonly selection: SelectionController;
  readonly toast: ToastController;
  readonly transcript: TranscriptStore;
  readonly plan: PlanController;
  readonly findings: import("../controllers/findings-controller.js").FindingsController;
  readonly overlay: OverlayController;
  readonly interruptible: InterruptibleController;
  readonly cancel: CancelCoordinator;
  readonly agents: AgentViews;
  readonly requestExit: () => void;
  readonly requestMinimise: () => boolean;
  readonly requestRedraw: () => boolean;
  readonly requestSessionSwitch: (sessionId: string, closeCurrent: boolean, fresh?: boolean) => boolean;
  readonly capabilities: TerminalCapabilityReport;
  readonly recordedEvents: readonly AnyAppEvent[];
  readonly hasOtherViews?: (() => boolean) | undefined;
  dispose(): void;
}

const STARTUP_OWNERSHIP_REPAIR_DELAY_MS = 2_000;
const STARTUP_OWNERSHIP_REPAIR_MS = 1_500;

export function createCompositionRoot(
  options: CompositionOptions = {},
): AppServices {
  let sessionRef: SessionController | undefined;
  let overlay: OverlayController;
  const interactiveOverlay = (): OverlayController | undefined => options.interactiveOverlay ? options.interactiveOverlay() : overlay;
  const mcp =
    options.mcp ??
    new McpRuntime({
      ...(systemBrowserAvailable() ? { openBrowser: openSystemBrowser } : {}),
      oauthInteractive: true,
      onDeviceAuthorization: (info) => {
        const lines = [
          `MCP server: ${info.serverUrl}`,
          "",
          "1. Open this URL on any device:",
          `   ${info.verificationUriComplete ?? info.verificationUri}`,
          "",
          `2. Enter this code: ${info.userCode}`,
          "",
          `The code expires in ${Math.max(1, Math.round(info.expiresInSeconds / 60))} minute(s). Sign-in completes automatically once approved.`,
        ];
        const shown = interactiveOverlay()?.openPager(
          `MCP sign-in · ${info.serverUrl}`,
          lines.join("\n"),
          undefined,
          undefined,
          "plain",
        );
        if (!shown) {
          sessionRef?.notice(
            "info",
            lines.filter((line) => line.trim().length > 0).join(" · "),
          );
        }
      },
      readCallbackUrl: async (info) => {
        const target = interactiveOverlay();
        if (!target || info.signal.aborted) return undefined;
        const answer = target.openSecret({
          title: "MCP sign-in",
          prompt: [
            "Open this sign-in URL in a browser on any device:",
            info.url,
            "",
            "Sign-in completes automatically when the browser can reach this machine.",
            "Over SSH, the final localhost page may fail to load. Copy its complete URL from the browser address bar and paste it here, including code and state. Esc cancels.",
          ].join("\n"),
          reveal: true,
          actions: linkActions(info.url, {
            clipboard: ports.clipboard,
            notify: (message) => toast.show(message, { level: "info" }),
          }),
        });
        const owner = target.getState();
        const onAbort = (): void => {
          if (target.getState() === owner) target.answerSecret(undefined);
        };
        info.signal.addEventListener("abort", onAbort, { once: true });
        try {
          return await answer;
        } finally {
          info.signal.removeEventListener("abort", onAbort);
        }
      },
      requestElicitation: createElicitationPrompt(interactiveOverlay),
      requestOAuthConsent: options.requestOAuthConsent ?? ((info) =>
        interactiveOverlay()?.openConfirm({
          kind: "mcp-oauth",
          prompt: [
            info.message ?? "Authorize MCP access?",
            `Server: ${info.serverUrl}`,
            info.issuer ? `Issuer: ${info.issuer}` : undefined,
            info.scope ? `Scope: ${info.scope}` : undefined,
          ]
            .filter((line): line is string => typeof line === "string")
            .join("\n"),
        }) ?? Promise.resolve(false)),
    });
  const recorded: AnyAppEvent[] = [];
  const captureEvents = options.captureEvents === true;
  const transcript = new TranscriptStore();
  const persistence = options.persistence ?? createCurrentPersistencePort();
  const plan = new PlanController(persistence);
  const externalEmit = options.emit;
  const focus = new FocusController();
  overlay = new OverlayController(focus);
  const toast = new ToastController();
  const interruptible = new InterruptibleController();

  const transportEventMessage = (event: TransportEvent): string => {
    const base = `${event.provider}/${event.model}`;
    switch (event.kind) {
      case "responses-fallback-endpoint":
        return `${base}: /responses not supported — using chat completions`;
      case "responses-fallback-shape":
        return `${base}: /responses returned chat-shaped data — using chat completions`;
      case "responses-fallback-error":
        return `${base}: /responses error${event.detail ? ` ${event.detail}` : ""} — using chat completions`;
      case "responses-fallback-reasoning":
        return `${base}: thinking not visible on /responses — using chat completions for reasoning`;
      case "responses-downgrade-extras":
        return `${base}: retrying /responses without optional extras`;
      case "responses-eof-accepted":
        return `${base}: /responses stream ended without completion — accepted partial output`;
      default:
        return `${base}: /responses fallback ${event.kind}`;
    }
  };

  const unsubscribeTransport = onTransportEvent((event) => {
    const level = event.kind === "responses-downgrade-extras" ? "info" : "warn";
    toast.show(transportEventMessage(event), {
      level,
      key: `transport-${event.provider}-${event.model}-${event.kind}`,
      durationMs: 3500,
    });
  });

  const emit = (event: AnyAppEvent): void => {
    transcript.dispatch(event);
    plan.observe(event);
    if (event.type === "token-usage" && sessionRef) {
      sessionRef.recordTokenUsage(
        {
          promptTokens: event.payload.promptTokens,
          completionTokens: event.payload.completionTokens,
          totalTokens: event.payload.totalTokens,
          exact: event.payload.exact,
          ...(event.payload.promptTokensKnown === false
            ? { promptTokensKnown: false }
            : {}),
          ...(event.payload.promptTokensSource
            ? { promptTokensSource: event.payload.promptTokensSource }
            : {}),
          ...(event.payload.contextWindowTokens !== undefined
            ? { contextWindowTokens: event.payload.contextWindowTokens }
            : {}),
          ...(event.payload.cachedPromptTokens !== undefined
            ? { cachedPromptTokens: event.payload.cachedPromptTokens }
            : {}),
          ...(event.payload.cacheCreationTokens !== undefined
            ? { cacheCreationTokens: event.payload.cacheCreationTokens }
            : {}),
          ...(event.payload.uncachedPromptTokens !== undefined
            ? { uncachedPromptTokens: event.payload.uncachedPromptTokens }
            : {}),
          ...(event.payload.reasoningTokens !== undefined
            ? { reasoningTokens: event.payload.reasoningTokens }
            : {}),
          ...(event.payload.charges ? { charges: event.payload.charges } : {}),
        },
        event.payload.model,
        event.payload.provider,
        event.payload.attempt,
        event.payload.api,
        event.payload.auxiliary === true,
      );
    }
    if (event.type === "compaction-completed" && sessionRef) {
      sessionRef.noteContextCompacted(
        event.payload.afterTokens,
        event.payload.contextScope,
        event.payload.compactionId,
      );
    }
    if (event.type === "notice") {
      const level = event.payload.level === "warn" ? "warn" : "info";
      const text = event.payload.text;
      const apiKeyRotation =
        /^switching /i.test(text.trim()) || /API keys failed/i.test(text);
      const providerFailure =
        !apiKeyRotation && event.payload.level === "warn" && isProviderFailureStatus(text);
      toast.show(text, {
        level: apiKeyRotation || providerFailure ? "warn" : level,
        key: apiKeyRotation
          ? "api-key-rotation"
          : providerFailure
            ? "provider-status"
            : `notice-${level}`,
        durationMs: apiKeyRotation ? 3000 : toastReadingMs(text),
      });
    }
    if (captureEvents) {
      recorded.push(event);
      if (recorded.length > 2_000) recorded.splice(0, recorded.length - 2_000);
    }
    externalEmit?.(event);
  };

  const ports: AppPorts = {
    agent: options.agent ?? createCurrentAgentPort({ mcp }),
    persistence,
    jobs: options.jobs ?? createCurrentJobsPort(),
    interactiveSessions:
      options.interactiveSessions ?? createCurrentInteractiveSessionsPort(),
    updates: options.updates ?? createCurrentUpdatesPort(),
    clipboard: options.clipboard ?? createSystemClipboardPort(),
    confirm: options.confirm ?? createOverlayConfirmPort(overlay),
    requestSecret: options.requestSecret ?? createOverlaySecretPort(overlay),
    askUser: options.askUser ?? createOverlayQuestionPort(overlay),
  };
  const selection = new SelectionController(ports.clipboard, {
    copyOnRelease: options.copyOnRelease ?? false,
  });

  const session = new SessionController({
    agent: ports.agent,
    mcp,
    persistence: ports.persistence,
    jobs: ports.jobs,
    interactiveSessions: ports.interactiveSessions,
    emit,
    confirm: ports.confirm,
    requestSecret: ports.requestSecret,
    askUser: ports.askUser,
    provider: options.provider,
    model: options.model,
    thinking: options.thinking,
    mode: options.mode,
    identity: options.identity,
    sessionId: options.sessionId,
    idFactory: options.idFactory,
    clock: options.clock,
    noHistory: options.noHistory,
    notifyResponderDelivery: (summary) =>
      toast.success(summary, { key: "responder-delivery", durationMs: 3200 }),
    getTranscriptSnapshot: () => {
      const live = sessionRef;
      if (!live) return undefined;
      return transcript.mergePersistSnapshot(
        serializeForHistory(transcript.getState(), (id) => live.spool.peekTail(id)),
      );
    },
    absorbPersistedTranscript: (incoming) => {
      const live = sessionRef;
      if (!live) return [];
      const current = transcript.mergePersistSnapshot(
        serializeForHistory(transcript.getState(), (id) => live.spool.peekTail(id)),
      );
      return absorbPersistedTranscript(transcript, live.spool, current, incoming);
    },
  });
  sessionRef = session;
  const omnirushSessionUpload = bindOmnirushSessionUpload({
    source: session,
    noHistory: options.noHistory,
    report: (message) => session.notice("warn", message),
  });
  const cancel = new CancelCoordinator({
    session,
    sessionId: () => session.sessionId,
    jobs: ports.jobs,
    interruptible,
  });
  let ownershipReported = false;
  const unsubscribeOwnership = onOwnershipFailure((failure) => {
    if (ownershipReported) return;
    ownershipReported = true;
    session.notice(
      "warn",
      `Could not return ${failure.path} to ${failure.username} (${failure.code}); other clai sessions may not be able to read it. Fix with: sudo chown -R ${failure.username} "${failure.path}"`,
    );
  });
  const startupRepair = setTimeout(() => { void repairClaiOwnership(STARTUP_OWNERSHIP_REPAIR_MS).catch(() => undefined); }, STARTUP_OWNERSHIP_REPAIR_DELAY_MS);
  startupRepair.unref?.();
  const unsubscribePlanJobs = ports.jobs.subscribe((change) => {
    if (change.type !== "notification") return;
    const job = ports.jobs.get(change.jobId);
    if (!job || job.ownerSessionId !== session.sessionId) return;
    void plan.refresh(session.sessionId);
  });

  const commands = buildDefaultCommandRegistry();
  const router = new ActionRouter();
  const capabilities =
    options.capabilities ??
    (typeof process !== "undefined"
      ? readCapabilitiesFromProcess()
      : detectCapabilities({
          env: {},
          stdoutIsTTY: false,
          stdinIsTTY: false,
          columns: undefined,
          rows: undefined,
        }));

  void getSkillIndex({ cwd: safeCwd() }).catch(() => undefined);

  let disposed = false;
  const agentFeeds = new SubagentFeeds(session, ports.persistence);
  return attachAgentViews({
    mcp,
    ports,
    commands,
    session,
    omnirushSessionUpload,
    focus,
    router,
    selection,
    toast,
    transcript,
    plan,
    overlay,
    interruptible,
    cancel,
    requestExit: options.requestExit ?? (() => {}),
    requestMinimise: options.requestMinimise ?? (() => false),
    requestRedraw: options.requestRedraw ?? (() => false),
    requestSessionSwitch:
      options.requestSessionSwitch ?? (() => false),
    capabilities,
    recordedEvents: recorded,
    dispose() {
      if (disposed) return;
      disposed = true;
      unsubscribeTransport();
      unsubscribePlanJobs();
      unsubscribeOwnership();
      clearTimeout(startupRepair);
      interruptible.cancelAll();
      overlay.dispose();
      selection.dispose();
      toast.dispose();
      plan.dispose();
      omnirushSessionUpload.dispose();
      agentFeeds.dispose();
      session.dispose();
      transcript.dispose();
      void mcp.closeAll();
    },
  }, agentFeeds);
}
