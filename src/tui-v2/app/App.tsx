/** @jsxImportSource @opentui/react */

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { countRender } from "../perf/render-counters.js";
import { useKeyboard, useRenderer, useTerminalDimensions } from "@opentui/react";
import { TerminalDimensionsContext } from "../hooks/terminal-dimensions.js";
import { parseKeypress, type MouseEvent, type ScrollBoxRenderable } from "@opentui/core";
import {
  COMPOSER_MAX_HEIGHT,
  MIN_CHAT_ROWS,
  computeLayout,
  footerShowsLocation,
} from "../../ui-core/layout/compute-layout.js";
import { ComposerEditor } from "../composer/composer-editor.js";
import { maxComposerTextRows } from "../../ui-core/composer/composer-height.js";
import { TranscriptView } from "../components/transcript/transcript-view.js";
import { PlanView } from "../components/plan/plan-view.js";
import { handlePlanInteraction, OPEN_TUI_KEYMAP, resolvePlanInteraction, type PlanInteractionPort } from "../components/plan/plan-interaction.js";
import { useTaskDisclosureBinding } from "../components/plan/use-task-disclosure.js";
import { OverlayHost } from "../components/overlay/overlay-host.js";
import { QueuePanel } from "../components/queue/queue-panel.js";
import { ResponderPanel } from "../components/jobs/jobs-panel.js";
import { AgentRail } from "../components/agents/agent-rail.js";
import { AgentInfoPanel } from "../components/agents/agent-info-panel.js";
import { agentRailWidth } from "../../ui-core/agents/agent-rail.js";
import type { AgentViewSnapshot } from "../../ui-core/agents/agent-views.js";
import { useAgentViews } from "../../ui-core/react/use-agent-views.js";
import { GoalPanel } from "../components/goal/goal-panel.js";
import {
  chordFromKeyEvent,
  consumeCancellationKeyRepeat,
  isKeyEventRepeat,
  isKeyEventRelease,
} from "../input/chord-from-opentui-key.js";
import { resolveContextFreeAction } from "../../ui-core/actions/context-free.js";
import {
  escapeCancellationAction,
  preserveEscapeArmAfterTurn,
} from "../input/escape-cancellation.js";
import { usePaneDocument } from "../../ui-core/react/use-plan.js";
import { useOverlayState } from "../../ui-core/react/use-overlay.js";
import {
  useSessionField,
  useTranscriptField,
} from "../../ui-core/react/use-transcript-meta.js";
import { ServicesProvider, useServices, useTheme } from "../../ui-core/react/providers.js";
import { promptPlanApprovalIfNeeded } from "../../ui-core/plan/plan-lifecycle.js";
import { StatusLine } from "../components/status/status-line.js";
import { ToastHost } from "../components/toast/toast-host.js";
import {
  paneSlideTop,
  paneSlideWidth,
} from "../components/plan/plan-pane-anim.js";
import { usePanePresence } from "../components/plan/use-pane-presence.js";
import { transcriptScrollPort } from "../components/transcript/transcript-scroll-port.js";
import { wheelNotches } from "../composer/composer-wheel.js";
import { composerActionPort } from "../../ui-core/composer/composer-action-port.js";
import { useHasDraft } from "../../ui-core/react/use-has-draft.js";
import { formatShortcutsReference } from "../../ui-core/actions/format-shortcuts.js";
import { formatCommandHelpMarkdown } from "../../ui-core/rendering/format-help.js";
import { armedCancelHint, subagentsStoppedNotice } from "../../ui-core/rendering/status-segments.js";
import {
  CTRL_C_QUIT_WINDOW_MS,
  ESC_CANCEL_WINDOW_MS,
  ESC_SAME_PRESS_MS,
} from "../../ui-core/actions/cancel-timing.js";
import { notify, notifyWarn, viewFullToast } from "../../ui-core/notify.js";
import { maybeShowUpdateToast } from "../../ui-core/commands/startup-update.js";
import { cycleIdentity } from "../../ui-core/commands/identity-commands.js";
import { cycleMode } from "../../ui-core/commands/mode-commands.js";
import {
  appWidthBudget,
  focusAfterPlanSuppression,
} from "./layout-widths.js";
import { consumePagerEscape } from "../components/pager/pager-escape-port.js";
import { bgColor } from "../rendering/terminal-color.js";
import { setDefaultSelectionColors } from "../bootstrap/patch-opentui-selection.js";
import { JumpToLatestOverlay } from "../components/status/jump-to-latest.js";


