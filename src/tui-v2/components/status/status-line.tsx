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
import type {
  SessionController,
} from "../../../app/controllers/session-controller.js";
import type { Theme } from "../../../ui-core/rendering/theme.js";
import { ContextLimitChip } from "./context-limit-chip.js";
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
}): ReactNode {
  // Hover only highlights the hint; its text never changes.
  const { short, label, active, theme, onClick, accent = false } = props;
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
        paddingLeft: 1,
        paddingRight: 1,
      }}
    >
      {label !== undefined && !accent ? (
        <>
          <text
            selectable={false}
            content={short}
            style={{ fg: shown ? theme.white : active ? theme.cyan : theme.toolText, bg: bgColor(bg), attributes }}
          />
          <text
            selectable={false}
            content={`:${label}`}
            style={{ fg: shown ? theme.white : active ? theme.cyan : theme.hint, bg: bgColor(bg) }}
          />
        </>
      ) : (
        <text
          selectable={false}
          content={short}
          style={{ fg, bg: bgColor(bg), attributes }}
        />
      )}
    </box>
  );
}


interface Segment {
  readonly key: string;
  readonly node: ReactNode;
}

/** Left-hand segments, each preceded by a separator except the first. */
function SegmentRow(props: { readonly segments: readonly Segment[]; readonly theme: Theme }): ReactNode {
  return (
    <>
      {props.segments.map(({ key, node }, index) => (
        <box key={key} style={{ flexDirection: "row", alignItems: "center", flexShrink: 0 }}>
          {index > 0 ? sep(props.theme) : null}
          {node}
        </box>
      ))}
    </>
  );
}

