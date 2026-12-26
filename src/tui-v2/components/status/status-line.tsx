/** @jsxImportSource @opentui/react */

import { memo, useEffect, useRef, useState, type ReactNode } from "react";
import { countRender } from "../../perf/render-counters.js";
import {
  TextAttributes,
  type MouseEvent,
  type ScrollBoxRenderable,
} from "@opentui/core";
import { homedir } from "node:os";
import { execFile } from "node:child_process";
import { safeCwd } from "../../../os/cwd.js";
import { renderColumns } from "../../../ui-core/rendering/text-width.js";
import type { SessionController, SessionState } from "../../../app/controllers/session-controller.js";
import { useServices } from "../../../ui-core/react/providers.js";
import type { Theme } from "../../../ui-core/rendering/theme.js";
import { ContextLimitChip } from "./context-limit-chip.js";
import { IdentityStatusChip, IdentitySwitcherChips } from "./identity-switcher-chips.js";
import {
  identitySwitcherFits,
  idleLeftSegmentsWidth,
  showIdentitySwitcher,
} from "../../../ui-core/rendering/identity-switcher.js";
import type { ContextUsageSnapshot } from "../../../llm/token-usage.js";
import { footerMetrics } from "../../../ui-core/rendering/footer-metrics.js";

import {
  SPINNER_FRAMES,
  armedCancelHint,
  busyCancelHint,
  clipSegment as clip,
  cwdViewportWidth,
  formatActivity,
  idleHintIds,
  statusDensityForWidth,
  stopSubagentsHint,
} from "../../../ui-core/rendering/status-segments.js";

import { useSessionState } from "../../../ui-core/react/use-session-state.js";
import { bgColor } from "../../rendering/terminal-color.js";

export interface StatusLineProps {
  readonly session: SessionController;
  readonly theme: Theme;
  readonly activity: string | undefined;
  readonly width: number;
  readonly hasActivePlan: boolean;
  readonly planVisible: boolean;
  /** Hides the cwd and git branch while the tasks pane is not on screen. */
  readonly hideLocation?: boolean | undefined;
  readonly thinkingExpanded?: boolean | undefined;
  readonly outputExpanded?: boolean | undefined;
  readonly onToggleThinking?: (() => void) | undefined;
  readonly onToggleOutput?: (() => void) | undefined;
  readonly onTogglePlan?: (() => void) | undefined;
  readonly onCutDraft?: (() => void) | undefined;
  readonly onClearDraft?: (() => void) | undefined;
  readonly onOpenCommands?: (() => void) | undefined;
  readonly hasDraft?: boolean | undefined;
  readonly cancelArmed?: boolean | undefined;
  readonly onRequestCancel?: (() => void) | undefined;
  readonly onStopSubagents?: (() => void) | undefined;
  readonly onContextLimitEditingStart?: (() => void) | undefined;
  readonly onFocusComposer?: (() => void) | undefined;
  readonly contextLimitEditing?: boolean | undefined;
}

const HIDDEN_SCROLLBARS = {
  visible: false,
  showArrows: false,
} as const;

function CwdViewport(props: {
  readonly content: string;
  readonly width: number;
  readonly theme: Theme;
}): ReactNode {
  const { content, width, theme } = props;
  const contentWidth = renderColumns(content);
  const scrollRef = useRef<ScrollBoxRenderable>(null);

  useEffect(() => {
    scrollRef.current?.scrollTo({ x: 0, y: 0 });
  }, [content]);

  const onMouseScroll = (event: MouseEvent): void => {
    if (!event.scroll) return;
    event.preventDefault();
    event.stopPropagation();
    const scrollbox = scrollRef.current;
    if (!scrollbox) return;
    const { direction, delta } = event.scroll;
    const step = Math.max(1, delta || 1) * 3;
    const dx =
      direction === "up" || direction === "left"
        ? -step
        : direction === "down" || direction === "right"
          ? step
          : 0;
    if (dx === 0) return;
    const viewportWidth = scrollbox.viewport?.width ?? width;
    const max = Math.max(0, scrollbox.scrollWidth - viewportWidth);
    scrollbox.scrollTo({
      x: Math.max(0, Math.min(max, scrollbox.scrollLeft + dx)),
      y: 0,
    });
  };

  return (
    <scrollbox
      ref={scrollRef}
      scrollX
      scrollY={false}
      scrollbarOptions={HIDDEN_SCROLLBARS}
      verticalScrollbarOptions={HIDDEN_SCROLLBARS}
      horizontalScrollbarOptions={HIDDEN_SCROLLBARS}
      onMouseScroll={onMouseScroll}
      onMouseDown={(event: MouseEvent) => event.preventDefault()}
      style={{
        width,
        minWidth: 0,
        height: 1,
        flexShrink: 1,
        backgroundColor: bgColor(theme.background),
      }}
    >
      <text
        selectable={false}
        content={content}
        style={{
          fg: theme.muted,
          width: Math.max(width, contentWidth),
          height: 1,
          flexShrink: 0,
        }}
      />
    </scrollbox>
  );
}

