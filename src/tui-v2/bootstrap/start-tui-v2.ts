import { createElement } from "react";
import { createCliRenderer, RendererControlState, type KeyEvent } from "@opentui/core";
import { createRoot } from "@opentui/react";
import type { Mode, ProviderId } from "../../types.js";
import { App } from "../app/App.js";
import { ServicesProvider } from "../../ui-core/react/providers.js";
import { attachCommandHandlers } from "../../ui-core/commands/command-handlers.js";
import {
  readCapabilitiesFromProcess,
  resolveOpenTuiCapabilities,
} from "../../ui-core/bootstrap/capabilities.js";
import {
  readCachedThemeMode,
  rememberThemeMode,
} from "../../ui-core/bootstrap/theme-mode-cache.js";
import { createCompositionRoot } from "../../ui-core/bootstrap/composition-root.js";
import { RendererLifecycle } from "../../ui-core/bootstrap/lifecycle.js";
import { matchTerminalBackground } from "../../ui-core/bootstrap/terminal-background.js";
import { reportFatalError } from "../../ui-core/bootstrap/fatal-diagnostics.js";
import { formatRuntimeError } from "../../os/runtime-error.js";
import { shutdownServices } from "../../ui-core/bootstrap/shutdown-services.js";
import { createExitEpilogue } from "../../ui-core/bootstrap/exit-epilogue.js";
import {
  EXIT_SUMMARY_RESET,
} from "../../os/screen-sequences.js";
import { writeTerminalAndWait } from "../../os/terminal-write.js";
import {
  applyResumeResolution,
  resolveResumeTarget,
  type ResumeTarget,
} from "../../ui-core/bootstrap/session-resume.js";
import { installConsoleGuard } from "../../ui-core/bootstrap/console-guard.js";
import { installTerminalRescue } from "../../os/terminal-rescue.js";
import { getLogsDirRoot } from "../../store/paths.js";
import { createTerminalClipboardPort } from "../../ui-core/ports/clipboard-osc52.js";
import { patchOpenTuiFrameLoop } from "./patch-opentui-frame-loop.js";
import { patchOpenTuiTextContent } from "./patch-opentui-text.js";
import { patchOpenTuiSelection } from "./patch-opentui-selection.js";
import { patchOpenTuiWheelScroll } from "./patch-opentui-wheel.js";
import { OPEN_TUI_FRAME_PACING } from "./frame-pacing.js";
import { setAllowInteractiveStdinInherit } from "../../tools/shell.js";
import { isSuppressedConsoleMessage } from "../../ui-core/bootstrap/console-suppress.js";
import { createRuntimeChildBridge } from "../../session-runtime/child-bridge.js";
import { bindRuntimeChildBridge } from "../../session-runtime/binding.js";
import { seedSessionModel } from "../../store/session-model.js";
import type { Identity } from "../../identity.js";
import { runFreebuffSessionShutdownCleanup } from "../../llm/freebuff-session.js";
import { createOpenTuiRendererHandle } from "./renderer-handle.js";
import { repaintAttachedScreen } from "./resize-repaint.js";
import { installComplexTextRepaint } from "./complex-text-repaint.js";
import { installShrinkResizeGuard } from "./shrink-resize-guard.js";
import { installPasteBurstGuard } from "../input/paste-burst-guard.js";

export interface StartTuiV2Options {
  readonly mode?: Mode | undefined;
  readonly identity?: Identity | undefined;
  readonly provider?: ProviderId | undefined;
  readonly model?: string | undefined;
  readonly modelExplicit?: boolean | undefined;
  readonly noHistory?: boolean | undefined;
  readonly sessionId?: string | undefined;
  readonly resume?: ResumeTarget | undefined;
}

const OPEN_TUI_TERMINAL_ENV_KEYS = [
  "TERM",
  "COLORTERM",
  "TERM_PROGRAM",
  "TERM_PROGRAM_VERSION",
];