export const StatusLine = memo(function StatusLine(props: StatusLineProps): ReactNode {
  countRender("StatusLine");
  const {
    session,
    theme,
    activity,
    width,
    hasActivePlan,
    planVisible,
    hideLocation = false,
    thinkingExpanded = false,
    outputExpanded = false,
    onToggleThinking,
    onToggleOutput,
    onTogglePlan,
    onCutDraft,
    onClearDraft,
    onOpenCommands,
    hasDraft = false,
    cancelArmed = false,
    onRequestCancel,
    onStopSubagents,
    onContextLimitEditingStart,
    onFocusComposer,
  } = props;
  const state = useSessionState(session);
  const [frame, setFrame] = useState(0);

  const [cwdDisplay, setCwdDisplay] = useState(() => {
    const cwd = safeCwd();
    const home = homedir();
    return cwd.startsWith(home) ? `~${cwd.slice(home.length)}` : cwd;
  });
  const [gitBranch, setGitBranch] = useState<string | undefined>(undefined);

  useEffect(() => {
    let cancelled = false;
    async function refresh(): Promise<void> {
      const currentCwd = safeCwd();
      const home = homedir();
      const display = currentCwd.startsWith(home)
        ? `~${currentCwd.slice(home.length)}`
        : currentCwd;
      const branch = await new Promise<string | undefined>((resolve) => {
        execFile(
          "git",
          ["rev-parse", "--abbrev-ref", "HEAD"],
          { cwd: currentCwd, timeout: 1500, encoding: "utf8" },
          (err, stdout) => {
            if (err) { resolve(undefined); return; }
            const b = stdout.trim();
            resolve(b || undefined);
          },
        );
      });
      if (cancelled) return;
      setCwdDisplay(display);
      setGitBranch(branch);
    }
    void refresh();
    const timer = setInterval(() => void refresh(), 5000);
    return () => { cancelled = true; clearInterval(timer); };
  }, []);

  const queued = state.queued.length;
  const density = statusDensityForWidth(width);
  const busy = state.running || state.compacting;
  const showTasks = hasActivePlan && !planVisible && density !== "xs";

  useEffect(() => {
    if (!busy) {
      setFrame(0);
      return;
    }
    const spinner = setInterval(
      () => setFrame((current) => (current + 1) % SPINNER_FRAMES.length),
      100,
    );
    return () => {
      clearInterval(spinner);
    };
  }, [busy]);

  const contextUsage: ContextUsageSnapshot = state.contextUsage ?? {
    contextTokens: 0,
    contextLimit: 0,
    lastCompletionTokens: 0,
    sessionPromptTokens: 0,
    sessionCompletionTokens: 0,
    exact: true,
  };
  const { context: ctxChip, rate: rateLabel } = footerMetrics(contextUsage, state.generation, width);
  const contextGap = ctxChip || rateLabel ? 3 : 0;

  const segments: Segment[] = [];
  const push = (key: string, node: ReactNode): void => {
    segments.push({ key, node });
  };
  const hint = (key: string, short: string, label: string, active: boolean, onClick?: () => void, id?: string): void =>
    push(key, <ClickableHint id={id} short={short} label={label} active={active} theme={theme} onClick={onClick} />);

  if (busy) {
    // The mode badge moved into the composer, so the activity gets its columns.
    const activityMax =
      density === "xs" ? 0 : density === "sm" ? Math.max(8, width - 32) : Math.max(12, width - 44);
    const activityText =
      density === "xs" ? undefined : state.compacting ? "compacting" : formatActivity(activity, activityMax);
    push(
      "activity",
      // Inset like a hint chip's padding so every first segment starts in the same column.
      <box style={{ flexDirection: "row", paddingLeft: 1, flexShrink: 1, minWidth: 0 }}>
        <text selectable={false} content={SPINNER_FRAMES[frame] ?? ""} style={{ fg: theme.spinner, flexShrink: 0 }} />
        {activityText ? (
          <text
            selectable={false}
            content={` ${clip(activityText, activityMax)}`}
            style={{ fg: theme.activity, flexShrink: 1 }}
          />
        ) : null}
      </box>,
    );
    if (cancelArmed || (density !== "xs" && !state.compacting)) {
      push(
        "cancel",
        <ClickableHint
          short={cancelArmed ? armedCancelHint() : busyCancelHint(density).short}
          active={cancelArmed}
          theme={theme}
          accent
          onClick={onRequestCancel}
        />,
      );
    }
  } else {
    if (cancelArmed) {
      push(
        "cancel",
        <ClickableHint short={armedCancelHint()} active theme={theme} accent onClick={onRequestCancel} />,
      );
    } else if (state.subagents.running > 0) {
      push(
        "stop-subagents",
        <ClickableHint id="status-stop-subagents" short={stopSubagentsHint()} active={false} theme={theme} accent onClick={onStopSubagents} />,
      );
    }
    for (const id of idleHintIds(density, hasDraft)) {
      if (id === "commands") push(id, <ClickableHint short="/" active={false} theme={theme} onClick={onOpenCommands} />);
      if (id === "cut-draft") hint(id, "ctrl+X", "cut", false, onCutDraft);
      if (id === "clear-draft") hint(id, "ctrl+Q", "clear", false, onClearDraft);
      if (id === "thinking") hint(id, "ctrl+T", "thinking", thinkingExpanded, onToggleThinking);
      if (id === "output") hint(id, "ctrl+O", "output", outputExpanded, onToggleOutput);
    }
  }
  if (showTasks) hint("tasks", "ctrl+H", "tasks", planVisible, onTogglePlan, "status-tasks-toggle");
  if (queued > 0 && density !== "xs") {
    push(
      "queued",
      <text
        selectable={false}
        content={busy || density === "sm" ? `${queued}q` : `${queued} queued`}
        style={{ fg: theme.mode, flexShrink: 0 }}
      />,
    );
  }

  // An idle, empty footer would leave the left bare, so the location leads it
  // there (at any width); once activity or hints appear it yields and moves
  // right, where wide terminals keep it.
  const locationLeads = segments.length === 0;
  const showLocation = locationLeads || !hideLocation;
  const cwdWidth = showLocation ? cwdViewportWidth(width, density, renderColumns(cwdDisplay)) : 0;
  const location = showLocation ? (
    <box
      style={{
        flexDirection: "row",
        flexShrink: 1,
        minWidth: 0,
        maxWidth: "100%",
        overflow: "hidden",
        justifyContent: locationLeads ? "flex-start" : "flex-end",
        // Lines the path up with a hint chip's text, under the composer's mode badge.
        paddingLeft: locationLeads ? 1 : 0,
      }}
    >
      {cwdWidth > 0 ? <CwdViewport content={cwdDisplay} width={cwdWidth} theme={theme} /> : null}
      {gitBranch ? (
        <text
          selectable={false}
          id="status-git-branch"
          content={`${cwdWidth > 0 ? " " : ""}\ue0a0 ${gitBranch}`}
          wrapMode="none"
          style={{ fg: theme.userBorder, flexShrink: 1, minWidth: 0, height: 1 }}
        />
      ) : null}
    </box>
  ) : null;

  return (
    <box
      style={{
        flexDirection: "row",
        width: "100%",
        height: 1,
        flexShrink: 0,
        alignItems: "center",
        justifyContent: "space-between",
        backgroundColor: bgColor(theme.background),
        paddingLeft: 1,
        paddingRight: 1,
      }}
    >
      <box
        style={{
          flexDirection: "row",
          alignItems: "center",
          flexShrink: 1,
          minWidth: 0,
          overflow: "hidden",
        }}
      >
        {locationLeads ? location : <SegmentRow segments={segments} theme={theme} />}
      </box>
      <box
        style={{
          flexDirection: "row",
          alignItems: "center",
          flexGrow: 1,
          flexShrink: 1,
          flexBasis: 0,
          minWidth: 0,
          overflow: "hidden",
          justifyContent: "flex-end",
          paddingRight: contextGap,
        }}
      >
        {locationLeads ? null : location}
      </box>
      {rateLabel ? (
        <text
          id="status-generation-rate"
          selectable={false}
          content={ctxChip ? `${rateLabel} · ` : rateLabel}
          style={{ fg: theme.muted, flexShrink: 0 }}
        />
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
});
