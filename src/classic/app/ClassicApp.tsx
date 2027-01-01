import { Box, Text, useStdout } from "ink";
import { homedir } from "node:os";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import type { Mode } from "../../types.js";
import { getConfig } from "../../store/config.js";
import { composerEffortLabel, formatComposerMeta } from "../../ui-core/composer/composer-meta.js";
import { useServices } from "../../ui-core/react/providers.js";
import { clipSegment, modeIndicatorPresentation } from "../../ui-core/rendering/status-segments.js";
import { identitySwitchHintLabel } from "../../ui-core/rendering/identity-switcher.js";
import { Chrome, chromeBodyRows } from "../chrome/Chrome.js";
import { agentInfoLines, agentRailLines } from "../chrome/agent-rows.js";
import { BlockRows } from "../feed/Feed.js";
import { agentInfoHeight } from "../../ui-core/agents/agent-info.js";
import { AGENT_RAIL_WIDTH, agentRailWidth, layoutAgentRail } from "../../ui-core/agents/agent-rail.js";
import { createRailGraphics } from "../../ui-core/agents/rail-graphics.js";
import { MAIN_AGENT_ID } from "../../ui-core/agents/agent-id.js";
import { Composer } from "../chrome/Composer.js";
import { jumpToLatestOverlay } from "../chrome/jump-to-latest-row.js";
import { QueueHiddenStrip } from "../chrome/QueueHiddenStrip.js";
import { queueHiddenVisible } from "../chrome/queue-hidden-row.js";
import { QueuePanel } from "../chrome/QueuePanel.js";
import { ResponderStrip } from "../chrome/ResponderStrip.js";
import { GoalStrip } from "../chrome/GoalStrip.js";
import { goalVisible } from "../chrome/goal-row.js";
import { StatusBar } from "../chrome/StatusBar.js";
import { ToastRow } from "../chrome/ToastRow.js";
import { toastLayout, toastRowsWanted } from "../chrome/toast-rows.js";
import { viewFullHitRegions } from "./view-full-buttons.js";
import { COMPOSER_TEXT_LEFT, composerFrame, composerTextRowsWanted } from "../chrome/composer-frame.js";
import { responderVisible } from "../chrome/responder-row.js";
import { allocateChrome, type ChromeDemand } from "../chrome/row-budget.js";
import { contextLimitChipColumns, identitySwitcherHitColumns, relativizeHome, statusRowsWanted, type StatusViewInput } from "../chrome/status-rows.js";
import { innerShellWidth, horizontalPadding } from "../render/shell-width.js";
import { LiveTail } from "../feed/LiveTail.js";
import { CompletionPanel } from "../panels/CompletionPanel.js";
import { PanelHost } from "../panels/panel-host.js";
import { PanelSelectionContext } from "../panels/PanelFrame.js";
import { PlanPanel } from "../panels/PlanPanel.js";
import { visibleFindings } from "../panels/findings-panel.js";
import { panelBodyOrigin, panelBodyHeight, panelBodyWidth } from "../panels/panel-frame.js";
import { planBodyRowsWanted } from "../panels/plan-panel.js";
import { completionOverlayRows } from "../panels/completion-rows.js";
import { overlaySize } from "../../ui-core/layout/overlay-size.js";
import { footerShowsLocation } from "../../ui-core/layout/compute-layout.js";
import { createClassicAppWiring, overlayDemandContext, type ClassicAppWiring, type ClassicAppSnapshot } from "./app-wiring.js";
import { introInputFor, useFeed, type FeedSnapshot } from "./use-feed.js";
import { stickyPromptBlock, stickyPromptLine, stickyScrollDirection, type StickyScrollState } from "../feed/sticky-prompt.js";
import { createStickyVisibility, type StickyPhase } from "../../ui-core/rendering/sticky-visibility.js";
import { FindBar } from "../panels/FindBar.js";
import { FIND_BAR_ROWS } from "../panels/find-bar.js";
import { feedHighlight } from "../feed/feed-search.js";