export async function startTuiV2(
  options: StartTuiV2Options = {},
): Promise<void> {
  patchOpenTuiTextContent();
  patchOpenTuiSelection();
  patchOpenTuiWheelScroll();
  patchOpenTuiFrameLoop();
  setAllowInteractiveStdinInherit(false);
  const startedAt = Date.now();
  let forwardConsoleCapture: ((level: string, message: string) => void) | undefined;
  const restoreConsole = installConsoleGuard({
    logDir: getLogsDirRoot(),
    onCapture: (level, message) => forwardConsoleCapture?.(level, message),
  });
  const detectedCapabilities = readCapabilitiesFromProcess();
  const terminalEnvOptions =
    detectedCapabilities.colorMode === "truecolor"
      ? { forwardEnvKeys: OPEN_TUI_TERMINAL_ENV_KEYS }
      : {};
  let markRendererFinalized = (): void => undefined;
  const rendererFinalized = new Promise<void>((resolve) => {
    markRendererFinalized = resolve;
  });
  const renderer = await createCliRenderer({
    ...OPEN_TUI_FRAME_PACING,
    screenMode: "alternate-screen",
    exitOnCtrlC: false,
    ...terminalEnvOptions,
    useKittyKeyboard: detectedCapabilities.kittyKeyboard
      ? { disambiguate: true, events: true }
      : null,
    useMouse: true,
    clearOnShutdown: true,
    onDestroy: markRendererFinalized,
  });
  try {
    (renderer as unknown as { setMaxListeners?: (n: number) => void }).setMaxListeners?.(50);
  } catch {}
  installComplexTextRepaint(renderer);
  const root = createRoot(renderer);
  root.render(
    createElement("box", {
      style: {
        width: "100%",
        height: "100%",
        flexDirection: "column",
        justifyContent: "center",
        alignItems: "center",
      },
    }, createElement("text", { content: "Loading session…" })),
  );
  const requestRepaint = (): boolean =>
    repaintAttachedScreen({
      renderer,
      enabled: Boolean(process.stdout.isTTY),
      isSuspended: () =>
        renderer.controlState === RendererControlState.EXPLICIT_SUSPENDED,
    });
  const runtimeBridge = createRuntimeChildBridge(true);
  runtimeBridge?.setRepaintHandler(requestRepaint);
  if (runtimeBridge) await runtimeBridge.connect();
  let disposeRuntimeBridge = (): Promise<void> | undefined => runtimeBridge?.dispose();
  const [reportedThemeMode, seeded, pendingResume] = await Promise.all([
    renderer.waitForThemeMode(300).catch(() => null),
    seedSessionModel(options.sessionId, {
      provider: options.provider,
      model: options.model,
      modelExplicit: options.modelExplicit === true,
      inheritLastUsed: options.resume === undefined,
      freeCatalogFallback: options.resume === undefined,
    }),
    options.resume ? resolveResumeTarget(options.resume) : undefined,
  ]);
  if (reportedThemeMode === "dark" || reportedThemeMode === "light") {
    rememberThemeMode(reportedThemeMode);
  }
  const themeMode = reportedThemeMode ?? readCachedThemeMode() ?? null;
  const nativeCapabilities = renderer.capabilities;
  const capabilities = resolveOpenTuiCapabilities(
    detectedCapabilities,
    process.env,
    {
      themeMode,
      rgb: nativeCapabilities?.rgb,
      ansi256: nativeCapabilities?.ansi256,
    },
  );
  const disarmTerminalRescue = installTerminalRescue();
  const lifecycleRef: { current: RendererLifecycle | undefined } = {
    current: undefined,
  };
  const services = createCompositionRoot({
    ...seeded,
    mode: options.mode,
    identity: options.identity,
    noHistory: options.noHistory,
    sessionId: options.sessionId,
    capabilities,
    requestMinimise: () => runtimeBridge?.minimise() ?? false,
    requestRedraw: requestRepaint,
    requestSessionSwitch: (sessionId, closeCurrent, fresh) =>
      runtimeBridge?.switchSession(sessionId, closeCurrent, fresh) ?? false,
    clipboard: createTerminalClipboardPort(renderer, capabilities.osc52),
    requestExit: () => void lifecycleRef.current?.shutdownAndExit(0),
  });
  attachCommandHandlers(services);
  forwardConsoleCapture = (level, message) => {
    if (level === "error" || level === "warn") {
      if (isSuppressedConsoleMessage(message)) return;
      const text = message.split("\n")[0]!.slice(0, 200);
      queueMicrotask(() => services.session.notice("warn", text));
    }
  };
  const epilogue = createExitEpilogue({
    services,
    startedAt,
    enabled: Boolean(process.stdout.isTTY),
    columns: () => process.stdout.columns,
    write: (text) => writeTerminalAndWait(`${EXIT_SUMMARY_RESET}${text}`),
  });
  await applyResumeResolution(services, pendingResume, options.identity);

  const { handle, done } = createOpenTuiRendererHandle({
    mount: () => {
      root.render(
        createElement(
          ServicesProvider,
          { services, children: createElement(App) },
        ),
      );
    },
    unmount: () => root.unmount(),
    renderer,
    finalized: rendererFinalized,
    disarmTerminalRescue,
    disposeServices: () => services.dispose(),
  });
  const disposeShrinkResizeGuard = installShrinkResizeGuard({ renderer });
  const disposePasteBurstGuard = installPasteBurstGuard<KeyEvent>(renderer.keyInput, {
    enabled: () => services.focus.activeContext() !== "picker",
  });
  let restoreBackground: (() => void) | undefined;
  const lifecycle = new RendererLifecycle({
    handle,
    disposers: [
      disposePasteBurstGuard,
      disposeShrinkResizeGuard,
      () => disposeRuntimeBridge(),
      epilogue.capture,
      restoreConsole,
      () => shutdownServices(services),
      () => restoreBackground?.(),
    ],
    epilogue: () => runFreebuffSessionShutdownCleanup(epilogue.run),
    onSigint: () => {
      services.overlay.cancelBlockingPrompt();
      void services.cancel.cancelAll().then(
        (outcome) => {
          if (!outcome.ok) services.session.notice("warn", outcome.sessionResult.output);
        },
        (error: unknown) => services.session.notice("warn", error instanceof Error ? error.message : String(error)),
      );
      services.session.notice("info", "Cancelling work · ctrl+C again to exit");
    },
    onError: (error) => {
      console.error(
        `clai v2 error: ${formatRuntimeError(error)}`,
      );
    },
    onFatal: reportFatalError,
  });
  lifecycleRef.current = lifecycle;

  await lifecycle.start();
  if (!runtimeBridge) restoreBackground = matchTerminalBackground(capabilities);
  if (runtimeBridge) {
    disposeRuntimeBridge = bindRuntimeChildBridge(
      runtimeBridge,
      services,
      () => void lifecycle.shutdownAndExit(0),
      requestRepaint,
    );
  }

  await done;
  await lifecycle.shutdown();
}