function sep(theme: Theme): ReactNode {
  return (
    <text
      selectable={false}
      content=" │ "
      wrapMode="none"
      style={{ fg: theme.muted, flexShrink: 0 }}
    />
  );
}

function ClickableHint(props: {
  readonly id?: string | undefined;
  readonly short: string;
  /** Action named after the key (`ctrl+T:thinking`), drawn dimmer than the key. */
  readonly label?: string | undefined;
  readonly active: boolean;
  readonly theme: Theme;
  readonly onClick?: (() => void) | undefined;
  readonly accent?: boolean | undefined;
  readonly flushLeft?: boolean | undefined;
}): ReactNode {
  // Hover only highlights the hint; its text never changes.
  const { short, label, active, theme, onClick, accent = false, flushLeft = false } = props;
  const [hovered, setHovered] = useState(false);
  const hideTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const reveal = (): void => {
    if (hideTimer.current) {
      clearTimeout(hideTimer.current);
      hideTimer.current = undefined;
    }
    setHovered(true);
  };
  const scheduleHide = (): void => {
    if (hideTimer.current) clearTimeout(hideTimer.current);
    hideTimer.current = setTimeout(() => {
      setHovered(false);
      hideTimer.current = undefined;
    }, 300);
  };
  useEffect(
    () => () => {
      if (hideTimer.current) clearTimeout(hideTimer.current);
    },
    [],
  );

  const shown = hovered;
  const fg = shown
    ? theme.white
    : active || accent
      ? theme.cyan
      : theme.muted;
  const bg = shown
    ? theme.selection
    : accent
      ? theme.chip
      : theme.background;
  const attributes =
    shown || active || accent ? TextAttributes.BOLD : TextAttributes.NONE;

  return (
    <box
      {...(props.id ? { id: props.id } : {})}
      onMouseOver={reveal}
      onMouseOut={scheduleHide}
      onMouseDown={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onClick?.();
      }}
      style={{
        flexDirection: "row",
        alignItems: "center",
        flexShrink: 0,
        backgroundColor: bgColor(bg),
        paddingLeft: flushLeft && !accent ? 0 : 1,
        paddingRight: 1,
      }}
    >
      {label !== undefined && !accent ? (
        <>
          <text
            selectable={false}
            wrapMode="none"
            content={short}
            style={{ fg: shown ? theme.white : active ? theme.cyan : theme.toolText, bg: bgColor(bg), attributes }}
          />
          <text
            selectable={false}
            wrapMode="none"
            content={`:${label}`}
            style={{ fg: shown ? theme.white : active ? theme.cyan : theme.hint, bg: bgColor(bg) }}
          />
        </>
      ) : (
        <text
          selectable={false}
          wrapMode="none"
          content={short}
          style={{ fg, bg: bgColor(bg), attributes }}
        />
      )}
    </box>
  );
}


interface Segment {
  readonly key: string;
  readonly render: (first: boolean) => ReactNode;
}

function SegmentRow(props: { readonly segments: readonly Segment[]; readonly theme: Theme }): ReactNode {
  return (
    <>
      {props.segments.map(({ key, render }, index) => (
        <box key={key} style={{ flexDirection: "row", alignItems: "center", flexShrink: 0 }}>
          {index > 0 ? sep(props.theme) : null}
          {render(index === 0)}
        </box>
      ))}
    </>
  );
}

function displayCwd(): string {
  const cwd = safeCwd();
  const home = homedir();
  return cwd.startsWith(home) ? `~${cwd.slice(home.length)}` : cwd;
}

function useLocation() {
  const [cwd, setCwd] = useState(displayCwd);
  const [branch, setBranch] = useState<string>();
  useEffect(() => {
    let cancelled = false;
    function refresh(): void {
      const display = displayCwd();
      execFile("git", ["rev-parse", "--abbrev-ref", "HEAD"],
        { cwd: safeCwd(), timeout: 1500, encoding: "utf8" },
        (err, stdout) => {
          if (cancelled) return;
          setCwd(display);
          setBranch(err ? undefined : stdout.trim() || undefined);
        });
    }
    refresh();
    const timer = setInterval(refresh, 5000);
    return () => { cancelled = true; clearInterval(timer); };
  }, []);
  return { cwd, branch };
}

function useSpinnerFrame(busy: boolean): number {
  const [frame, setFrame] = useState(0);
  useEffect(() => {
    if (!busy) {
      setFrame(0);
      return;
    }
    const spinner = setInterval(() => setFrame(current => (current + 1) % SPINNER_FRAMES.length), 100);
    return () => clearInterval(spinner);
  }, [busy]);
  return frame;
}