const EXIT_HINT = "ctrl+C twice to exit";

export function statusRowText(input: {
  readonly mode: Mode;
  readonly model: string | undefined;
  readonly running: boolean;
  readonly columns: number;
}): string {
  return clipSegment(
    [modeIndicatorPresentation(input.mode).label, input.model ?? "no model", input.running ? "working" : EXIT_HINT].join(" · "),
    Math.max(1, input.columns - 1),
  );
}

function useChromeLayout(wiring: ClassicAppWiring, snapshot: ClassicAppSnapshot, bodyTop: number) {
  const { session, composer, panel, plan, columns, rows, agents, agentRun } = snapshot;
  const find = useSyncExternalStore(wiring.find.subscribe, wiring.find.getSnapshot, wiring.find.getSnapshot);
  const contentColumns = columns - agentRailWidth(agents.tabs, columns);
  const expanded = panel.kind === "picker" || panel.kind === "pager";
  const expandedSize = overlaySize(columns, rows);
  const shellPadding = horizontalPadding(contentColumns);
  const shellWidth = innerShellWidth(contentColumns);
  const completionOpen = panel.kind === "none" && composer.menu.kind !== "none";
  const panelContext = overlayDemandContext(panel);
  const findVisible = !panelContext && !completionOpen && find.open;
  const overlay = overlayDemand(wiring, panelContext, completionOpen, findVisible, rows);
  const composerTextRows = useMemo(
    () => composerTextRowsWanted({ columns, text: composer.state.text }),
    [columns, composer.state.text],
  );
  const demand: ChromeDemand = {
    rows,
    columns: shellWidth,
    composerTextRows,
    statusRowsWanted: statusRowsWanted(),
    toastCount: toastRowsWanted(snapshot.toasts, shellWidth),
    queueCount: snapshot.queueVisible ? session.queued.length : 0,
    queueHidden: queueHiddenVisible({ queued: session.queued.length, queueVisible: snapshot.queueVisible }),
    responderVisible: responderVisible(session.responder),
    agentInfoRows: agentRun ? agentInfoHeight(agentRun, agents.infoExpanded, snapshot.now) : 0,
    goalVisible: goalVisible(session.goal),
    planVisible: snapshot.planVisible && plan !== undefined,
    planRowsWanted: plan ? planBodyRowsWanted(plan, shellWidth, panel.plan) : 0,
    overlay,
  };
  const layout = allocateChrome(demand);
  const statusTop = bodyTop + layout.total - layout.status;
  const stickyTop = bodyTop + layout.toast;
  const composerTop = statusTop - layout.composer + 1;
  return {
    contentColumns, shellPadding, shellWidth, expanded, expandedSize, completionOpen, panelContext,
    findVisible, find, layout, bodyTop, statusTop, stickyTop, composerTop,
  };
}

type ChromeGeometry = ReturnType<typeof useChromeLayout>;

function overlayDemand(
  wiring: ClassicAppWiring, panel: ReturnType<typeof overlayDemandContext>,
  completion: boolean, find: boolean, rows: number,
): ChromeDemand["overlay"] {
  if (panel) return { kind: panel, rowsWanted: wiring.panels.rowsWanted() };
  if (completion) return { kind: "picker", rowsWanted: completionOverlayRows(rows) };
  if (find) return { kind: "transcript-search", rowsWanted: FIND_BAR_ROWS, minRows: FIND_BAR_ROWS };
  return undefined;
}

