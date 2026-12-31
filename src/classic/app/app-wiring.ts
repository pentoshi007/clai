import { paneDocument } from "../../ui-core/controllers/findings-controller.js";
import { safeCwd } from "../../os/cwd.js";
import { overlaySize } from "../../ui-core/layout/overlay-size.js";
import type { AppServices } from "../../ui-core/bootstrap/composition-root.js";
import { agentRailWidth } from "../../ui-core/agents/agent-rail.js";
import type { AgentViews } from "../../ui-core/agents/agent-views.js";
import { maybeShowUpdateToast } from "../../ui-core/commands/startup-update.js";
import { notify } from "../../ui-core/notify.js";
import { ComposerController } from "../chrome/composer-controller.js";
import { PromptHistory } from "../../ui-core/composer/prompt-history.js";
import { bindSavedPromptHistory } from "../../ui-core/composer/saved-prompt-history.js";
import { readTerminalSize } from "../chrome/use-terminal-size.js";
import { innerShellWidth } from "../render/shell-width.js";
import type { FeedSnapshot } from "./use-feed.js";
import { CancelLadder } from "../input/cancel-ladder.js";
import { InputRouter } from "../input/input-router.js";
import { InputPipeline } from "../input/input-pipeline.js";
import { PasteBurstAssembler } from "../input/paste-burst.js";
import { RawDecoder } from "../input/raw-decoder.js";
import { windowsConsoleInput } from "../input/windows-console.js";
import type { KeyEvent } from "../input/key-event.js";
import type { SemanticCell, SemanticDocument } from "../../ui-core/state/semantic-document.js";
import type { FeedBlock } from "../feed/feed-blocks.js";
import {
  classicTranscriptDocument,
  type TranscriptPointerGeometry,
} from "../feed/transcript-selection.js";
import { PanelController, type PanelSnapshot } from "../panels/panel-controller.js";
import { PanelSelection } from "../panels/panel-selection.js";
import { ClassicActionHandlers, panelContextFor } from "./action-handlers.js";
import * as interactions from "./wiring-interactions.js";
import * as feedScroll from "./wiring-feed-scroll.js";
import { createTranscriptFind, routePaste } from "./wiring-find.js";
import type { TranscriptFind } from "../feed/transcript-find.js";
import * as lifecycle from "./wiring-lifecycle.js";
import { INITIAL_PAINT_PACING, type PaintPacing } from "./paint-pacing.js";
import { WheelScroll } from "../../ui-core/motion/wheel-scroll.js";
import type {
  ClassicAppSnapshot,
  ResizeSource,
  WiringHost,
  AnimationDemand,
} from "./wiring-types.js";

export type { ClassicAppSnapshot } from "./wiring-types.js";

export interface ClassicAppWiringOptions {
  readonly services: AppServices;
  readonly mouse: boolean;
  readonly resizeSource?: ResizeSource | undefined;
  readonly now?: (() => number) | undefined;
}

export class ClassicAppWiring implements WiringHost {
  readonly composer: ComposerController;
  readonly panels: PanelController;
  readonly find: TranscriptFind;
  readonly panelSelection = new PanelSelection({ scroll: (direction) => void this.panels.handleWheel(direction, feedScroll.WHEEL_SCROLL_ROWS) });
  readonly ladder: CancelLadder;
  readonly input: InputPipeline;
  readonly router: InputRouter;
  readonly agents: AgentViews;
  readonly now: () => number;
  readonly resizeSource: ResizeSource;
  readonly actions: ClassicActionHandlers;