function busySegments(props: StatusLineProps, compacting: boolean, frame: number): Segment[] {
  const { width, theme, activity, cancelArmed = false, onRequestCancel } = props;
  const density = statusDensityForWidth(width);
  const activityMax = density === "sm" ? Math.max(8, width - 32) : Math.max(12, width - 44);
  const activityText = compacting ? "compacting" : formatActivity(activity, activityMax);
  const segments: Segment[] = [{
    key: "activity",
    render: () => (
      <box style={{ flexDirection: "row", flexShrink: 1, minWidth: 0 }}>
        <text selectable={false} wrapMode="none" content={SPINNER_FRAMES[frame] ?? ""} style={{ fg: theme.spinner, flexShrink: 0 }} />
        {density !== "xs" && activityText ? (
          <text selectable={false} wrapMode="none" content={` ${clip(activityText, activityMax)}`} style={{ fg: theme.activity, flexShrink: 1 }} />
        ) : null}
      </box>
    ),
  }];
  if (cancelArmed || (density !== "xs" && !compacting)) {
    segments.push({
      key: "cancel",
      render: (first) => <ClickableHint short={cancelArmed ? armedCancelHint() : busyCancelHint(density).short}
        active={cancelArmed} theme={theme} accent flushLeft={first} onClick={onRequestCancel} />,
    });
  }
  return segments;
}

function idleSegments(props: StatusLineProps, runningSubagents: number): Segment[] {
  const { theme, cancelArmed, onRequestCancel, onStopSubagents, hasDraft } = props;
  const { onOpenCommands, onCutDraft, onClearDraft, onToggleThinking, onToggleOutput, thinkingExpanded = false, outputExpanded = false } = props;
  const segments: Segment[] = [];
  if (cancelArmed) {
    segments.push({ key: "cancel", render: (first) => <ClickableHint short={armedCancelHint()} active theme={theme} accent flushLeft={first} onClick={onRequestCancel} /> });
  } else if (runningSubagents > 0) {
    segments.push({
      key: "stop-subagents",
      render: (first) => <ClickableHint id="status-stop-subagents" short={stopSubagentsHint()} active={false} theme={theme} accent flushLeft={first} onClick={onStopSubagents} />,
    });
  }
  for (const key of idleHintIds(statusDensityForWidth(props.width), hasDraft)) {
    const hint = (short: string, label: string | undefined, active: boolean, onClick?: () => void): void => {
      segments.push({ key, render: (first) => <ClickableHint short={short} label={label} active={active} theme={theme} flushLeft={first} onClick={onClick} /> });
    };
    if (key === "commands") hint("/", undefined, false, onOpenCommands);
    if (key === "cut-draft") hint("ctrl+X", "cut", false, onCutDraft);
    if (key === "clear-draft") hint("ctrl+Q", "clear", false, onClearDraft);
    if (key === "thinking") hint("ctrl+T", "thinking", thinkingExpanded, onToggleThinking);
    if (key === "output") hint("ctrl+O", "output", outputExpanded, onToggleOutput);
  }
  return segments;
}

function useStatusSegments(props: StatusLineProps, state: SessionState): Segment[] {
  const { theme, width, hasActivePlan, planVisible, onTogglePlan } = props;
  const busy = state.running || state.compacting;
  const frame = useSpinnerFrame(busy);
  const density = statusDensityForWidth(width);
  let segments: Segment[];
  if (busy) {
    segments = busySegments(props, state.compacting, frame);
  } else {
    segments = idleSegments(props, state.subagents.running);
  }
  if (density === "xs") return segments;
  if (hasActivePlan && !planVisible) {
    segments.push({
      key: "tasks",
      render: (first) => <ClickableHint id="status-tasks-toggle" short="ctrl+H" label="tasks" active={planVisible} theme={theme} flushLeft={first} onClick={onTogglePlan} />,
    });
  }
  const queued = state.queued.length;
  if (queued > 0) {
    const content = busy || density === "sm" ? `${queued}q` : `${queued} queued`;
    segments.push({ key: "queued", render: () => <text selectable={false} wrapMode="none" content={content} style={{ fg: theme.mode, flexShrink: 0 }} /> });
  }
  return segments;
}

function useStatusLocation({ theme, width, hideLocation }: StatusLineProps, leads: boolean): ReactNode {
  const { cwd, branch } = useLocation();
  if (!leads && hideLocation) return null;
  const cwdWidth = cwdViewportWidth(width, statusDensityForWidth(width), renderColumns(cwd));
  return (
    <box style={{
      flexDirection: "row", flexShrink: 1, minWidth: 0, maxWidth: "100%", overflow: "hidden",
      justifyContent: leads ? "flex-start" : "flex-end", paddingLeft: 0,
    }}>
      {cwdWidth > 0 ? <CwdViewport content={cwd} width={cwdWidth} theme={theme} /> : null}
      {branch ? (
        <text selectable={false} id="status-git-branch" content={`${cwdWidth > 0 ? " " : ""}\ue0a0 ${branch}`}
          wrapMode="none" style={{ fg: theme.userBorder, flexShrink: 1, minWidth: 0, height: 1 }} />
      ) : null}
    </box>
  );
}

