/** @jsxImportSource @opentui/react */
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useKeyboard, useRenderer } from "@opentui/react";
import { countRender } from "../../perf/render-counters.js";
import { useTerminalDimensionsContext } from "../../hooks/terminal-dimensions.js";
import type { KeyEvent, MouseEvent, OptimizedBuffer, Renderable, ScrollAcceleration, ScrollBoxRenderable } from "@opentui/core";
import type { AppServices } from "../../../ui-core/bootstrap/composition-root.js";
import type { Theme } from "../../../ui-core/rendering/theme.js";
import { chordFromKeyEvent } from "../../input/chord-from-opentui-key.js";
import { wheelNotches } from "../../composer/composer-wheel.js";
import { useTranscriptState } from "../../../ui-core/react/use-transcript-store.js";
import { useSessionField } from "../../../ui-core/react/use-transcript-meta.js";
import type { SessionState } from "../../../app/controllers/session-controller.js";
import {
  isFileDiffExpanded,
  isItemExpanded,
  transcriptItems,
  type TranscriptItem,
} from "../../../ui-core/state/transcript-types.js";
import {
  DEFAULT_TRANSCRIPT_MOUNT_ROWS,
  resolveTranscriptMountWindow,
  resolveTranscriptScrollIntent,
  shiftTranscriptWindowStart,
  transcriptPrefetchDirection,
  transcriptWindowStartForItem,
  shouldPinTranscriptBottom,
} from "../../../ui-core/state/transcript-window.js";
import { copyFocusedThinking } from "../../../ui-core/state/thinking-copy.js";
import {
  findMatches,
  nearestMatchAtOrBefore,
  type TranscriptMatch,
  type TranscriptMatchPosition,
} from "../../../ui-core/state/transcript-search.js";
import { compileSearchQuery, stepMatchIndex } from "../../../ui-core/state/text-search.js";
import { shouldHideQuietMetaToolInChat } from "../../../app/adapters/quiet-meta-tools.js";
import { TranscriptRow } from "./transcript-row.js";
import { responseSearchExcerpt } from "./response-preview.js";
import { SearchBar } from "./search-bar.js";
import {
  occurrenceCell,
  paintSearchHighlights,
  renderedOccurrence,
  searchHighlightColors,
  type ScreenCell,
} from "./search-highlight.js";
import { notify } from "../../../ui-core/notify.js";
import { IntroCard } from "./intro-card.js";
import { StickyPrompt } from "./sticky-prompt.js";
import { createStickyVisibility, type StickyPhase } from "../../../ui-core/rendering/sticky-visibility.js";
import {
  EMPTY_SCROLL_METRICS,
  publishTranscriptScrollMetrics,
  registerTranscriptAutoScroll,
  registerTranscriptJumpHandlers,
  registerTranscriptScrollPort,
  transcriptScrollPort,
} from "./transcript-scroll-port.js";
import { useNativeSelectionCopy } from "./use-native-selection-copy.js";
import { isCellSelection, startPaddedCellSelection } from "./table-cell-selection.js";
import { codeBlockAtPointer } from "./code-block-copy-click.js";
import { copyCodeBlock } from "../../../ui-core/actions/copy-code-block.js";
import { pointInRect, startSnappedSelection } from "./selection-snap.js";
import { patchOpenTuiSelection } from "../../bootstrap/patch-opentui-selection.js";
import { useTranscriptSelection } from "./use-transcript-selection.js";
import { transcriptFollowKey } from "../../../ui-core/state/transcript-follow-key.js";
import {
  applyTranscriptWindowJump,
  captureTranscriptAnchor,
  contentTopOf,
  contentTopOfRenderable,
  settleTranscriptLayout,
  type TranscriptAnchor,
  type TranscriptWindowJump,
} from "./transcript-anchor.js";

patchOpenTuiSelection();

export interface TranscriptViewProps {
  readonly services: AppServices;
  readonly theme: Theme;
  readonly focused: boolean;
  readonly contentWidth?: number | undefined;
  readonly scrollRef?: React.RefObject<ScrollBoxRenderable | null>;
}
const HIDDEN_SCROLLBARS = {
  visible: false,
  showArrows: false,
} as const;
const NO_NATIVE_WHEEL: ScrollAcceleration = {
  tick: () => 0,
  reset: () => undefined,
};
function maxScrollTop(sb: ScrollBoxRenderable): number {
  const vh = sb.viewport?.height ?? 0;
  return Math.max(0, sb.scrollHeight - vh);
}
function isNearBottom(sb: ScrollBoxRenderable, slack = 0): boolean {
  const max = maxScrollTop(sb);
  if (max <= 0) return true;
  return sb.scrollTop >= max - slack;
}
function publishScrollRemainder(sb: ScrollBoxRenderable | null, hasNewerContent: boolean): void {
  if (!sb) {
    publishTranscriptScrollMetrics(EMPTY_SCROLL_METRICS);
    return;
  }
  const max = maxScrollTop(sb);
  const top = Math.max(0, Math.min(max, sb.scrollTop));
  publishTranscriptScrollMetrics({
    linesAbove: top,
    linesBelow: Math.max(0, max - top),
    hasNewerContent,
  });
}
export function useTranscriptFollowKey(
  state: ReturnType<typeof useTranscriptState>,
  running: boolean,
): string {
  return useMemo(() => transcriptFollowKey(state, running), [state, running]);
}

function selectRunning(state: SessionState): boolean {
  return state.running;
}

function selectSessionId(state: SessionState): SessionState["sessionId"] {
  return state.sessionId;
}

function isSearchableItem(item: TranscriptItem): boolean {
  if (item.kind === "turn-summary") return false;
  return item.kind !== "tool" || !shouldHideQuietMetaToolInChat(item.name, item.status);
}