function useTranscript(wiring: ClassicAppWiring, snapshot: ClassicAppSnapshot, geometry: ChromeGeometry) {
  const { agents, session } = snapshot;
  const { services } = agents;
  const { shellWidth, expanded, layout, find, shellPadding, stickyTop } = geometry;
  const cfg = getConfig();
  const intro = useMemo(
    () => (agents.id === MAIN_AGENT_ID ? introInputFor(services) : undefined),
    [
      services,
      agents.id,
      snapshot.feedGeneration,
      session.mode,
      session.identity,
      session.provider,
      session.model,
      cfg.defaultModel,
      cfg.defaultProvider,
      cfg.permissions,
      session.thinking.enabled,
      session.thinking.effort,
      session.thinking.ultra,
    ],
  );
  const feed = useFeed({
    services,
    state: snapshot.transcript,
    columns: shellWidth,
    liveBudgetRows: expanded ? 0 : layout.liveTail,
    now: snapshot.feedNow,
    generation: snapshot.feedGeneration,
    liveOffset: snapshot.liveOffset,
    navigationVersion: snapshot.feedNavigationVersion,
    intro,
  });
  const selectionDocument = useMemo(
    () => wiring.transcriptSelectionDocument(feed.blocks),
    [wiring, feed.blocks],
  );
  const selection = services.selection.getState();
  const findMatches = useMemo(() => wiring.find.matches(feed.blocks), [wiring, feed.blocks, find.query]);
  const findActive = useMemo(() => wiring.find.activeIndex(findMatches), [wiring, findMatches, find.active]);
  const highlight = useMemo(
    () => (find.open && findMatches.length > 0 ? feedHighlight(findMatches, findActive) : undefined),
    [find.open, findMatches, findActive],
  );
  useEffect(() => wiring.observeFeed(feed, selectionDocument), [wiring, feed, selectionDocument]);
  useEffect(() => wiring.setTranscriptSelectionGeometry({ left: shellPadding, top: stickyTop }), [wiring, shellPadding, stickyTop]);
  return { feed, selection, selectionDocument, findMatches, findActive, highlight, cfg };
}

function statusView(
  wiring: ClassicAppWiring, snapshot: ClassicAppSnapshot, feed: FeedSnapshot, geometry: ChromeGeometry,
): StatusViewInput {
  const { session, composer, columns, plan } = snapshot;
  const { layout } = geometry;
  return {
    ink: feed.ink,
    columns,
    allocatedRows: layout.status,
    contextChip: session.contextChip,
    contextUsage: session.contextUsage,
    generation: session.generation,
    contextLimitEditing: wiring.contextLimitEditingValue,
    contextLimitDraft: wiring.contextLimitDraftValue,
    running: session.running,
    compacting: session.compacting,
    activity: snapshot.transcript.runningStatus,
    cancelArmed: snapshot.cancelArmed,
    runningSubagents: session.subagents.running,
    tick: snapshot.tick + snapshot.animationTick,
    hasDraft: composer.state.text.length > 0,
    planVisible: snapshot.planVisible,
    hasActivePlan: plan !== undefined,
    thinkingExpanded: snapshot.transcript.expandThinkingGlobal,
    outputExpanded: snapshot.transcript.expandOutputGlobal,
    cwd: relativizeHome(snapshot.cwd, homedir()),
    branch: snapshot.branch,
    showLocation: footerShowsLocation(columns),
    identity: session.identity,
    historyLength: session.historyLength,
  };
}