const EMPTY_USAGE: ContextUsageSnapshot = {
  contextTokens: 0, contextLimit: 0, lastCompletionTokens: 0,
  sessionPromptTokens: 0, sessionCompletionTokens: 0, exact: true,
};

export const StatusLine = memo(function StatusLine(props: StatusLineProps): ReactNode {
  countRender("StatusLine");
  const { session, theme, width, onContextLimitEditingStart, onFocusComposer } = props;
  const { capabilities } = useServices();
  const state = useSessionState(session);
  const segments = useStatusSegments(props, state);
  const locationLeads = segments.length === 0;
  const location = useStatusLocation(props, locationLeads);
  const contextUsage = state.contextUsage ?? EMPTY_USAGE;
  const { context: ctxChip, rate: rateLabel } = footerMetrics(contextUsage, state.generation, width, capabilities.unicode);
  const contextGap = ctxChip || rateLabel ? 3 : 0;
  const rightMetrics = `${rateLabel ? (ctxChip ? `${rateLabel} · ` : rateLabel) : ""}${ctxChip ?? ""}`;
  const leftSegmentsWidth = idleLeftSegmentsWidth({
    width,
    hasDraft: props.hasDraft === true,
    cancelArmed: props.cancelArmed === true,
    runningSubagents: state.subagents.running,
    hasActivePlan: props.hasActivePlan,
    planVisible: props.planVisible,
    queued: state.queued.length,
  });
  const showSwitcher = props.contextLimitEditing !== true &&
    showIdentitySwitcher(state) &&
    identitySwitcherFits({
      identity: state.identity,
      width,
      unicode: capabilities.unicode,
      rightMetricsWidth: renderColumns(rightMetrics),
      contextGap,
      leftSegmentsWidth,
    });
  const identityNode = showSwitcher ? (
    <IdentitySwitcherChips identity={state.identity} theme={theme} width={width} />
  ) : state.identity === "hacker" ? (
    <IdentityStatusChip identity={state.identity} theme={theme} width={width} />
  ) : null;
  const metrics = (
    <box key="status-metrics" style={{
      flexDirection: "row", alignItems: "center", flexShrink: 0, paddingLeft: contextGap,
    }}>
      {rateLabel ? (
        <text id="status-generation-rate" selectable={false} content={ctxChip ? `${rateLabel} · ` : rateLabel}
          style={{ fg: theme.muted, flexShrink: 0 }} />
      ) : null}
      {ctxChip ? (
        <ContextLimitChip
          chip={ctxChip}
          theme={theme}
          limit={contextUsage.contextLimit}
          onChange={(limit) => session.setContextLimitTokens(limit)}
          onEditingStart={onContextLimitEditingStart}
          onEditingDone={onFocusComposer}
        />
      ) : null}
    </box>
  );

  return (
    <box style={{
      flexDirection: "row", width: "100%", height: 1, flexShrink: 0, alignItems: "center",
      justifyContent: "space-between", backgroundColor: bgColor(theme.background), paddingLeft: 0, paddingRight: 0,
    }}>
      {locationLeads ? (
        <>
          <box key="status-location-lead" style={{ flexDirection: "row", alignItems: "center", flexShrink: 1, minWidth: 0, overflow: "hidden" }}>
            {location}
          </box>
          <box key="status-identity-center" style={{
            flexDirection: "row", alignItems: "center", flexGrow: 1, flexShrink: 0, minWidth: 0,
            justifyContent: "center", overflow: "hidden", paddingLeft: contextGap,
          }}>
            {identityNode}
          </box>
          {metrics}
        </>
      ) : (
        <>
          <box key="status-segments" style={{ flexDirection: "row", alignItems: "center", flexShrink: 1, minWidth: 0, overflow: "hidden" }}>
            <SegmentRow segments={segments} theme={theme} />
          </box>
          <box key="status-identity-center" style={{
            flexDirection: "row", alignItems: "center", flexGrow: 1, flexShrink: 0, minWidth: 0,
            justifyContent: "center", overflow: "hidden", paddingLeft: props.hideLocation ? contextGap : 0,
          }}>
            {identityNode}
          </box>
          <box key="status-location-trailing" style={{
            flexDirection: "row", alignItems: "center", flexShrink: 100, minWidth: 0,
            overflow: "hidden", justifyContent: "flex-end",
          }}>
            {location}
          </box>
          {metrics}
        </>
      )}
    </box>
  );
});