interface ActiveSearchMatch {
  readonly itemId: string;
  readonly occurrence: number;
}

interface PendingSearchReveal extends ActiveSearchMatch {
  attempts: number;
}

const SEARCH_REVEAL_ATTEMPTS = 24;
const FIRST_LAYOUT_ATTEMPTS = 24;

interface SavedPosition {
  readonly windowStart: number;
  readonly anchor: TranscriptAnchor;
}

const savedPositions = new WeakMap<AppServices["transcript"], SavedPosition>();

export const TranscriptView = memo(TranscriptViewImpl);

function TranscriptViewImpl(props: TranscriptViewProps): ReactNode {
  countRender("TranscriptView");
  const { services, theme, focused, contentWidth, scrollRef: externalScrollRef } = props;
  const state = useTranscriptState(services.transcript);
  const sessionRunning = useSessionField(services.session, selectRunning);
  const sessionId = useSessionField(services.session, selectSessionId);
  const itemCount = state.order.length;
  const tailId = state.order.at(-1);
  const tailItem = tailId ? state.byId.get(tailId) : undefined;
  const { width: termWidth } = useTerminalDimensionsContext();
  const paneWidth = Math.max(20, contentWidth ?? termWidth - 6);
  const introWidth = Math.max(40, paneWidth);
  const [saved] = useState(() => savedPositions.get(services.transcript));
  const [windowStart, setWindowStart] = useState<number | undefined>(saved?.windowStart);
  const mountWindow = useMemo(
    () =>
      resolveTranscriptMountWindow(
        itemCount,
        windowStart,
        DEFAULT_TRANSCRIPT_MOUNT_ROWS,
      ),
    [itemCount, windowStart],
  );
  const mountedItems = useMemo(
    () => transcriptItems(state, mountWindow.start, mountWindow.end),
    [state, mountWindow.start, mountWindow.end],
  );
  const internalScrollRef = useRef<ScrollBoxRenderable>(null);
  const scrollRef = (externalScrollRef ?? internalScrollRef) as React.RefObject<ScrollBoxRenderable | null>;
  const closeOverlay = useRef<(() => void) | undefined>(undefined);
  const lastTailId = useRef(tailItem?.id);
  const followBottom = useRef(saved === undefined);
  const pinFrame = useRef<number | undefined>(undefined);
  const pinForced = useRef(false);
  const [followSticky, setFollowSticky] = useState(saved === undefined);
  const wasRunning = useRef(saved !== undefined);
  const dragPointer = useRef<{ x: number; y: number } | undefined>(undefined);
  const dragFrame = useRef<number | undefined>(undefined);
  const pointerGestureActive = useRef(false);
  const scrollSnapshot = useRef<
    { scrollTop: number; scrollHeight: number; viewportHeight: number } | undefined
  >(undefined);
  const windowShiftPending = useRef(saved !== undefined);
  const pendingWindowJump = useRef<TranscriptWindowJump | undefined>(saved && { kind: "anchor", anchor: saved.anchor, delta: 0 });

  const followKey = useTranscriptFollowKey(state, sessionRunning);

  const [searchEditing, setSearchEditing] = useState(false);
  const [query, setQuery] = useState("");
  const [activeMatch, setActiveMatch] = useState<ActiveSearchMatch | undefined>(undefined);
  const searchPattern = useMemo(() => compileSearchQuery(query), [query]);
  const matches = useMemo(() => findMatches(state, query, isSearchableItem), [state, query]);
  const matchIndex = activeMatch
    ? matches.findIndex((match) => match.itemId === activeMatch.itemId && match.occurrence === activeMatch.occurrence)
    : -1;
  const activeMatchItemId = matchIndex >= 0 ? activeMatch?.itemId : undefined;
  const searchActive = searchPattern !== undefined;
  const searchPatternRef = useRef(searchPattern);
  searchPatternRef.current = searchPattern;
  const searchPaint = useRef<{ readonly pattern: RegExp; readonly active: ActiveSearchMatch | undefined } | undefined>(undefined);
  searchPaint.current = searchPattern ? { pattern: searchPattern, active: matchIndex >= 0 ? activeMatch : undefined } : undefined;
  const searchOrigin = useRef<TranscriptMatchPosition | undefined>(undefined);
  const pendingReveal = useRef<PendingSearchReveal | undefined>(undefined);
  const revealScheduled = useRef(false);
  const unmounted = useRef(false);
  const highlightColors = useMemo(() => searchHighlightColors(theme), [theme]);

  const handleCellSelectionKey = useNativeSelectionCopy(services);
  const renderer = useRenderer();

  const selection = useTranscriptSelection({
    services,
    state,
    spool: services.session.spool,
    scrollRef,
    focused,
    sessionId,
  });

  function clearNativeSelection(): boolean {
    if (!renderer.hasSelection) return false;
    try {
      renderer.clearSelection();
      return true;
    } catch {
      return false;
    }
  }

  function isAutoScrollEdge(sb: ScrollBoxRenderable, pointerY: number): boolean {
    const relativeY = pointerY - sb.y;
    return relativeY <= 3 || sb.height - relativeY <= 3;
  }

  function canAutoScroll(sb: ScrollBoxRenderable, pointerY: number): boolean {
    const relativeY = pointerY - sb.y;
    if (relativeY <= 3) return sb.scrollTop > 0;
    if (sb.height - relativeY <= 3) return sb.scrollTop < maxScrollTop(sb);
    return false;
  }

  function stopDragRefresh(): void {
    dragPointer.current = undefined;
    if (dragFrame.current !== undefined) cancelAnimationFrame(dragFrame.current);
    dragFrame.current = undefined;
  }

  function refreshSemanticDrag(): void {
    dragFrame.current = undefined;
    const pointer = dragPointer.current;
    const sb = scrollRef.current;
    if (!pointer || !sb) {
      stopDragRefresh();
      return;
    }
    selection.onMouseDrag(pointer);
    if (!isAutoScrollEdge(sb, pointer.y)) {
      stopDragRefresh();
      return;
    }
    dragFrame.current = requestAnimationFrame(refreshSemanticDrag);
  }

  function updateTranscriptDrag(x: number, y: number): void {
    const pointer = { x, y };
    selection.onMouseDrag(pointer);
    setFollowing(false);
    const sb = scrollRef.current;
    if (!sb) return;
    if (isAutoScrollEdge(sb, y)) {
      dragPointer.current = pointer;
      if (dragFrame.current === undefined) {
        dragFrame.current = requestAnimationFrame(refreshSemanticDrag);
      }
    } else {
      stopDragRefresh();
    }
    sb.updateAutoScroll(x, y);
  }

  useLayoutEffect(() => {
    const sb = scrollRef.current;
    if (!sb) return;
    sb.scrollAcceleration = NO_NATIVE_WHEEL;
    const current = {
      scrollTop: sb.scrollTop,
      scrollHeight: sb.scrollHeight,
      viewportHeight: sb.viewport.height,
    };
    const previous = scrollSnapshot.current;
    if (previous && renderer.hasSelection && !pointerGestureActive.current) {
      const previousMax = Math.max(0, previous.scrollHeight - previous.viewportHeight);
      const wasAtBottom = previousMax === 0 || previous.scrollTop >= previousMax - 2;
      const moved = current.scrollTop !== previous.scrollTop;
      const grewAtBottom = current.scrollHeight !== previous.scrollHeight && wasAtBottom;
      if (moved || grewAtBottom) {
        clearNativeSelection();
      }
    }
    scrollSnapshot.current = current;
  });

  function onTranscriptMouseDown(event: MouseEvent): void {
    if (event.button !== 0) return;
    if (event.defaultPrevented) return;
    const code = codeBlockAtPointer(event);
    if (code !== undefined) {
      event.preventDefault();
      copyCodeBlock(services, code);
      return;
    }
    stopDragRefresh();
    transcriptScrollPort.stopWheel();
    services.transcript.blurThinking();
    pointerGestureActive.current = true;
    startTranscriptSelection(event);
    services.focus.focusRegion("transcript");
    setFollowing(false);
  }

  function startTranscriptSelection(event: MouseEvent): void {
    const current = renderer.getSelection();
    if ((isCellSelection(current) && current.isDragging) || startPaddedCellSelection(renderer, event)) {
      services.selection.clear();
      return;
    }
    selection.onMouseDown(event);
    const sb = scrollRef.current;
    if (sb && pointInRect(sb.viewport, event.x, event.y)) {
      startSnappedSelection<Renderable>(renderer, event, [{ root: sb, viewport: sb.viewport }]);
    }
  }

  function onTranscriptMouseDrag(event: MouseEvent): void {
    updateTranscriptDrag(event.x, event.y);
  }

  function onTranscriptMouseUp(event: MouseEvent): void {
    stopDragRefresh();
    pointerGestureActive.current = false;
    selection.onMouseUp(event);
    scrollRef.current?.stopAutoScroll();
  }

  function onTranscriptMouseDragEnd(): void {
    stopDragRefresh();
    pointerGestureActive.current = false;
    selection.onMouseDragEnd();
    scrollRef.current?.stopAutoScroll();
  }

  function stopPinRefresh(): void {
    if (pinFrame.current !== undefined) cancelAnimationFrame(pinFrame.current);
    pinFrame.current = undefined;
    pinForced.current = false;
  }

  useEffect(() => () => {
    stopPinRefresh();
    transcriptScrollPort.stopWheel();
  }, []);

  function pinToBottom(options?: { forced?: boolean }): void {
    pinForced.current ||= options?.forced === true;
    const go = (): void => {
      if (
        !shouldPinTranscriptBottom({
          following: followBottom.current,
          pointerGestureActive: pointerGestureActive.current,
          forced: pinForced.current,
        })
      ) {
        return;
      }
      const sb = scrollRef.current;
      if (!sb) return;
      const next = maxScrollTop(sb);
      if (sb.scrollTop === next) return;
      clearNativeSelection();
      sb.scrollTo(next);
    };
    go();
    if (pinFrame.current !== undefined) return;
    if (!windowShiftPending.current && !renderer.root.getLayoutNode().isDirty()) {
      pinForced.current = false;
      return;
    }
    pinFrame.current = requestAnimationFrame(() => {
      go();
      pinFrame.current = requestAnimationFrame(() => {
        pinFrame.current = undefined;
        go();
        pinForced.current = false;
      });
    });
  }

  function setFollowing(on: boolean, options?: { forced?: boolean }): void {
    followBottom.current = on;
    setFollowSticky(on);
    if (!on) {
      stopPinRefresh();
      setWindowStart((current) => current ?? mountWindow.start);
      return;
    }
    transcriptScrollPort.stopWheel();
    const tail = resolveTranscriptMountWindow(
      itemCount,
      undefined,
      DEFAULT_TRANSCRIPT_MOUNT_ROWS,
    );
    if (mountWindow.start !== tail.start) {
      pendingWindowJump.current = { kind: "edge", edge: "bottom" };
      windowShiftPending.current = true;
    } else {
      pendingWindowJump.current = undefined;
      windowShiftPending.current = false;
    }
    setWindowStart(undefined);
    pinToBottom(options);
  }

  function updateFollowingFromPosition(atLiveBottom: boolean): void {
    setFollowing(atLiveBottom && mountWindow.newerCount === 0);
  }

  function changeWindow(nextStart: number, jump: TranscriptWindowJump): boolean {
    const resolved = resolveTranscriptMountWindow(
      itemCount,
      nextStart,
      DEFAULT_TRANSCRIPT_MOUNT_ROWS,
    );
    if (resolved.start === mountWindow.start) return false;
    pendingWindowJump.current = jump;
    windowShiftPending.current = true;
    setWindowStart(resolved.start);
    followBottom.current = false;
    return true;
  }

  function anchoredJump(
    sb: ScrollBoxRenderable,
    candidates: readonly string[],
    delta: number,
    fallback: TranscriptWindowJump,
  ): TranscriptWindowJump {
    settleTranscriptLayout(renderer);
    const anchor = captureTranscriptAnchor(sb, candidates);
    return anchor ? { kind: "anchor", anchor, delta } : fallback;
  }

  function showOlderWindow(sb: ScrollBoxRenderable, delta: number): boolean {
    if (mountWindow.olderCount === 0 || windowShiftPending.current) return false;
    const next = shiftTranscriptWindowStart(
      itemCount,
      mountWindow.start,
      "older",
      DEFAULT_TRANSCRIPT_MOUNT_ROWS,
    );
    const ids = mountedItems.map((item) => item.id);
    return changeWindow(next, anchoredJump(sb, ids, delta, { kind: "edge", edge: "bottom" }));
  }

  function showNewerWindow(sb: ScrollBoxRenderable, delta: number): boolean {
    if (mountWindow.newerCount === 0 || windowShiftPending.current) return false;
    const next = shiftTranscriptWindowStart(
      itemCount,
      mountWindow.start,
      "newer",
      DEFAULT_TRANSCRIPT_MOUNT_ROWS,
    );
    const ids = mountedItems.map((item) => item.id).reverse();
    return changeWindow(next, anchoredJump(sb, ids, delta, { kind: "edge", edge: "top" }));
  }

  useLayoutEffect(() => {
    const jump = pendingWindowJump.current;
    if (!jump) return;
    let attempts = FIRST_LAYOUT_ATTEMPTS;
    let superseded = false;
    const apply = (): void => {
      if (superseded) return;
      const sb = scrollRef.current;
      attempts -= 1;
      if (sb && attempts > 0 && !sb.viewport?.height) {
        requestAnimationFrame(apply);
        return;
      }
      if (sb) {
        settleTranscriptLayout(renderer);
        applyTranscriptWindowJump(sb, pendingWindowJump.current ?? jump);
        publishScrollRemainder(sb, mountWindow.newerCount > 0);
      }
      pendingWindowJump.current = undefined;
      windowShiftPending.current = false;
    };
    requestAnimationFrame(apply);
    return () => { superseded = true; };
  }, [mountWindow.start, mountWindow.end]);

  const savePosition = useRef<() => void>(undefined);
  savePosition.current = () => {
    const sb = scrollRef.current;
    const anchor = sb && !followBottom.current ? captureTranscriptAnchor(sb, mountedItems.map((item) => item.id)) : undefined;
    if (anchor) savedPositions.set(services.transcript, { windowStart: mountWindow.start, anchor });
    else savedPositions.delete(services.transcript);
  };
  useLayoutEffect(() => () => savePosition.current?.(), []);

  const sessionFingerprint = sessionId;
  const lastSessionFp = useRef(sessionFingerprint);
  useEffect(() => {
    if (sessionFingerprint === lastSessionFp.current) return;
    lastSessionFp.current = sessionFingerprint;
    lastTailId.current = tailItem?.id;
    setFollowing(true);
  }, [sessionFingerprint, itemCount]);

  useEffect(() => {
    const running = sessionRunning || Boolean(state.runningStatus);
    if (running && !wasRunning.current) {
      setFollowing(true);
    }
    wasRunning.current = running;
  }, [sessionRunning, state.runningStatus]);

  useEffect(() => {
    const tailId = tailItem?.id;
    const tailChanged = tailId !== lastTailId.current;
    lastTailId.current = tailId;
    if (pointerGestureActive.current) return;

    if (tailChanged) {
      const last = tailItem;
      if (last?.kind === "user") {
        setFollowing(true);
      }
    }

    if (followBottom.current) {
      pinToBottom();
      return;
    }

    if (tailChanged) {
      const sb = scrollRef.current;
      if (!sb || isNearBottom(sb)) {
        setFollowing(true);
      }
    }
  }, [followKey, tailItem]);

  useEffect(() => {
    if (itemCount > 0) return;
    const sb = scrollRef.current;
    if (sb) sb.scrollTo(0);
    followBottom.current = true;
  }, [itemCount, introWidth]);

  useEffect(() => {
    const sb = scrollRef.current;
    if (!sb) return;
    sb.verticalScrollBar.visible = false;
    sb.horizontalScrollBar.visible = false;
  }, [itemCount, introWidth]);

  function scrollMainBy(dy: number): boolean {
    if (!Number.isFinite(dy) || dy === 0) return false;
    if (dy < 0) setFollowing(false);
    clearNativeSelection();
    const sb = scrollRef.current;
    if (!sb) return false;
    const intent = resolveTranscriptScrollIntent(
      sb.scrollTop,
      maxScrollTop(sb),
      dy,
    );
    const pending = pendingWindowJump.current;
    if (windowShiftPending.current && pending?.kind === "anchor") {
      pendingWindowJump.current = { ...pending, delta: pending.delta + dy };
      sb.scrollTo(intent.nextScrollTop);
      return true;
    }
    if (intent.reachedOlderEdge && showOlderWindow(sb, dy)) return true;
    if (intent.reachedNewerEdge && showNewerWindow(sb, dy)) return true;
    const moved = intent.nextScrollTop !== sb.scrollTop;
    sb.scrollTo(intent.nextScrollTop);
    if (!intent.leaveTail) updateFollowingFromPosition(intent.atBottom);
    publishScrollRemainder(sb, mountWindow.newerCount > 0);
    prefetchWindow(sb, dy);
    return moved;
  }

  function prefetchWindow(sb: ScrollBoxRenderable, dy: number): void {
    if (windowShiftPending.current) return;
    const direction = transcriptPrefetchDirection({
      scrollTop: sb.scrollTop,
      maxScrollTop: maxScrollTop(sb),
      viewportRows: sb.viewport?.height ?? 0,
      delta: dy,
      olderCount: mountWindow.olderCount,
      newerCount: mountWindow.newerCount,
    });
    if (direction === "older") showOlderWindow(sb, 0);
    else if (direction === "newer") showNewerWindow(sb, 0);
  }

  useLayoutEffect(() => {
    return registerTranscriptScrollPort(scrollMainBy, renderer);
  }, [renderer, itemCount, mountWindow.start, mountWindow.end]);

  useEffect(() => {
    return registerTranscriptJumpHandlers(
      jumpToTop,
      () => {
        jumpToBottom();
        queueMicrotask(() => publishScrollRemainder(scrollRef.current, mountWindow.newerCount > 0));
      },
    );
  }, [itemCount, mountWindow.start, mountWindow.end]);

  useEffect(() => {
    const sb = scrollRef.current;
    if (!sb) return;
    const publish = (): void => publishScrollRemainder(sb, mountWindow.newerCount > 0);
    sb.verticalScrollBar.on("change", publish);
    sb.content.on("resize", publish);
    sb.viewport.on("resize", publish);
    publish();
    return () => {
      sb.verticalScrollBar.off("change", publish);
      sb.content.off("resize", publish);
      sb.viewport.off("resize", publish);
      publishTranscriptScrollMetrics(EMPTY_SCROLL_METRICS);
    };
  }, [scrollRef, mountWindow.newerCount]);

  useEffect(() => {
    const unregister = registerTranscriptAutoScroll({
      update(x, y) {
        updateTranscriptDrag(x, y);
      },
      stop: onTranscriptMouseDragEnd,
    });
    return () => {
      stopDragRefresh();
      unregister();
    };
  }, []);

  function jumpToBottom(): void {
    pointerGestureActive.current = false;
    setFollowing(true, { forced: true });
  }

  /**
   * The prompt of the turn shown at the viewport top, while that prompt's
   * first row is scrolled above it. Undefined when the reader is at (or
   * before) a prompt, so nothing shows once the first prompt is in view.
   */
  function computeStickyPromptId(): string | undefined {
    const sb = scrollRef.current;
    if (!sb || itemCount === 0) return undefined;
    const top = sb.scrollTop;
    let candidate: string | undefined;
    let firstTop: number | undefined;
    for (const item of mountedItems) {
      const itemTop = contentTopOf(sb, item.id);
      if (itemTop === undefined) continue;
      firstTop ??= itemTop;
      if (itemTop > top) break;
      if (item.kind !== "user") continue;
      if (itemTop === top) return undefined;
      candidate = item.id;
    }
    if (candidate || firstTop === undefined || firstTop >= top) return candidate;
    for (let index = mountWindow.start - 1; index >= 0; index -= 1) {
      const id = state.order[index]!;
      if (state.byId.get(id)?.kind === "user") return id;
    }
    return undefined;
  }

  const latestPromptId = useMemo(() => {
    for (let index = state.order.length - 1; index >= 0; index -= 1) {
      const id = state.order[index]!;
      if (state.byId.get(id)?.kind === "user") return id;
    }
    return undefined;
  }, [state.order, state.byId]);
  const [stickyPromptId, setStickyPromptId] = useState<string | undefined>(undefined);
  const [stickyPhase, setStickyPhase] = useState<StickyPhase>("hidden");
  const stickyVisibility = useMemo(() => createStickyVisibility(setStickyPhase), []);
  useEffect(() => () => stickyVisibility.dispose(), [stickyVisibility]);
  const stickyScroll = useRef<{ top: number; height: number; up: boolean }>({ top: 0, height: 0, up: false });
  const refreshStickyPrompt = useRef<() => void>(() => undefined);
  refreshStickyPrompt.current = () => {
    const sb = scrollRef.current;
    const candidate = computeStickyPromptId();
    if (!sb) return setStickyPromptId(candidate);
    // Direction only counts when the user moved the viewport, not when content
    // was added or measured above it.
    const last = stickyScroll.current;
    const height = sb.scrollHeight;
    const moved = height === last.height && sb.scrollTop !== last.top;
    const up = moved ? sb.scrollTop < last.top : last.up;
    stickyScroll.current = { top: sb.scrollTop, height, up };
    if (moved) stickyVisibility.poke();
    // In the latest turn the prompt is pinned only while scrolling back up
    // through it; between earlier prompts it stays in either direction.
    const atEnd = mountWindow.newerCount === 0 && sb.scrollTop >= maxScrollTop(sb);
    const latest = candidate !== undefined && candidate === latestPromptId;
    setStickyPromptId(latest && (atEnd || !up) ? undefined : candidate);
  };
  useLayoutEffect(() => refreshStickyPrompt.current(), [mountedItems, paneWidth]);
  useEffect(() => {
    const sb = scrollRef.current;
    if (!sb) return;
    const refresh = (): void => refreshStickyPrompt.current();
    sb.verticalScrollBar.on("change", refresh);
    sb.content.on("resize", refresh);
    sb.viewport.on("resize", refresh);
    return () => {
      sb.verticalScrollBar.off("change", refresh);
      sb.content.off("resize", refresh);
      sb.viewport.off("resize", refresh);
    };
  }, [scrollRef]);

  function jumpToPrompt(itemId: string): void {
    transcriptScrollPort.stopWheel();
    clearNativeSelection();
    setFollowing(false);
    const sb = scrollRef.current;
    if (!sb) return;
    settleTranscriptLayout(renderer);
    const top = contentTopOf(sb, itemId);
    if (top === undefined) {
      const index = state.order.indexOf(itemId);
      if (index >= 0) changeWindow(index, { kind: "item", itemId });
      return;
    }
    sb.scrollTo(Math.max(0, Math.min(maxScrollTop(sb), top)));
    publishScrollRemainder(sb, mountWindow.newerCount > 0);
    refreshStickyPrompt.current();
    renderer.requestRender();
  }

  const stickyPrompt = stickyPromptId ? state.byId.get(stickyPromptId) : undefined;

  function jumpToTop(): void {
    transcriptScrollPort.stopWheel();
    clearNativeSelection();
    if (mountWindow.start > 0) {
      changeWindow(0, { kind: "edge", edge: "top" });
      return;
    }
    const sb = scrollRef.current;
    if (!sb) return;
    setFollowing(false);
    sb.scrollTo(0);
    publishScrollRemainder(sb, mountWindow.newerCount > 0);
  }

  function releaseSearchFocus(): void {
    const release = closeOverlay.current;
    closeOverlay.current = undefined;
    release?.();
  }

  function matchPosition(match: TranscriptMatch | undefined): TranscriptMatchPosition | undefined {
    return match ? { itemIndex: match.itemIndex, start: match.start } : undefined;
  }

  function lastVisibleItemIndex(): number {
    const sb = scrollRef.current;
    if (!sb || followBottom.current) return itemCount - 1;
    const bottom = sb.scrollTop + (sb.viewport?.height ?? 0);
    for (let index = mountedItems.length - 1; index >= 0; index -= 1) {
      const item = mountedItems[index]!;
      const top = contentTopOf(sb, item.id);
      if (top !== undefined && top < bottom) return state.order.indexOf(item.id);
    }
    return Math.max(0, mountWindow.start - 1);
  }

  function searchReference(): TranscriptMatchPosition {
    return matchPosition(matches[matchIndex])
      ?? searchOrigin.current
      ?? { itemIndex: lastVisibleItemIndex(), start: Number.MAX_SAFE_INTEGER };
  }

  function openSearch(): void {
    if (searchEditing) {
      stepSearch(-1);
      return;
    }
    if (services.focus.hasOverlay() && services.focus.activeContext() !== "transcript-search") return;
    if (!closeOverlay.current) {
      try {
        closeOverlay.current = services.focus.pushOverlay("transcript-search");
      } catch {
        return;
      }
    }
    searchOrigin.current = matchPosition(matches[matchIndex])
      ?? { itemIndex: lastVisibleItemIndex(), start: Number.MAX_SAFE_INTEGER };
    setSearchEditing(true);
  }

  function clearSearch(): void {
    setSearchEditing(false);
    setQuery("");
    setActiveMatch(undefined);
    searchOrigin.current = undefined;
    pendingReveal.current = undefined;
    searchPatternRef.current = undefined;
    releaseSearchFocus();
    renderer.requestRender();
  }

  function acceptSearch(): void {
    if (!searchActive) {
      clearSearch();
      return;
    }
    if (matches.length === 0) {
      notify(services, "No matches", { key: "find", level: "warn", durationMs: 1400 });
      return;
    }
    if (matchIndex < 0) revealMatch(matches[nearestMatchAtOrBefore(matches, searchReference())]!);
    setSearchEditing(false);
    releaseSearchFocus();
    services.focus.focusRegion("transcript");
  }

  function changeQuery(value: string): void {
    const reference = searchReference();
    setQuery(value);
    searchPatternRef.current = compileSearchQuery(value);
    const next = findMatches(state, value, isSearchableItem);
    const index = nearestMatchAtOrBefore(next, reference);
    if (index < 0) {
      setActiveMatch(undefined);
      pendingReveal.current = undefined;
      return;
    }
    revealMatch(next[index]!);
  }

  function stepSearch(delta: 1 | -1): void {
    if (matches.length === 0) {
      if (searchActive) notify(services, "No matches", { key: "find", level: "warn", durationMs: 1400 });
      return;
    }
    const index = matchIndex < 0
      ? nearestMatchAtOrBefore(matches, searchReference())
      : stepMatchIndex(matches.length, matchIndex, delta);
    if (matchIndex >= 0 && matches.length > 1 && (delta > 0 ? index < matchIndex : index > matchIndex)) {
      notify(services, delta > 0 ? "Search wrapped to the first match" : "Search wrapped to the last match", {
        key: "find",
        durationMs: 1400,
      });
    }
    revealMatch(matches[index]!);
  }

  function revealMatch(match: TranscriptMatch): void {
    setActiveMatch({ itemId: match.itemId, occurrence: match.occurrence });
    transcriptScrollPort.stopWheel();
    clearNativeSelection();
    setFollowing(false);
    const item = state.byId.get(match.itemId);
    if (item?.kind === "thinking" && !isItemExpanded(state, item)) {
      services.transcript.toggleThinkingItem(item.id, state.expandThinkingGlobal);
    }
    pendingReveal.current = { itemId: match.itemId, occurrence: match.occurrence, attempts: 0 };
    if (match.itemIndex < mountWindow.start || match.itemIndex >= mountWindow.end) {
      const start = transcriptWindowStartForItem(itemCount, match.itemIndex, DEFAULT_TRANSCRIPT_MOUNT_ROWS);
      changeWindow(start, { kind: "item", itemId: match.itemId });
    }
    scheduleReveal();
  }

  function scheduleReveal(): void {
    if (revealScheduled.current) return;
    revealScheduled.current = true;
    requestAnimationFrame(() => {
      revealScheduled.current = false;
      if (!unmounted.current) applyReveal();
    });
  }

  function retryReveal(pending: PendingSearchReveal): void {
    pending.attempts += 1;
    if (pending.attempts < SEARCH_REVEAL_ATTEMPTS) scheduleReveal();
    else if (pendingReveal.current === pending) pendingReveal.current = undefined;
  }

  function applyReveal(): void {
    const pending = pendingReveal.current;
    const sb = scrollRef.current;
    const pattern = searchPatternRef.current;
    if (!pending || !sb || !pattern) return;
    if (windowShiftPending.current || pendingWindowJump.current) {
      retryReveal(pending);
      return;
    }
    settleTranscriptLayout(renderer);
    const node = sb.content.findDescendantById(pending.itemId);
    const hit = node ? renderedOccurrence(node, pattern, pending.occurrence) : undefined;
    if (!node || (!hit && pending.attempts < 3)) {
      retryReveal(pending);
      return;
    }
    const top = hit ? contentTopOfRenderable(sb, hit.renderable) : contentTopOf(sb, pending.itemId);
    if (top === undefined) {
      retryReveal(pending);
      return;
    }
    pendingReveal.current = undefined;
    const row = top + (hit?.row ?? 0);
    const height = Math.max(1, sb.viewport?.height ?? 1);
    if (row < sb.scrollTop || row >= sb.scrollTop + height) {
      sb.scrollTo(Math.max(0, Math.min(maxScrollTop(sb), row - Math.floor(height / 3))));
    }
    publishScrollRemainder(sb, mountWindow.newerCount > 0);
    renderer.requestRender();
  }

  function activeSearchCell(sb: ScrollBoxRenderable, pattern: RegExp, active: ActiveSearchMatch): ScreenCell | undefined {
    const node = sb.content.findDescendantById(active.itemId);
    const hit = node ? renderedOccurrence(node, pattern, active.occurrence) : undefined;
    return hit ? occurrenceCell(hit) : undefined;
  }

  useEffect(() => {
    const paint = (buffer: OptimizedBuffer): void => {
      const current = searchPaint.current;
      const sb = scrollRef.current;
      if (!current || !sb?.viewport) return;
      if (services.focus.hasOverlay() && services.focus.activeContext() !== "transcript-search") return;
      const viewport = sb.viewport;
      paintSearchHighlights({
        buffer,
        root: sb.content,
        viewport: { x: viewport.screenX, y: viewport.screenY, width: viewport.width, height: viewport.height },
        pattern: current.pattern,
        active: current.active ? activeSearchCell(sb, current.pattern, current.active) : undefined,
        colors: highlightColors,
      });
    };
    renderer.addPostProcessFn(paint);
    return () => renderer.removePostProcessFn(paint);
  }, [renderer, highlightColors]);

  useEffect(() => {
    renderer.requestRender();
  }, [renderer, searchPattern, matchIndex]);

  useEffect(() => services.focus.onChange((context) => {
    if (context === "transcript-search" || !closeOverlay.current) return;
    closeOverlay.current = undefined;
    setSearchEditing(false);
  }), [services]);

  useEffect(() => {
    unmounted.current = false;
    return () => {
      unmounted.current = true;
      closeOverlay.current?.();
    };
  }, []);

  const openUserPrompt = useCallback(
    (prompt: string): void => {
      services.overlay.openPager("Prompt", prompt, undefined, undefined, "plain");
    },
    [services],
  );

  function onWheelScroll(event: MouseEvent): void {
    if (!event.scroll) return;
    event.preventDefault();
    event.stopPropagation();
    services.focus.focusRegion("transcript");
    transcriptScrollPort.wheel(wheelNotches(event.scroll.direction, event.scroll.delta));
  }

  function consumeSearchKey(key: KeyEvent): true {
    key.preventDefault();
    key.stopPropagation();
    return true;
  }

  function handleSearchKey(key: KeyEvent, chord: string): boolean {
    const context = services.focus.activeContext();
    const searchChord = services.router.resolve(chord, "transcript") === "transcript.search";
    if (searchEditing && context === "transcript-search") {
      if (chord === "escape") clearSearch();
      else if (searchChord || chord === "up") stepSearch(-1);
      else if (chord === "down") stepSearch(1);
      else return true;
      return consumeSearchKey(key);
    }
    if (services.focus.hasOverlay() && context !== "transcript-search") return false;
    if (searchChord) {
      openSearch();
      return consumeSearchKey(key);
    }
    if (!searchActive || context !== "transcript") return false;
    if (chord === "escape") clearSearch();
    else if (chord === "n") stepSearch(1);
    else if (chord === "shift+n") stepSearch(-1);
    else return false;
    return consumeSearchKey(key);
  }

  function handleThinkingCopy(key: KeyEvent, chord: string): boolean {
    if (services.focus.activeContext() !== "transcript") return false;
    if (services.router.resolve(chord, "transcript") !== "transcript.copy-thinking") return false;
    if (state.focusedThinkingId === undefined) return false;
    key.preventDefault();
    void copyFocusedThinking(state, services.ports.clipboard).then((result) => {
      if (result === "copied") {
        services.transcript.blurThinking();
        services.toast.success("Reasoning copied", {
          key: "clipboard",
          durationMs: 1600,
        });
        return;
      }
      if (result === "empty") {
        services.toast.info("Nothing to copy", {
          key: "clipboard",
          durationMs: 1400,
        });
        return;
      }
      if (result === "failed") {
        services.toast.error("Copy failed", {
          key: "clipboard",
          durationMs: 2200,
        });
      }
    });
    return true;
  }

  function handleTranscriptJump(key: KeyEvent, chord: string, sb: ScrollBoxRenderable): boolean {
    if (chord === "home" || chord === "ctrl+u") {
      key.preventDefault();
      jumpToTop();
      return true;
    }
    if (chord === "end" || chord === "ctrl+d") {
      key.preventDefault();
      jumpToBottom();
      publishScrollRemainder(sb, mountWindow.newerCount > 0);
      return true;
    }
    return false;
  }

  function handleTranscriptNavigation(key: KeyEvent, chord: string): void {
    const sb = scrollRef.current;
    if (!sb) return;
    if (handleTranscriptJump(key, chord, sb)) return;
    const page = sb.viewport.height || 10;
    if (chord === "up" || chord === "k") {
      key.preventDefault();
      transcriptScrollPort.scrollBy(-1);
      return;
    }
    if (chord === "down" || chord === "j") {
      key.preventDefault();
      transcriptScrollPort.scrollBy(1);
      return;
    }
    if (chord === "pageup") {
      key.preventDefault();
      transcriptScrollPort.scrollBy(-page);
      return;
    }
    if (chord === "pagedown") {
      key.preventDefault();
      transcriptScrollPort.scrollBy(page);
    }
  }

  useKeyboard((key) => {
    if (key.eventType === "release") return;
    if (services.focus.inputCaptured) return;
    const chord = chordFromKeyEvent(key);
    if (handleSearchKey(key, chord)) return;
    if (handleThinkingCopy(key, chord)) return;
    if (chord === "escape" && renderer.hasSelection && !services.focus.hasOverlay()) {
      key.preventDefault();
      clearNativeSelection();
      services.selection.clear();
      onTranscriptMouseDragEnd();
      return;
    }
    if (handleCellSelectionKey(key, chord) || selection.handleKey(key, chord)) return;
    if (services.focus.activeContext() === "transcript") {
      handleTranscriptNavigation(key, chord);
    }
  });

  return (
    <box
      style={{ flexDirection: "column", flexGrow: 1, width: "100%", position: "relative" }}
      onMouseDown={onTranscriptMouseDown}
      onMouseDrag={onTranscriptMouseDrag}
      onMouseUp={onTranscriptMouseUp}
      onMouseDragEnd={onTranscriptMouseDragEnd}
      onMouseScroll={onWheelScroll}
    >
      {searchEditing || searchActive ? (
        <SearchBar
          theme={theme}
          query={query}
          matchCount={matches.length}
          activeIndex={matchIndex}
          editing={searchEditing}
          width={paneWidth}
          onQueryChange={changeQuery}
          onSubmit={acceptSearch}
        />
      ) : null}
      <box style={{ flexDirection: "column", flexGrow: 1, flexShrink: 1, width: "100%", position: "relative" }}>
      <scrollbox
        ref={scrollRef}
        focused={focused}
        stickyScroll={followSticky}
        stickyStart={itemCount > 0 ? "bottom" : "top"}
        viewportCulling
        scrollY
        scrollX={false}
        scrollbarOptions={HIDDEN_SCROLLBARS}
        verticalScrollbarOptions={HIDDEN_SCROLLBARS}
        horizontalScrollbarOptions={HIDDEN_SCROLLBARS}
        style={{ flexGrow: 1, width: "100%" }}
        onMouseScroll={onWheelScroll}
      >
        {}
        {services.agents.viewingSubagent ? null : <IntroCard services={services} theme={theme} width={introWidth} />}
        {mountWindow.olderCount > 0 ? (
          <box
            id="transcript-window-older"
            style={{ width: "100%", paddingLeft: 1, paddingBottom: 1 }}
          >
            <text style={{ fg: theme.muted }}>
              {`↑ ${mountWindow.olderCount.toLocaleString()} earlier rows · scroll up or PageUp to load`}
            </text>
          </box>
        ) : null}
        {mountedItems.map((item) => (
          <TranscriptRow
            key={item.id}
            item={item}
            expanded={isItemExpanded(state, item)}
            fileDiffExpanded={
              item.kind === "tool" ? isFileDiffExpanded(state, item.id) : false
            }
            expandThinkingGlobal={state.expandThinkingGlobal}
            expandOutputGlobal={state.expandOutputGlobal}
            expandFileDiffsGlobal={state.expandFileDiffsGlobal}
            theme={theme}
            store={services.transcript}
            spool={services.session.spool}
            services={services}
            onOpenUserPrompt={openUserPrompt}
            contentWidth={paneWidth}
            searchActiveMatch={item.id === activeMatchItemId}
            searchExcerpt={item.id === activeMatchItemId && item.kind === "assistant"
              ? responseSearchExcerpt(item.text, matches, matchIndex) : undefined}
            thinkingFocused={state.focusedThinkingId === item.id}
          />
        ))}
        {mountWindow.newerCount > 0 ? (
          <box
            id="transcript-window-newer"
            style={{ width: "100%", paddingLeft: 1, paddingTop: 1 }}
          >
            <text style={{ fg: theme.muted }}>
              {`↓ ${mountWindow.newerCount.toLocaleString()} newer rows · scroll down or PageDown to load`}
            </text>
          </box>
        ) : null}
      </scrollbox>
      {stickyPrompt?.kind === "user" && stickyPhase !== "hidden" ? (
        <StickyPrompt
          fading={stickyPhase === "fading"}
          onHover={(over) => stickyVisibility.hold(over)}
          text={stickyPrompt.text}
          theme={theme}
          width={paneWidth}
          onJump={() => jumpToPrompt(stickyPrompt.id)}
        />
      ) : null}
      </box>
    </box>
  );
}