function useComposerFrame(
  wiring: ClassicAppWiring, snapshot: ClassicAppSnapshot, geometry: ChromeGeometry,
  transcript: ReturnType<typeof useTranscript>, statusInput: StatusViewInput,
) {
  const { session, columns, agentRun, composer, agents: { services } } = snapshot;
  const { expanded, layout, composerTop, statusTop } = geometry;
  const { feed, cfg } = transcript;
  const provider = session.provider ?? cfg.defaultProvider;
  const model = session.model ?? cfg.defaultModel;
  const metaLabel = formatComposerMeta(provider, model, cfg.permissions, composerEffortLabel(provider, model, session.thinking));
  const switcherColumns = expanded ? undefined : identitySwitcherHitColumns(statusInput);
  const identitySwitchHint = switcherColumns === undefined
    ? undefined
    : identitySwitchHintLabel(session.identity, { kittyKeyboard: services.capabilities.kittyKeyboard });
  const currentPhase = wiring.contextLimitEditingValue ? "suspended" : session.running ? "running" : "idle";
  const frame = useMemo(
    () => composerFrame({ columns, allocatedRows: layout.composer, text: composer.state.text, mode: session.mode, followUpMode: session.followUpMode, phase: currentPhase, unicode: feed.ink.unicode, metaLabel, themeHint: services.capabilities.themeHint, identity: session.identity, identitySwitchHint, subagent: agentRun !== undefined }),
    [columns, layout.composer, composer.state.text, session.mode, session.followUpMode, currentPhase, feed.ink.unicode, metaLabel, services.capabilities.themeHint, session.identity, identitySwitchHint, agentRun !== undefined],
  );
  const blinkOn = Math.floor(snapshot.animationTick / 2) % 2 === 0;
  const frameWithBlink = useMemo(() => ({ ...frame, showCaret: frame.showCaret && blinkOn }), [frame, blinkOn]);
  useEffect(() => wiring.setComposerTextWidth(frame.textWidth), [wiring, frame.textWidth]);
  useEffect(() => {
    wiring.composerPointerGeometry = expanded ? undefined : { left: COMPOSER_TEXT_LEFT, top: composerTop };
    return () => { wiring.composerPointerGeometry = undefined; };
  }, [wiring, expanded, composerTop]);
  useStatusControls(wiring, expanded ? undefined : statusInput, switcherColumns, statusTop);
  return frameWithBlink;
}

function useStatusControls(
  wiring: ClassicAppWiring,
  status: StatusViewInput | undefined,
  switcherColumns: ReturnType<typeof identitySwitcherHitColumns> | undefined,
  statusTop: number,
) {
  const chipColumns = status && contextLimitChipColumns(status);
  const chipLeft = chipColumns?.left;
  const chipWidth = chipColumns?.width ?? 0;
  useEffect(() => {
    wiring.contextLimitHitRegion = chipLeft === undefined
      ? undefined
      : { left: chipLeft, top: statusTop, width: chipWidth };
    return () => { wiring.contextLimitHitRegion = undefined; };
  }, [wiring, chipLeft, statusTop, chipWidth]);
  const developerLeft = switcherColumns?.developer?.left;
  const developerWidth = switcherColumns?.developer?.width;
  const hackerLeft = switcherColumns?.hacker?.left;
  const hackerWidth = switcherColumns?.hacker?.width;
  useEffect(() => {
    if (developerLeft === undefined || developerWidth === undefined ||
        hackerLeft === undefined || hackerWidth === undefined) {
      wiring.identitySwitcherHitRegions = undefined;
      return () => { wiring.identitySwitcherHitRegions = undefined; };
    }
    wiring.identitySwitcherHitRegions = {
      developer: { left: developerLeft, top: statusTop, width: developerWidth },
      hacker: { left: hackerLeft, top: statusTop, width: hackerWidth },
    };
    return () => { wiring.identitySwitcherHitRegions = undefined; };
  }, [wiring, developerLeft, developerWidth, hackerLeft, hackerWidth, statusTop]);
}

function useStickyPrompt(wiring: ClassicAppWiring, geometry: ChromeGeometry, feed: FeedSnapshot) {
  const { expanded, shellWidth, shellPadding, stickyTop } = geometry;
  const stickyDirection = useRef<StickyScrollState>({ scrollAbove: 0, totalRows: 0, up: false, moves: 0 });
  stickyDirection.current = stickyScrollDirection(stickyDirection.current, feed.window);
  const stickyMoves = stickyDirection.current.moves;
  const [stickyPhase, setStickyPhase] = useState<StickyPhase>("hidden");
  const stickyVisibility = useMemo(() => createStickyVisibility(setStickyPhase), []);
  useEffect(() => () => stickyVisibility.dispose(), [stickyVisibility]);
  useEffect(() => { if (stickyMoves > 0) stickyVisibility.poke(); }, [stickyVisibility, stickyMoves]);
  const stickyBlock = expanded || stickyPhase === "hidden" ? undefined : stickyPromptBlock(feed.window, feed.blocks, stickyDirection.current.up);
  const stickyItem = stickyBlock ? feed.context.state.byId.get(stickyBlock.itemId) : undefined;
  const stickyLine = stickyItem?.kind === "user" ? stickyPromptLine(feed.ink, stickyItem.text, shellWidth, stickyPhase === "fading") : undefined;
  const stickyKey = stickyLine !== undefined ? stickyBlock?.key : undefined;
  useEffect(() => {
    wiring.stickyPromptHitRegion = stickyKey === undefined ? undefined : { left: shellPadding, top: stickyTop, width: shellWidth, blockKey: stickyKey };
    return () => { wiring.stickyPromptHitRegion = undefined; };
  }, [wiring, stickyKey, shellPadding, stickyTop, shellWidth]);
  return stickyLine;
}