export function App(): ReactNode {
  const { agents } = useServices();
  const view = useAgentViews(agents);
  return (
    <ServicesProvider services={view.services}>
      <AgentWorkspace view={view} />
    </ServicesProvider>
  );
}

function AgentWorkspace({ view }: { readonly view: AgentViewSnapshot }): ReactNode {
  countRender("App");
  const { width, height } = useTerminalDimensions();
  const renderer = useRenderer();
  const services = useServices();
  const { main } = services.agents;
  const theme = useTheme();
  useEffect(() => {
    renderer.setBackgroundColor(bgColor(theme.background));
  }, [renderer, theme.background]);
  setDefaultSelectionColors(theme.selection, theme.white);
  const [focusContext, setFocusContext] = useState(services.focus.activeContext());
  const [planVisibility, setPlanVisibility] = useState<boolean | "auto">("auto");
  const plan = usePaneDocument(services);
  const hacker = useSessionField(services.session, state => state.identity === "hacker");
  const hidePane = hacker && services.agents.viewingSubagent;
  const paneLabel = hacker ? "Findings" : "Tasks";
  useEffect(() => services.findings.subscribe(show => {
    if (show && !services.agents.viewingSubagent) setPlanVisibility(true);
  }), [services]);
  const hasPlan = plan !== undefined;
  const planDisclosure = useTaskDisclosureBinding(plan);
  const planInteractionRef = useRef<PlanInteractionPort>(null);
  const overlay = useOverlayState(services.overlay);
  const runningStatus = useTranscriptField(
    services.transcript,
    (state) => state.runningStatus,
  );
  const thinkingExpanded = useTranscriptField(
    services.transcript,
    (state) => state.expandThinkingGlobal,
  );
  const outputExpanded = useTranscriptField(
    services.transcript,
    (state) => state.expandOutputGlobal,
  );
  const lastCtrlC = useRef(0);
  const lastEscape = useRef(0);
  const lastEscapeHandledAt = useRef(0);
  const escapeCancelTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const escapeCancelArmedRef = useRef(false);
  const [escapeCancelArmed, setEscapeCancelArmed] = useState(false);
  const hasDraft = useHasDraft();
  const [composerSeed, setComposerSeed] = useState<
    { token: number; text: string } | undefined
  >(undefined);
  const [contextLimitEditing, setContextLimitEditing] = useState(false);

  useEffect(() => services.focus.onChange(setFocusContext), [services.focus]);

  useEffect(() => {
    return services.session.onTurnEnd((result) => {
      if (
        !preserveEscapeArmAfterTurn(
          services.cancel.hasForegroundWork(),
        )
      ) {
        clearEscapeCancellation();
      }
      if (result.status === "completed") void promptPlanApprovalIfNeeded(main);
    });
  }, [services, main]);

  useEffect(() => clearEscapeCancellation, [view.id]);

  useEffect(() => {
    const disarmWhenIdle = (): void => {
      if (!escapeCancelArmedRef.current) return;
      if (!services.cancel.hasForegroundWork()) clearEscapeCancellation();
    };
    const unsubJobs = services.ports.jobs.subscribe(disarmWhenIdle);
    const unsubInterruptible = services.interruptible.subscribe(disarmWhenIdle);
    return () => {
      unsubJobs();
      unsubInterruptible();
    };
  }, [services]);

  useEffect(() => {
    return () => {
      if (escapeCancelTimer.current) clearTimeout(escapeCancelTimer.current);
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    void maybeShowUpdateToast(main, () => cancelled).catch(() => {
    });
    return () => {
      cancelled = true;
    };
  }, [main]);

  useEffect(() => {
    if (!hasPlan) setPlanVisibility("auto");
  }, [hasPlan]);

  const terminalWidth = Number.isFinite(width)
    ? Math.max(0, Math.floor(width))
    : 0;
  const layout = computeLayout({
    columns: terminalWidth,
    rows: height,
    planVisible: !hidePane && (hasPlan ? planVisibility : planVisibility === true),
    splitEnabled: true,
  });
  const panePresence = usePanePresence(layout.plan.placement !== "hidden");
  const planPresent = !hidePane && panePresence.mounted;

  const queuedCount = useSessionField(services.session, (state) => state.queued.length);
  const queueRows = queuedCount > 0 ? 2 + Math.min(4, queuedCount) + (queuedCount > 4 ? 1 : 0) : 0;
  const confirmHeight = Math.max(4, Math.min(13, Math.floor(height * 0.6), height - queueRows - 5));
  const composerMaxTextRows = maxComposerTextRows({
    terminalRows: height,
    statusHeight: layout.status.height,
    minChatRows: overlay.kind === "confirm" ? confirmHeight + queueRows + 1 : MIN_CHAT_ROWS,
    maxCap: COMPOSER_MAX_HEIGHT,
  });

  const sessionRunning = useSessionField(services.session, (state) => state.running);
  const transcriptScrollRef = useRef<ScrollBoxRenderable>(null);
  const completionRows = Math.max(6, Math.min(12, Math.floor(height / 3)));
  const requestedSplitPlanWidth =
    planPresent && layout.plan.placement === "split"
      ? paneSlideWidth(panePresence.progress, layout.plan.width)
      : 0;
  const railWidth = agentRailWidth(view.tabs, terminalWidth);
  const widthBudget = appWidthBudget({
    terminalWidth: terminalWidth - railWidth,
    planPresent,
    planPlacement: layout.plan.placement,
    requestedSplitPlanWidth,
  });
  const horizontalPadding = widthBudget.horizontalPadding;
  const contentInnerWidth = Math.max(0, terminalWidth - horizontalPadding * 2);
  const planChatGap = widthBudget.planChatGap;
  const splitPlanW = widthBudget.splitPlanWidth;
  const overlayPlanW = widthBudget.overlayReserveWidth;
  const chatContentWidth = widthBudget.chatContentWidth;
  const transcriptContentWidth = widthBudget.transcriptContentWidth;
  const blockingOverlay =
    overlay.kind === "secret" ||
    overlay.kind === "confirm" ||
    overlay.kind === "scope-editor" ||
    overlay.kind === "keys-editor" ||
    overlay.kind === "question";
  const splitTasks = splitPlanW > 0;
  const planPaneWidth = splitPlanW || widthBudget.overlayPlanWidth;
  const planRendered = splitTasks || widthBudget.showPlanOverlay;
  const showLocation = footerShowsLocation(terminalWidth);

  useEffect(() => {
    const fallback = focusAfterPlanSuppression(focusContext, planRendered);
    if (fallback) services.focus.focusRegion(fallback);
  }, [focusContext, planRendered, services.focus]);

  useKeyboard((key) => {
    if (key.defaultPrevented || isKeyEventRelease(key)) return;

    const chord = chordFromKeyEvent(key);
    if (consumeCancellationKeyRepeat(key, chord)) return;

    if (resolveContextFreeAction(services.router, chord) === "app.redraw") {
      key.preventDefault();
      if (!isKeyEventRepeat(key)) services.requestRedraw();
      return;
    }

    if (
      overlay.kind === "secret" ||
      overlay.kind === "confirm" ||
      overlay.kind === "scope-editor" ||
      overlay.kind === "question"
    ) {
      if (chord === "ctrl+c" || (chord === "escape" && overlay.kind !== "question")) {
        key.preventDefault();
        const dismissed = services.overlay.cancelBlockingPrompt();
        if (chord === "ctrl+c") {
          handleInterrupt(dismissed);
          return;
        }
        handleEscapeCancellation(dismissed);
        return;
      }
      return;
    }

    if (overlay.kind !== "none") {
      const escapeSlash = key.source === "raw" && !key.name && key.raw === "\x1b/" &&
        (overlay.kind === "picker" || overlay.kind === "pager") &&
        services.overlay.getState() === overlay && !contextLimitEditing && !services.focus.inputCaptured;
      if (chord === "escape" || escapeSlash) {
        key.preventDefault();
        if (overlay.kind === "pager" && consumePagerEscape()) return;
        services.overlay.close();
        handleEscapeCancellation(true);
        if (escapeSlash && !services.overlay.isOpen()) {
          const slash = parseKeypress("/");
          if (slash) renderer.keyInput.processParsedKey(slash);
        }
        return;
      }
      if (chord === "ctrl+c") {
        key.preventDefault();
        handleInterrupt();
      }
      return;
    }

    if (contextLimitEditing && chord !== "ctrl+c") return;

    if (chord === "escape" && focusContext === "transcript" && !services.selection.hasSelection()) {
      key.preventDefault();
      handleEscapeCancellation(false);
      return;
    }

    if (focusContext === "composer" && chord === "tab") return;
    const action = (focusContext === "plan" ? resolvePlanInteraction(chord) : undefined) ?? services.router.resolve(chord, focusContext);
    if (!action) return;
    if (focusContext === "plan" && handlePlanInteraction(action, planInteractionRef.current)) {
      key.preventDefault();
      return;
    }
    switch (action) {
      case "app.cancel":
        key.preventDefault();
        handleEscapeCancellation(services.overlay.cancelBlockingPrompt());
        break;
      case "app.interrupt":
        key.preventDefault();
        handleInterrupt();
        break;
      case "app.quit":
        key.preventDefault();
        services.requestExit();
        break;
      case "app.toggle-plan":
        key.preventDefault();
        toggleTasksPane();
        break;
      case "app.jobs":
        key.preventDefault();
        services.overlay.openJobs();
        notify(services, "Jobs panel", { key: "jobs", durationMs: 1200 });
        break;
      case "agents.next":
      case "agents.previous":
        key.preventDefault();
        services.agents.cycle(action === "agents.next" ? 1 : -1);
        break;
      case "notice.view-full":
        key.preventDefault();
        viewFullToast(services);
        break;
      case "app.cycle-mode":
        key.preventDefault();
        cycleMode(services);
        break;
      case "app.cycle-identity": {
        if (chord === "ctrl+i" && !services.capabilities.kittyKeyboard) break;
        key.preventDefault();
        cycleIdentity(services);
        break;
      }
      case "app.help":
        key.preventDefault();
        services.overlay.openPager(
          "Commands",
          formatCommandHelpMarkdown(services.commands.help()),
          undefined,
          undefined,
          "force",
        );
        notify(services, "Commands · /help", { key: "help", durationMs: 1200 });
        break;
      case "plan.toggle-detail":
        key.preventDefault();
        void (async () => {
          if (hidePane) return;
          let live = plan;
          if (!live) {
            live = hacker
              ? await services.findings.refresh()
              : await services.plan
                .load(services.session.sessionId)
                .catch(() => undefined);
          }
          if (live) {
            const { planPagerContent } = await import(
              "../../ui-core/rendering/plan-view.js"
            );
            const { title, body } = planPagerContent(live, services.session.getState());
            services.overlay.openPager(title, body, undefined, undefined, "force");
            notify(services, hacker ? "Findings" : "Plan detail", { key: "plan-detail", durationMs: 1200 });
          } else {
            notify(services, hacker ? "No confirmed findings yet" : "No active plan yet", {
              key: "plan-detail",
              level: "warn",
            });
          }
        })();
        break;
      case "transcript.toggle-thinking":
        key.preventDefault();
        toggleThinking();
        break;
      case "transcript.toggle-output":
        key.preventDefault();
        toggleOutput();
        break;
      case "transcript.top":
        key.preventDefault();
        jumpChatTop();
        break;
      case "transcript.bottom":
        key.preventDefault();
        jumpChatBottom();
        break;
      case "transcript.page-up":
        key.preventDefault();
        transcriptScrollPort.scrollBy(-12);
        break;
      case "transcript.page-down":
        key.preventDefault();
        transcriptScrollPort.scrollBy(12);
        break;
      case "focus.next-region": {
        key.preventDefault();
        const regions = planRendered
          ? (["composer", "transcript", "plan"] as const)
          : (["composer", "transcript"] as const);
        services.focus.cycleRegion([...regions]);
        const next = services.focus.activeContext();
        notify(services, `Focus · ${next}`, {
          key: "focus",
          durationMs: 1100,
        });
        break;
      }
      default:
        break;
    }
  });

  const hideTasksPane = useCallback((): void => {
    if (services.overlay.isOpen()) return;
    setPlanVisibility(false);
    services.focus.focusRegion("composer");
    notify(services, `${paneLabel} hidden · ctrl+H`, { key: "tasks", durationMs: 1400 });
  }, [services, paneLabel]);

  const overlayRestTop = Math.max(1, Math.floor(height * 0.08));
  const overlayPaneHeight = Math.max(12, Math.floor(height * 0.72));
  const overlayAnimTop = paneSlideTop(panePresence.progress, overlayRestTop, overlayPaneHeight);
  const planPanel = planRendered ? (
    <box
      id="tasks-pane"
      title={` ${paneLabel} `}
      titleColor={theme.inputBorder}
      border
      borderStyle="rounded"
      style={{
        position: splitTasks ? "relative" : "absolute",
        top: splitTasks ? 0 : overlayAnimTop,
        right: splitTasks ? 0 : railWidth,
        width: planPaneWidth,
        height: splitTasks ? "100%" : overlayPaneHeight,
        flexShrink: 0,
        borderColor: theme.inputBorder,
        backgroundColor: bgColor(theme.background),
      }}
      onMouseScroll={onPlanWheel}
    >
      <PlanView
        theme={theme}
        plan={plan}
        services={services}
        width={planPaneWidth}
        focused={focusContext === "plan"}
        interactionRef={planInteractionRef}
        disclosureBinding={planDisclosure}
        onHide={hideTasksPane}
      />
    </box>
  ) : null;

  const composerFocused =
    overlay.kind === "none" &&
    focusContext === "composer" &&
    !contextLimitEditing;

  function clearEscapeCancellation(): void {
    lastEscape.current = 0;
    if (escapeCancelTimer.current) {
      clearTimeout(escapeCancelTimer.current);
      escapeCancelTimer.current = undefined;
    }
    escapeCancelArmedRef.current = false;
    setEscapeCancelArmed(false);
  }

  function armEscapeCancellation(now: number): void {
    lastEscape.current = now;
    if (escapeCancelTimer.current) clearTimeout(escapeCancelTimer.current);
    escapeCancelArmedRef.current = true;
    setEscapeCancelArmed(true);
    escapeCancelTimer.current = setTimeout(() => {
      lastEscape.current = 0;
      escapeCancelTimer.current = undefined;
      escapeCancelArmedRef.current = false;
      setEscapeCancelArmed(false);
    }, ESC_CANCEL_WINDOW_MS);
  }

  function handleInterrupt(dismissed = services.overlay.cancelBlockingPrompt()): void {
    const now = Date.now();
    if (lastCtrlC.current > 0 && now - lastCtrlC.current < CTRL_C_QUIT_WINDOW_MS) {
      services.requestExit();
      return;
    }
    lastCtrlC.current = now;
    const active = dismissed || services.cancel.hasCancelableWork();
    const failed = (): void => notifyWarn(services,
      "Cancellation completed with job stop failures — open Jobs for details",
      { key: "interrupt-failed", durationMs: 3200 },
    );
    void services.cancel.cancelAll().then(
      (outcome) => { if (!outcome.ok) failed(); },
      failed,
    );
    notify(services, active ? "Cancelling work · ctrl+C again to exit" : "ctrl+C again to exit", {
      key: "interrupt",
      level: active ? "warn" : "info",
      durationMs: 2200,
    });
  }

  const stopMainAgent = useCallback((): void => {
    clearEscapeCancellation();
    services.overlay.cancelBlockingPrompt();
    services.cancel.abortForeground();
    notify(services, services.cancel.stoppedNotice, {
      key: "escape-foreground",
      durationMs: 2400,
    });
  }, [services]);

  const stopSubagents = useCallback((): void => {
    clearEscapeCancellation();
    const stopped = services.cancel.stopSubagents();
    if (stopped > 0) notify(services, subagentsStoppedNotice(stopped), { key: "escape-subagents", durationMs: 2400 });
  }, [services]);

  function handleEscapeCancellation(dismissed: boolean): void {
    const now = Date.now();
    if (
      lastEscapeHandledAt.current > 0 &&
      now - lastEscapeHandledAt.current < ESC_SAME_PRESS_MS
    ) {
      return;
    }
    lastEscapeHandledAt.current = now;
    const doublePress =
      lastEscape.current > 0 &&
      now - lastEscape.current < ESC_CANCEL_WINDOW_MS;
    const action = escapeCancellationAction({
      dismissed,
      doublePress,
      hasForegroundWork: services.cancel.hasForegroundWork(),
      hasRunningSubagents: services.cancel.runningSubagents() > 0,
    });

    if (action === "dismiss") {
      clearEscapeCancellation();
      notify(services, "Closed · Esc", {
        key: "escape-dismiss",
        durationMs: 1000,
      });
      return;
    }

    if (action === "cancel-foreground") {
      stopMainAgent();
      return;
    }

    if (action === "stop-subagents") {
      stopSubagents();
      return;
    }

    if (action === "arm") {
      armEscapeCancellation(now);
      notify(services, armedCancelHint(), {
        key: "escape-arm",
        durationMs: ESC_CANCEL_WINDOW_MS,
      });
      return;
    }

    clearEscapeCancellation();
  }

  function onAppWheel(event: MouseEvent): void {
    if (!event.scroll || overlay.kind !== "none") return;
    if (focusContext === "plan") return;
    event.preventDefault();
    event.stopPropagation();
    services.focus.focusRegion("transcript");
    transcriptScrollPort.wheel(wheelNotches(event.scroll.direction, event.scroll.delta));
  }

  function onPlanWheel(event: MouseEvent): void {
    if (!event.scroll) return;
    event.stopPropagation();
    services.focus.focusRegion("plan");
  }

  function onAppMouseDrag(event: MouseEvent): void {
    if (!event.isDragging || overlay.kind !== "none") return;
    transcriptScrollPort.updateAutoScroll(event.x, event.y);
  }

  function onAppMouseUp(): void {
    transcriptScrollPort.stopAutoScroll();
  }

  const viewToast = useCallback((id: string): void => { viewFullToast(services, id); }, [services]);
  const toggleThinking = useCallback((): void => {
    services.transcript.toggleThinkingGlobal();
    const on = services.transcript.getState().expandThinkingGlobal;
    notify(services, on ? "Thinking expanded · ctrl+T" : "Thinking collapsed · ctrl+T", {
      key: "thinking",
      durationMs: 1500,
    });
  }, [services]);

  const toggleOutput = useCallback((): void => {
    services.transcript.toggleOutputGlobal();
    const on = services.transcript.getState().expandOutputGlobal;
    notify(services, on ? "Tool output expanded · ctrl+O" : "Tool output collapsed · ctrl+O", {
      key: "output",
      durationMs: 1500,
    });
  }, [services]);

  const jumpChatTop = useCallback((): void => {
    transcriptScrollPort.scrollToTop();
    notify(services, "Chat · top · ctrl+U", { key: "scroll", durationMs: 1200 });
  }, [services]);

  const jumpChatBottom = useCallback((): void => {
    transcriptScrollPort.scrollToBottom();
    notify(services, "Chat · end · ctrl+D", { key: "scroll", durationMs: 1200 });
  }, [services]);

  function openShortcutsPager(): void {
    services.overlay.openPager(
      "Keyboard shortcuts",
      formatShortcutsReference(OPEN_TUI_KEYMAP, services.session.identity, services.agents.viewingSubagent),
      undefined,
      undefined,
      "force",
    );
    notify(services, "Keyboard shortcuts", { key: "help", durationMs: 1200 });
  }

  const toggleTasksPane = useCallback((): void => {
    if (hidePane) return;
    const next = !planPresent;
    if (next && hacker) {
      if (plan) {
        setPlanVisibility(true);
        void services.findings.refresh();
        notify(services, `${paneLabel} shown · ctrl+H`, { key: "tasks", durationMs: 1400 });
      } else {
        void services.findings.refresh(true);
      }
      return;
    }
    setPlanVisibility(next);
    if (next && !services.plan.current()) {
      void services.plan
        .load(services.session.sessionId)
        .then((loaded) => {
          if (!loaded) notify(services, "No tasks for this session yet", { key: "tasks", level: "warn" });
        })
        .catch(() => undefined);
    }
    notify(
      services,
      `${paneLabel} ${next ? "shown" : "hidden"} · ctrl+H`,
      { key: "tasks", durationMs: 1400 },
    );
  }, [planPresent, plan, services, hacker, hidePane, paneLabel]);

  const editComposerDraft = useCallback(
    (text: string): void => {
      setComposerSeed({ token: Date.now(), text });
      services.focus.focusRegion("composer");
    },
    [services],
  );

  const requestEscapeCancel = useCallback((): void => {
    handleEscapeCancellation(false);
  }, [services]);

  const startContextLimitEditing = useCallback((): void => {
    setContextLimitEditing(true);
    services.focus.setInputCaptured(true);
    services.focus.focusRegion("composer");
  }, [services]);

  const focusComposer = useCallback((): void => {
    setContextLimitEditing(false);
    services.focus.setInputCaptured(false);
    services.focus.focusRegion("composer");
  }, [services]);

  return (
    <TerminalDimensionsContext.Provider value={{ width, height }}>
    <box
      style={{
        width: "100%",
        height: "100%",
        flexDirection: "column",
        backgroundColor: bgColor(theme.background),
        position: "relative",
      }}
      onMouseScroll={onAppWheel}
      onMouseDrag={onAppMouseDrag}
      onMouseUp={onAppMouseUp}
      onMouseDragEnd={onAppMouseUp}
    >
      {}
      <box
        style={{
          flexGrow: 1,
          flexDirection: "column",
          width: "100%",
          height: "100%",
          paddingLeft: horizontalPadding,
          paddingRight: horizontalPadding,
        }}
      >
        <box style={{ flexGrow: 1, flexDirection: "row", width: "100%" }}>
          <box
            style={{
              width: chatContentWidth,
              flexGrow: splitPlanW > 0 || overlayPlanW > 0 ? 0 : 1,
              flexShrink: 1,
              flexDirection: "column",
              backgroundColor: bgColor(theme.background),
              paddingRight: planChatGap > 0 ? planChatGap : 0,
            }}
          >
            <box style={{ flexGrow: 1, flexShrink: 1, flexDirection: "column", width: "100%", position: "relative" }}>
              <TranscriptView
                key={view.id}
                services={services}
                theme={theme}
                focused={focusContext === "transcript" && overlay.kind === "none"}
                contentWidth={transcriptContentWidth}
                scrollRef={transcriptScrollRef}
              />
              <JumpToLatestOverlay
                theme={theme}
                width={transcriptContentWidth}
                enabled={overlay.kind === "none" && !contextLimitEditing}
                onJump={() => {
                  jumpChatBottom();
                  focusComposer();
                }}
              />
            </box>
            <QueuePanel
              services={services}
              theme={theme}
              width={transcriptContentWidth}
              onEdit={editComposerDraft}
            />
            <ResponderPanel
              services={services}
              theme={theme}
              width={transcriptContentWidth}
              blockingOverlay={blockingOverlay}
            />
            <AgentInfoPanel
              agents={services.agents}
              theme={theme}
              width={transcriptContentWidth}
              expanded={view.infoExpanded}
              blockingOverlay={blockingOverlay}
              unicode={services.capabilities.unicode}
            />
            <GoalPanel
              services={services}
              theme={theme}
              width={transcriptContentWidth}
              blockingOverlay={blockingOverlay}
            />
          </box>
          {planPanel}
          {railWidth > 0 ? (
            <AgentRail agents={services.agents} tabs={view.tabs} start={view.railStart} theme={theme} unicode={services.capabilities.unicode} images={services.capabilities.imagePlaceholders} />
          ) : null}
        </box>

        <OverlayHost
          services={services}
          theme={theme}
          width={contentInnerWidth}
          height={overlay.kind === "confirm" ? confirmHeight : height}
          docked
        />

        {}
        <ComposerEditor
          services={services}
          viewId={view.id}
          theme={theme}
          width={contentInnerWidth}
          height={composerMaxTextRows}
          focused={composerFocused}
          maxSuggestions={completionRows}
          menuFloating={planRendered}
          running={sessionRunning}
          inputSuspended={contextLimitEditing}
          hasActivePlan={hasPlan}
          planVisible={planRendered}
          hasDraft={hasDraft}
          cancelArmed={escapeCancelArmed}
          onEscapeCancel={requestEscapeCancel}
          seedDraft={composerSeed}
        />

        <StatusLine
          session={services.session}
          theme={theme}
          activity={runningStatus}
          width={contentInnerWidth}
          hasActivePlan={hasPlan}
          planVisible={planRendered}
          hideLocation={!showLocation}
          thinkingExpanded={thinkingExpanded}
          outputExpanded={outputExpanded}
          onToggleThinking={toggleThinking}
          onToggleOutput={toggleOutput}
          onTogglePlan={toggleTasksPane}
          onCutDraft={composerActionPort.cut}
          onClearDraft={composerActionPort.clear}
          onOpenCommands={composerActionPort.openCommands}
          hasDraft={hasDraft}
          cancelArmed={escapeCancelArmed}
          onRequestCancel={stopMainAgent}
          onStopSubagents={stopSubagents}
          onContextLimitEditingStart={startContextLimitEditing}
          onFocusComposer={focusComposer}
          contextLimitEditing={contextLimitEditing}
        />
      </box>

      <OverlayHost
        services={services}
        theme={theme}
        width={terminalWidth}
        height={height}
      />

      {}
      <ToastHost
        toast={services.toast}
        theme={theme}
        termWidth={terminalWidth}
        termHeight={height}
        compact={overlay.kind === "picker" || overlay.kind === "pager" || overlay.kind === "confirm"}
        onViewFull={services.overlay.canOpenPager() ? viewToast : undefined}
      />
    </box>
    </TerminalDimensionsContext.Provider>
  );
}
