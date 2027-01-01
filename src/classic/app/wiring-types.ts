import type { BackgroundJob } from "../../app/ports/jobs-port.js";
import type { SessionState } from "../../app/controllers/session-controller.js";
import type { PaneDocument } from "../../ui-core/controllers/findings-controller.js";
import type { AppServices } from "../../ui-core/bootstrap/composition-root.js";
import type { AgentRail } from "../../ui-core/agents/agent-rail.js";
import type { AgentViews, AgentViewSnapshot } from "../../ui-core/agents/agent-views.js";
import type { SubagentRun } from "../../agent/subagents/types.js";
import type { ToastItem } from "../../ui-core/controllers/toast-controller.js";
import type {
  TranscriptItem,
  TranscriptState,
} from "../../ui-core/state/transcript-types.js";
import type { ComposerController, ComposerSnapshot } from "../chrome/composer-controller.js";
import type { CancelLadder } from "../input/cancel-ladder.js";
import type { InputPipeline } from "../input/input-pipeline.js";
import type { InputRouter } from "../input/input-router.js";
import type { KeyEvent } from "../input/key-event.js";
import type { PanelController, PanelSnapshot } from "../panels/panel-controller.js";
import type { TranscriptFind } from "../feed/transcript-find.js";
import type { PanelSelection } from "../panels/panel-selection.js";
import type { FeedSnapshot } from "./use-feed.js";
import type { FeedBlock } from "../feed/feed-blocks.js";
import type { SemanticAnchor, SemanticCell, SemanticDocument } from "../../ui-core/state/semantic-document.js";
import type { TranscriptPointerGeometry } from "../feed/transcript-selection.js";
import type { PaintPacing } from "./paint-pacing.js";
import type { WheelScroll } from "../../ui-core/motion/wheel-scroll.js";
import type { ContextLimitHitRegion } from "../chrome/context-limit-editor.js";
import type { Identity } from "../../identity.js";
import type { ViewFullHitRegion } from "./view-full-buttons.js";
import type { ComposerPointerView, ComposerPointerGeometry, ComposerPress } from "../chrome/composer-pointer.js";

export type IdentitySwitcherHitRegions = Readonly<
  Partial<Record<Identity, ContextLimitHitRegion>>
>;

export interface ResizeSource {
  readonly columns?: number | undefined;
  readonly rows?: number | undefined;
  on(event: "resize", listener: () => void): unknown;
  off(event: "resize", listener: () => void): unknown;
}

export interface ClassicAppSnapshot {
  readonly session: SessionState;
  readonly agents: AgentViewSnapshot;
  readonly agentRun: SubagentRun | undefined;
  readonly transcript: TranscriptState;
  readonly composer: ComposerSnapshot;
  readonly panel: PanelSnapshot;
  readonly plan: PaneDocument | undefined;
  readonly toasts: readonly ToastItem[];
  readonly jobs: readonly BackgroundJob[];
  readonly columns: number;
  readonly rows: number;
  readonly now: number;
  readonly feedNow: number;
  readonly tick: number;
  readonly animationTick: number;
  readonly feedGeneration: number;
  readonly liveOffset: number;
  readonly feedNavigationVersion: number;
  readonly planVisible: boolean;
  readonly queueVisible: boolean;
  readonly queueSelected: number;
  readonly cancelArmed: boolean;
  readonly turnStartedAt: number | undefined;
  readonly cwd: string;
  readonly branch: string | undefined;
  readonly contextLimitEditing: boolean;
  readonly contextLimitDraft: string;
  readonly scrollAbove: number;
  readonly scrollBelow: number;
}

export type AnimationDemand = "frames" | "caret" | "none";

export interface AgentRailHitRegion {
  readonly left: number;
  readonly top: number;
  readonly rail: AgentRail;
}