function useJumpToLatest(wiring: ClassicAppWiring, geometry: ChromeGeometry, feed: FeedSnapshot) {
  const { expanded, layout, shellWidth, shellPadding, stickyTop } = geometry;
  const jumpVisible = !expanded && !wiring.contextLimitEditingValue && feed.window.offset > 0 && layout.liveTail > 0;
  const jump = jumpVisible
    ? jumpToLatestOverlay({ ink: feed.ink, columns: shellWidth, row: feed.window.rows[layout.liveTail - 1]?.line ?? "" })
    : undefined;
  const jumpLeft = jump ? shellPadding + jump.left : undefined;
  const jumpWidth = jump?.width ?? 0;
  const jumpTop = stickyTop + layout.liveTail - 1;
  useEffect(() => {
    wiring.jumpToLatestHitRegion = jumpLeft === undefined ? undefined : { left: jumpLeft, top: jumpTop, width: jumpWidth };
    return () => { wiring.jumpToLatestHitRegion = undefined; };
  }, [wiring, jumpLeft, jumpTop, jumpWidth]);
  return jump;
}

function useFeedOverlays(wiring: ClassicAppWiring, geometry: ChromeGeometry, feed: FeedSnapshot) {
  const stickyLine = useStickyPrompt(wiring, geometry, feed);
  const jump = useJumpToLatest(wiring, geometry, feed);
  return { stickyLine, jump };
}

function useNotices(wiring: ClassicAppWiring, snapshot: ClassicAppSnapshot, geometry: ChromeGeometry, feed: FeedSnapshot) {
  const { panel, agents: { services } } = snapshot;
  const { expanded, expandedSize, layout, shellWidth, shellPadding, bodyTop, composerTop } = geometry;
  const toasts = toastLayout({
    ink: feed.ink, columns: shellWidth, allocatedRows: expanded ? 0 : layout.toast, toasts: snapshot.toasts,
    viewFull: services.overlay.canOpenPager() ? { chord: panel.kind === "none" } : undefined,
  });
  useEffect(() => {
    wiring.viewFullHitRegions = viewFullHitRegions({
      services, panels: wiring.panels, ink: feed.ink, panel, size: expandedSize,
      toasts: { buttons: toasts.buttons, left: shellPadding, top: bodyTop },
      goalStrip: !expanded && layout.goal > 0 ? { left: shellPadding, top: composerTop - 1 - layout.goal, width: shellWidth } : undefined,
    });
    return () => { wiring.viewFullHitRegions = []; };
  });
  return toasts;
}