  readonly listeners = new Set<() => void>();
  readonly disposers: Array<() => void> = [];
  snapshot: ClassicAppSnapshot;
  sessionStateValue: ClassicAppSnapshot["session"] | undefined;
  columns: number;
  rows: number;
  planVisibleValue = false;
  planKnown = false;
  queueVisibleValue = true;
  queueSelectedValue = 0;
  feedGenerationValue = 0;
  feedNowValue: number;
  liveOffsetValue = 0;
  feedNavigationVersion = 0;
  maxLiveOffset = 0;
  feedLayoutPending = false;
  feedViewportRows = 0;
  selectedFeedItemId: string | undefined;
  scrollAboveValue = 0;
  scrollBelowValue = 0;
  turnStartedAtValue: number | undefined;
  activeTurnId: string | undefined;
  previousSessionId: string;
  previousOrder: readonly string[] = [];
  tickValue = 0;
  animationTickValue = 0;
  caretAwakeAt: number;
  cwdValue = safeCwd();
  branchValue: string | undefined;
  contextLimitEditingValue = false;
  contextLimitDraftValue = "";
  contextLimitHitRegion: WiringHost["contextLimitHitRegion"] = undefined;
  identitySwitcherHitRegions: WiringHost["identitySwitcherHitRegions"] = undefined;
  composerPointerView: WiringHost["composerPointerView"] = undefined;
  composerPointerGeometry: WiringHost["composerPointerGeometry"] = undefined;
  composerPress: WiringHost["composerPress"] = undefined;
  viewFullHitRegions: WiringHost["viewFullHitRegions"] = [];
  jumpToLatestHitRegion: WiringHost["jumpToLatestHitRegion"] = undefined;
  findingsHitRegion: WiringHost["findingsHitRegion"] = undefined;
  agentRailHitRegion: WiringHost["agentRailHitRegion"] = undefined;
  agentInfoHitRegion: WiringHost["agentInfoHitRegion"] = undefined;
  stickyPromptHitRegion: WiringHost["stickyPromptHitRegion"] = undefined;
  observeComposer = (view: WiringHost["composerPointerView"]): void => { this.composerPointerView = view; };
  branchRefreshTimer: ReturnType<typeof setInterval> | undefined;
  branchRefreshRequest = 0;
  lastPaintAt = 0;
  paintPacing: PaintPacing = INITIAL_PAINT_PACING;
  paintTimer: ReturnType<typeof setTimeout> | undefined;
  paintDeadline: number | undefined;
  resizeTimer: ReturnType<typeof setTimeout> | undefined;
  decoderTimer: ReturnType<typeof setTimeout> | undefined;
  escapeTimer: ReturnType<typeof setTimeout> | undefined;
  tickTimer: ReturnType<typeof setInterval> | undefined;
  animationTimer: ReturnType<typeof setInterval> | undefined;
  feedBlocks: readonly FeedBlock[] = [];
  selectionPointerCell: SemanticCell | undefined;
  selectionPointerMoved = false;
  selectionPointerX = 0;
  selectionPointerY = 0;
  selectionAutoScrollTimer: ReturnType<typeof setInterval> | undefined;
  selectionGeometry: TranscriptPointerGeometry = { left: 0, top: 0 };
  selectionWindow: FeedSnapshot["window"] | undefined;
  selectionDocumentValue: SemanticDocument | undefined;
  selectionControllerDocumentValue: SemanticDocument | undefined;
  selectionDocumentBlocks: readonly FeedBlock[] | undefined;
  scrollToastShown = false;
  readonly wheel = new WheelScroll();
  disposed = false;

  constructor(options: ClassicAppWiringOptions) {
    this.agents = options.services.agents;
    this.now = options.now ?? Date.now;
    this.resizeSource = options.resizeSource ?? (process.stdout as unknown as ResizeSource);
    const size = readTerminalSize(this.resizeSource);
    this.columns = size.columns;
    this.rows = size.rows;
    this.feedNowValue = this.now();
    this.caretAwakeAt = this.feedNowValue;
    this.previousSessionId = this.services.session.sessionId;
    this.composer = this.bindComposer();
    this.panels = this.bindPanels();
    this.find = createTranscriptFind(this);

    const wiring = this;
    this.ladder = new CancelLadder({
      get coordinator() { return wiring.services.cancel; },
      overlay: this.services.overlay,
      notify: (notice) => {
        this.services.toast.show(notice.text, { level: notice.level, key: notice.key, durationMs: notice.durationMs });
        if (notice.key === "escape-arm") this.scheduleEscapeExpiry();
        this.schedulePaint();
      },
      requestExit: this.services.requestExit,
      now: this.now,
    });

    this.actions = this.bindActions();
    this.input = new InputPipeline(
      new RawDecoder({
        bulkText: true,
        now: this.now,
        mouse: options.mouse,
        windowsConsole: windowsConsoleInput(),
        onWarn: (message) => notify(this.services, message, { level: "warn" }),
      }),
      new PasteBurstAssembler({ enabled: () => this.services.focus.activeContext() !== "picker" }),
      this.now,
    );

    this.router = this.bindInputRouter();
    this.snapshot = this.buildSnapshot();
    this.attach();
    if (this.services.session.identity !== "hacker") void this.services.plan.load(this.services.session.sessionId).catch(() => undefined);
    void maybeShowUpdateToast(this.services, () => this.disposed).catch(() => undefined);
  }

  private bindComposer(): ComposerController {
    const promptHistory = new PromptHistory();
    this.disposers.push(bindSavedPromptHistory(promptHistory, this.services.session));

    return new ComposerController({
      commands: this.services.commands,
      clipboard: this.services.ports.clipboard,
      baseDir: this.cwdValue,
      mcp: this.services.mcp,
      onSubmit: (prompt) => this.submit(prompt),
      onToast: (text) => notify(this.services, text),
      onScrollChat: (delta) => this.scrollFeed(-delta),
      onJumpTop: () => this.showTranscriptTopHint(),
      now: this.now,
      promptHistory,
    });
  }