export interface WiringHost {
  readonly services: AppServices;
  readonly agents: AgentViews;
  readonly now: () => number;
  readonly resizeSource: ResizeSource;
  readonly composer: ComposerController;
  readonly panels: PanelController;
  readonly find: TranscriptFind;
  readonly panelSelection: PanelSelection;
  readonly ladder: CancelLadder;
  readonly input: InputPipeline;
  readonly router: InputRouter;
  readonly listeners: Set<() => void>;
  readonly disposers: Array<() => void>;
  snapshot: ClassicAppSnapshot;
  sessionStateValue: ClassicAppSnapshot["session"] | undefined;
  columns: number;
  rows: number;
  planVisibleValue: boolean;
  planKnown: boolean;
  queueVisibleValue: boolean;
  queueSelectedValue: number;
  feedGenerationValue: number;
  feedNowValue: number;
  liveOffsetValue: number;
  feedNavigationVersion: number;
  maxLiveOffset: number;
  feedLayoutPending: boolean;
  feedViewportRows: number;
  feedBlocks: readonly FeedBlock[];
  selectedFeedItemId: string | undefined;
  scrollAboveValue: number;
  scrollBelowValue: number;
  turnStartedAtValue: number | undefined;
  activeTurnId: string | undefined;
  previousSessionId: string;
  previousOrder: readonly string[];
  tickValue: number;
  animationTickValue: number;
  caretAwakeAt: number;
  cwdValue: string;
  branchValue: string | undefined;
  contextLimitEditingValue: boolean;
  contextLimitDraftValue: string;
  contextLimitHitRegion: ContextLimitHitRegion | undefined;
  identitySwitcherHitRegions: IdentitySwitcherHitRegions | undefined;
  composerPointerView: ComposerPointerView | undefined;
  composerPointerGeometry: ComposerPointerGeometry | undefined;
  composerPress: ComposerPress | undefined;
  viewFullHitRegions: readonly ViewFullHitRegion[];
  jumpToLatestHitRegion: { readonly left: number; readonly top: number; readonly width: number } | undefined;
  findingsHitRegion?: { left: number; top: number; width: number; height: number; columns: number; indices: readonly number[] } | undefined;
  agentRailHitRegion: AgentRailHitRegion | undefined;
  agentInfoHitRegion: { readonly left: number; readonly top: number; readonly width: number; readonly height: number } | undefined;
  stickyPromptHitRegion: { readonly left: number; readonly top: number; readonly width: number; readonly blockKey: string } | undefined;
  branchRefreshTimer: ReturnType<typeof setInterval> | undefined;
  branchRefreshRequest: number;
  lastPaintAt: number;
  paintPacing: PaintPacing;
  paintTimer: ReturnType<typeof setTimeout> | undefined;
  paintDeadline: number | undefined;
  resizeTimer: ReturnType<typeof setTimeout> | undefined;
  decoderTimer: ReturnType<typeof setTimeout> | undefined;
  escapeTimer: ReturnType<typeof setTimeout> | undefined;
  tickTimer: ReturnType<typeof setInterval> | undefined;
  animationTimer: ReturnType<typeof setInterval> | undefined;
  selectionPointerCell: SemanticCell | undefined;
  selectionPointerMoved: boolean;
  selectionPointerX: number;
  selectionPointerY: number;
  selectionAutoScrollTimer: ReturnType<typeof setInterval> | undefined;
  selectionGeometry: TranscriptPointerGeometry;
  selectionWindow: FeedSnapshot["window"] | undefined;
  selectionDocumentValue: SemanticDocument | undefined;
  selectionControllerDocumentValue: SemanticDocument | undefined;
  selectionDocumentBlocks: readonly FeedBlock[] | undefined;
  scrollToastShown: boolean;
  readonly wheel: WheelScroll;
  disposed: boolean;
  schedulePaint(interactive?: boolean): void;
  scheduleEscapeExpiry(): void;
  closePanel(): boolean;
  setPlanVisible(visible: boolean): void;
  openPlanDetail(): Promise<void>;
  openSearch(): void;
  revealItem(itemId: string): void;
  toggleSelectedItem(): void;
  toggleThinking(): void;
  toggleOutput(): Promise<void>;
  showTranscriptTopHint(): void;
  scrollFeed(delta: number): void;
  transcriptSelectionDocument(blocks: readonly FeedBlock[]): SemanticDocument;
  setTranscriptSelectionGeometry(geometry: TranscriptPointerGeometry): void;
  updateTranscriptDocument(): void;
  selectAllTranscript(): void;
  copyTranscript(): Promise<void>;
  bumpFeedGeneration(): void;
  disarmEscapeIfIdle(): void;
  needsCadence(): boolean;
  animationDemand(): AnimationDemand;
  itemTitle(item: TranscriptItem): string;
  submit(prompt: string): void;
  handlePanelKey(text: string, chord: string, context: string): void;
  handleMouse(event: import("../input/key-event.js").MouseEvent): void;
  onSessionChange(): void;
  onTranscriptChange(): void;
  onPlanChange(): void;
  buildSnapshot(): ClassicAppSnapshot;
  scheduleDecoderFlush(): void;
  dispose(): void;
  observeFeed(feed: FeedSnapshot): void;
  setComposerTextWidth(width: number): void;
  setQueueSelected(index: number): void;
  startContextLimitEditing(): void;
  handleContextLimitKey(key: KeyEvent, chord: string): void;
  handleContextLimitPaste(text: string): void;
}