function useAgentRail(wiring: ClassicAppWiring, snapshot: ClassicAppSnapshot, geometry: ChromeGeometry, feed: FeedSnapshot) {
  const { agents, columns, agentRun } = snapshot;
  const { services } = agents;
  const { expanded, layout, shellWidth, shellPadding, contentColumns, bodyTop } = geometry;
  const bodyRows = chromeBodyRows(layout);
  const { stdout } = useStdout();
  const railGraphics = useMemo(
    () => (services.capabilities.imagePlaceholders ? createRailGraphics(feed.ink.theme, (data) => stdout.write(data)) : undefined),
    [services.capabilities.imagePlaceholders, feed.ink.theme, stdout],
  );
  const rail = useMemo(
    () => (contentColumns < columns ? layoutAgentRail({ tabs: agents.tabs, height: bodyRows, unicode: feed.ink.unicode, start: agents.railStart, graphics: railGraphics }) : undefined),
    [agents.tabs, agents.railStart, bodyRows, contentColumns, columns, feed.ink.unicode, railGraphics],
  );
  const railLines = useMemo(() => rail && agentRailLines(feed.ink, rail.rows), [feed.ink, rail]);
  const agentLines = agentRun
    ? agentInfoLines({ ink: feed.ink, run: agentRun, expanded: agents.infoExpanded, columns: shellWidth, now: snapshot.now }).slice(0, layout.agentInfo)
    : [];
  const agentInfoTop = bodyTop + bodyRows - layout.goal - layout.agentInfo;
  useEffect(() => {
    wiring.agentRailHitRegion = expanded || !rail ? undefined : { left: contentColumns, top: bodyTop, rail };
    return () => { wiring.agentRailHitRegion = undefined; };
  }, [wiring, expanded, rail, contentColumns, bodyTop]);
  useEffect(() => {
    wiring.agentInfoHitRegion = expanded || layout.agentInfo === 0
      ? undefined
      : { left: shellPadding, top: agentInfoTop, width: shellWidth, height: layout.agentInfo };
    return () => { wiring.agentInfoHitRegion = undefined; };
  }, [wiring, expanded, layout.agentInfo, agentInfoTop, shellPadding, shellWidth]);
  return { railLines, agentLines };
}

function usePanelSlot(
  wiring: ClassicAppWiring, snapshot: ClassicAppSnapshot, geometry: ChromeGeometry, transcript: ReturnType<typeof useTranscript>,
): ReactNode {
  const { plan, panel, composer } = snapshot;
  const { expanded, expandedSize, layout, shellWidth, shellPadding, stickyTop, panelContext, completionOpen, find, findVisible } = geometry;
  const { feed, findActive, findMatches } = transcript;
  const panelLeft = expanded ? expandedSize.marginX : shellPadding;
  const panelTop = expanded ? expandedSize.marginTop : stickyTop + layout.liveTail + layout.plan;
  useEffect(() => {
    if (expanded || !layout.plan || !plan || !("findings" in plan)) return;
    const origin = panelBodyOrigin(shellWidth, layout.plan);
    const visible = visibleFindings(plan, panel.plan, shellWidth, panelBodyHeight(layout.plan));
    wiring.findingsHitRegion = {
      left: shellPadding + origin.left, top: panelTop - layout.plan + origin.top,
      columns: shellWidth, width: panelBodyWidth(shellWidth), height: panelBodyHeight(layout.plan), indices: visible.map(row => row.detail ? -1 : row.index),
    };
    return () => { wiring.findingsHitRegion = undefined; };
  }, [wiring, expanded, layout.plan, plan, panel.plan, shellWidth, shellPadding, panelTop]);
  const panelSelectionTarget = useMemo(
    () => ({ selection: wiring.panelSelection, left: panelLeft, top: panelTop }),
    [wiring, panelLeft, panelTop],
  );
  if (panelContext) return (
    <PanelSelectionContext.Provider value={panelSelectionTarget}>
      <PanelHost controller={wiring.panels} ink={feed.ink} columns={expanded ? expandedSize.width : shellWidth} rows={expanded ? expandedSize.height : layout.overlay} jobs={snapshot.jobs} now={snapshot.now} />
    </PanelSelectionContext.Provider>
  );
  if (completionOpen) return <CompletionPanel ink={feed.ink} menu={composer.menu} active={composer.active} columns={shellWidth} rows={layout.overlay} />;
  if (findVisible) return <FindBar ink={feed.ink} columns={shellWidth} rows={layout.overlay} find={find} matchCount={findMatches.length} activeIndex={findActive} />;
  return undefined;
}