  private bindPanels(): PanelController {
    return new PanelController({
      overlay: this.services.overlay,
      clipboard: this.services.ports.clipboard,
      jobs: this.services.ports.jobs,
      plan: () => paneDocument(this.services),
      columns: () => this.services.overlay.getState().kind === "picker" || this.services.overlay.getState().kind === "pager"
        ? overlaySize(this.columns, this.rows).width : innerShellWidth(this.contentColumns),
      rows: () => this.services.overlay.getState().kind === "picker" || this.services.overlay.getState().kind === "pager"
        ? overlaySize(this.columns, this.rows).height : this.rows,
      onToast: (text) => notify(this.services, text),
      onEditPrompt: (text) => {
        this.composer.setText(text);
        this.services.focus.focusRegion("composer");
      },
      onHidePlan: () => this.setPlanVisible(false),
      now: this.now,
    });
  }

  private bindActions(): ClassicActionHandlers {
    const wiring = this;
    return new ClassicActionHandlers({
      get services() { return wiring.services; },
      composer: this.composer,
      panels: this.panels,
      ladder: this.ladder,
      host: {
        planVisible: () => this.planVisibleValue,
        togglePlan: () => this.togglePlan(),
        openPlanDetail: () => void this.openPlanDetail(),
        scrollFeed: (delta) => this.scrollFeed(delta),
        pageFeed: (delta) =>
          this.scrollFeed(delta * Math.max(2, this.feedViewportRows || Math.floor(this.rows / 4))),
        showTranscriptTopHint: () => this.showTranscriptTopHint(),
        openSearch: () => this.openSearch(),
        toggleSelectedItem: () => this.toggleSelectedItem(),
        toggleThinking: () => this.toggleThinking(),
        toggleOutput: () => void this.toggleOutput(),
        copyTranscript: () => void this.copyTranscript(),
        selectAllTranscript: () => this.selectAllTranscript(),
        closePanel: () => this.closePanel(),
        moveQueueSelection: (delta) => interactions.moveQueueSelection(this, delta),
        sendQueuedNow: () => interactions.sendQueuedNow(this),
        editQueued: () => interactions.editQueued(this),
        removeQueued: () => interactions.removeQueued(this),
        repaint: () => this.schedulePaint(),
      },
    });
  }

  private bindInputRouter(): InputRouter {
    return new InputRouter({
      focus: this.services.focus,
      router: this.services.router,
      ladder: this.ladder,
      onAction: (action, chord, key) => {
        this.actions.handle(action, chord, key);
        this.schedulePaint();
      },
      onPanelKey: (key, chord, context) => this.handlePanelKey(key.text, chord, context),
      onText: (text) => {
        this.services.focus.focusRegion("composer");
        this.composer.insertText(text);
      },
      onPaste: (text) => routePaste(this, text),
      onSearchKey: (key, chord) => this.find.handleKey(chord, key.text),
      onOverlayEscape: () => this.panels.handleEscape(),
      onMouse: (event) => this.handleMouse(event),
      onKeyboardInput: () => interactions.cancelPointerGestures(this),
      onToast: (text) => notify(this.services, text),
      closeOverlay: () => void this.closePanel(),
      dismissBlockingPrompt: () => this.services.overlay.cancelBlockingPrompt(),
      dismissCompletion: () => this.composer.menuOpen() && this.composer.handleChord("escape"),
      acceptsPaste: () =>
        this.panels.isOpen() ||
        this.find.capturesInput() ||
        this.services.focus.activeContext() === "composer" ||
        this.services.focus.activeContext() === "transcript",
      acceptsText: () => {
        const context = this.services.focus.activeContext();
        return context === "composer" || context === "transcript";
      },
      hasSelection: () => this.services.selection.hasSelection(),
      editsDraft: () => interactions.editsDraft(this),
      contextLimitEditing: () => this.contextLimitEditingValue,
      onContextLimitStart: () => this.startContextLimitEditing(),
      onContextLimitKey: (key, chord) => this.handleContextLimitKey(key, chord),
      onContextLimitPaste: (text) => this.handleContextLimitPaste(text),
      onQueueToggle: () => interactions.toggleQueueVisible(this),
    });
  }

  getSnapshot = (): ClassicAppSnapshot => this.snapshot;

  get services(): AppServices {
    return this.agents.active;
  }