export function ClassicApp(
  { wiring: providedWiring }: { readonly wiring?: ClassicAppWiring } = {},
): ReactNode {
  const provided = useServices();
  const wiring = useMemo(
    () => providedWiring ?? createClassicAppWiring({ services: provided, mouse: provided.capabilities.mouse }),
    [providedWiring, provided],
  );
  useEffect(() => {
    if (providedWiring) return;
    return () => wiring.dispose();
  }, [providedWiring, wiring]);
  const snapshot = useSyncExternalStore(wiring.subscribe, wiring.getSnapshot, wiring.getSnapshot);
  const { session, composer, panel, plan, columns, rows, agents: { services } } = snapshot;
  const standaloneLabel = providedWiring === undefined ? "clai classic · ctrl+C twice to exit" : undefined;
  const geometry = useChromeLayout(wiring, snapshot, standaloneLabel === undefined ? 0 : 1);
  const { expanded, expandedSize, shellWidth, shellPadding, layout } = geometry;
  const transcript = useTranscript(wiring, snapshot, geometry);
  const { feed, selectionDocument, selection, highlight } = transcript;
  const statusInput = statusView(wiring, snapshot, feed, geometry);
  const frameWithBlink = useComposerFrame(wiring, snapshot, geometry, transcript, statusInput);
  const { stickyLine, jump } = useFeedOverlays(wiring, geometry, feed);
  const toasts = useNotices(wiring, snapshot, geometry, feed);
  const { railLines, agentLines } = useAgentRail(wiring, snapshot, geometry, feed);
  const panelSlot = usePanelSlot(wiring, snapshot, geometry, transcript);

  if (expanded) return <Box width={columns} height={rows} paddingX={expandedSize.marginX} paddingTop={expandedSize.marginTop}>{panelSlot}</Box>;

  return <Box width={columns} paddingX={shellPadding} flexDirection="column">
    {standaloneLabel === undefined ? null : <Text wrap="truncate">{feed.ink.fg("muted", standaloneLabel)}</Text>}
    <Chrome layout={layout} columns={shellWidth} liveTail={<LiveTail window={feed.window} rows={layout.liveTail} columns={shellWidth} document={selectionDocument} selection={selection} ink={feed.ink} highlight={highlight} sticky={stickyLine} footer={jump?.line} />} rail={railLines ? <Box marginLeft={shellPadding} width={AGENT_RAIL_WIDTH} flexShrink={0}><BlockRows id="agent-rail" lines={railLines} /></Box> : undefined} slots={{
      plan: plan && snapshot.planVisible ? <PlanPanel session={session} ink={feed.ink} columns={shellWidth} rows={layout.plan} plan={plan} state={panel.plan} focused={services.focus.activeContext() === "plan"} /> : undefined,
      overlay: panelSlot,
      queue: snapshot.queueVisible
        ? <QueuePanel ink={feed.ink} columns={shellWidth} allocatedRows={layout.queue} queued={session.queued} selected={snapshot.queueSelected} />
        : <QueueHiddenStrip ink={feed.ink} columns={shellWidth} queued={session.queued.length} queueVisible={snapshot.queueVisible} />,
      responder: <ResponderStrip ink={feed.ink} columns={shellWidth} state={session.responder} />,
      agentInfo: <BlockRows id="agent-info" lines={agentLines} />,
      goal: <GoalStrip ink={feed.ink} columns={shellWidth} goal={session.goal} now={snapshot.now} running={session.running} />,
      toast: <ToastRow rows={toasts.rows} />,
      composer: <Box flexDirection="column" flexShrink={0} width={shellWidth}>
        <Box width={columns} marginLeft={-shellPadding}>
          <Composer ink={feed.ink} frame={frameWithBlink} state={composer.state} accentSpans={composer.mentionSpans} selection={composer.selection} onLayout={wiring.observeComposer} />
        </Box>
      </Box>,
      status: <Box width={columns} marginLeft={-shellPadding}><StatusBar {...statusInput} /></Box>,
    }} />
  </Box>;
}