  get contentColumns(): number {
    return this.columns - agentRailWidth(this.agents.getSnapshot().tabs, this.columns);
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  handleData = (chunk: string): void => {
    if (this.disposed) return;
    this.caretAwakeAt = this.now();
    this.router.handleAll(this.input.push(chunk));
    this.scheduleDecoderFlush();
    if (this.paintTimer) this.schedulePaint(true);
  };

  observeFeed(feed: FeedSnapshot, selectionDocument?: SemanticDocument): void {
    interactions.observeFeed(this, feed);
    this.selectionWindow = feed.window;
    const document = selectionDocument ?? classicTranscriptDocument(feed.blocks);
    if (this.selectionDocumentValue !== document) {
      this.selectionDocumentValue = document;
      this.selectionDocumentBlocks = feed.blocks;
    }
    if (this.selectionControllerDocumentValue === document || this.services.selection.getState().dragging) return;
    this.selectionControllerDocumentValue = document;
    this.services.selection.setDocument("transcript", document);
  }

  transcriptSelectionDocument(blocks: readonly FeedBlock[]): SemanticDocument {
    if (this.selectionDocumentBlocks === blocks && this.selectionDocumentValue) {
      return this.selectionDocumentValue;
    }
    const document = classicTranscriptDocument(blocks);
    this.selectionDocumentBlocks = blocks;
    this.selectionDocumentValue = document;
    return document;
  }

  setTranscriptSelectionGeometry(geometry: TranscriptPointerGeometry): void {
    this.selectionGeometry = geometry;
  }

  setComposerTextWidth(width: number): void {
    interactions.setComposerTextWidth(this, width);
  }

  setQueueSelected(index: number): void {
    interactions.setQueueSelected(this, index);
  }

  startContextLimitEditing(): void {
    interactions.startContextLimitEditing(this);
  }

  handleContextLimitKey(key: KeyEvent, chord: string): void {
    interactions.handleContextLimitKey(this, key, chord);
  }

  handleContextLimitPaste(text: string): void {
    interactions.handleContextLimitPaste(this, text);
  }

  handlePanelKey(text: string, chord: string, context: string): void {
    interactions.handlePanelKey(this, text, chord, context);
  }

  handleMouse(event: Parameters<WiringHost["handleMouse"]>[0]): void {
    interactions.handleMouse(this, event);
  }

  submit(prompt: string): void {
    interactions.submit(this, prompt);
  }

  togglePlan(): void {
    interactions.togglePlan(this);
  }

  setPlanVisible(visible: boolean): void {
    interactions.setPlanVisible(this, visible);
  }

  openPlanDetail(): Promise<void> {
    return interactions.openPlanDetail(this);
  }

  openSearch(): void {
    interactions.openSearch(this);
  }

  closePanel(): boolean {
    return interactions.closePanel(this);
  }

  scrollFeed(delta: number): void {
    feedScroll.scrollFeed(this, delta);
  }

  showTranscriptTopHint(): void {
    feedScroll.showTranscriptTopHint(this);
  }

  toggleSelectedItem(): void {
    interactions.toggleSelectedItem(this);
  }

  toggleThinking(): void {
    interactions.toggleThinking(this);
  }

  toggleOutput(): Promise<void> {
    return interactions.toggleOutput(this);
  }

  revealItem(itemId: string): void {
    interactions.revealItem(this, itemId);
  }

  itemTitle(item: Parameters<typeof interactions.itemTitle>[0]): string {
    return interactions.itemTitle(item);
  }

  updateTranscriptDocument(): void {
    interactions.updateTranscriptDocument(this);
    this.selectionControllerDocumentValue = undefined;
  }

  selectAllTranscript(): void {
    interactions.selectAllTranscript(this);
  }

  copyTranscript(): Promise<void> {
    return interactions.copyTranscript(this);
  }

  bumpFeedGeneration(): void {
    interactions.bumpFeedGeneration(this);
  }

  disarmEscapeIfIdle(): void {
    interactions.disarmEscapeIfIdle(this);
  }

  needsCadence(): boolean {
    return interactions.needsCadence(this);
  }

  animationDemand(): AnimationDemand {
    return interactions.animationDemand(this);
  }

  dispose(): void {
    lifecycle.disposeWiring(this);
  }

  attach(): void {
    lifecycle.attachWiring(this);
  }

  onSessionChange(): void {
    lifecycle.onSessionChange(this);
  }

  onTranscriptChange(): void {
    lifecycle.onTranscriptChange(this);
  }

  onPlanChange(): void {
    lifecycle.onPlanChange(this);
  }

  buildSnapshot(): ClassicAppSnapshot {
    return lifecycle.buildSnapshot(this);
  }

  schedulePaint(interactive = false): void {
    lifecycle.schedulePaint(this, interactive);
  }

  scheduleDecoderFlush(): void {
    lifecycle.scheduleDecoderFlush(this);
  }

  scheduleEscapeExpiry(): void {
    lifecycle.scheduleEscapeExpiry(this);
  }
}

export function createClassicAppWiring(options: ClassicAppWiringOptions): ClassicAppWiring {
  return new ClassicAppWiring(options);
}

export function overlayDemandContext(snapshot: PanelSnapshot): ReturnType<typeof panelContextFor> {
  return panelContextFor(snapshot.kind);
}
