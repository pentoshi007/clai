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
import { planBodyRowsWanted } from "../panels/plan-panel.js";
import { completionOverlayRows } from "../panels/completion-rows.js";
import { overlaySize } from "../../ui-core/layout/overlay-size.js";
import { footerShowsLocation } from "../../ui-core/layout/compute-layout.js";
import { createClassicAppWiring, overlayDemandContext, type ClassicAppWiring } from "./app-wiring.js";
import { introInputFor, useFeed } from "./use-feed.js";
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
  const find = useSyncExternalStore(wiring.find.subscribe, wiring.find.getSnapshot, wiring.find.getSnapshot);
  const { session, composer, panel, plan, columns, rows, agents, agentRun } = snapshot;
  const { services } = agents;
  const contentColumns = columns - agentRailWidth(agents.tabs, columns);
  const expanded = panel.kind === "picker" || panel.kind === "pager";
  const expandedSize = overlaySize(columns, rows);
  const shellPadding = horizontalPadding(contentColumns);
  const shellWidth = innerShellWidth(contentColumns);
  const completionOpen = panel.kind === "none" && composer.menu.kind !== "none";
  const panelContext = overlayDemandContext(panel);
  const findVisible = !panelContext && !completionOpen && find.open;
  const overlay = panelContext
    ? { kind: panelContext, rowsWanted: wiring.panels.rowsWanted() }
    : completionOpen
      ? { kind: "picker" as const, rowsWanted: completionOverlayRows(rows) }
      : findVisible
        ? { kind: "transcript-search" as const, rowsWanted: FIND_BAR_ROWS, minRows: FIND_BAR_ROWS }
        : undefined;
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
    planRowsWanted: plan ? planBodyRowsWanted(plan, shellWidth) : 0,
    overlay,
  };
  const layout = allocateChrome(demand);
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
  const standaloneLabel = providedWiring === undefined ? "clai classic · ctrl+C twice to exit" : undefined;
  const phase = wiring.contextLimitEditingValue ? "suspended" : session.running ? "running" : "idle";
  const metaLabel = formatComposerMeta(
    session.provider ?? cfg.defaultProvider,
    session.model ?? cfg.defaultModel,
    cfg.permissions,
    composerEffortLabel(
      session.provider ?? cfg.defaultProvider,
      session.model ?? cfg.defaultModel,
      session.thinking,
    ),
  );
  const statusInput: StatusViewInput = {
    ink: feed.ink,
    // Full terminal width, like the composer above it and the OpenTUI status line.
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
  const switcherColumns = expanded ? undefined : identitySwitcherHitColumns(statusInput);
  const identitySwitchHint = switcherColumns === undefined
    ? undefined
    : identitySwitchHintLabel(session.identity, { kittyKeyboard: services.capabilities.kittyKeyboard });
  const frame = useMemo(
    () => composerFrame({ columns, allocatedRows: layout.composer, text: composer.state.text, mode: session.mode, followUpMode: session.followUpMode, phase, unicode: feed.ink.unicode, metaLabel, themeHint: services.capabilities.themeHint, identity: session.identity, identitySwitchHint, subagent: agentRun !== undefined }),
    [columns, layout.composer, composer.state.text, session.mode, session.followUpMode, phase, feed.ink.unicode, metaLabel, services.capabilities.themeHint, session.identity, identitySwitchHint, agentRun !== undefined],
  );
  const blinkOn = Math.floor(snapshot.animationTick / 2) % 2 === 0;
  const frameWithBlink = useMemo(() => ({ ...frame, showCaret: frame.showCaret && blinkOn }), [frame, blinkOn]);
  const chipColumns = expanded ? undefined : contextLimitChipColumns(statusInput);
  const chipLeft = chipColumns?.left;
  const chipWidth = chipColumns?.width ?? 0;
  const statusTop = (standaloneLabel === undefined ? 0 : 1) + layout.total - layout.status;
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

  useEffect(() => wiring.observeFeed(feed, selectionDocument), [wiring, feed, selectionDocument]);
  useEffect(
    () => wiring.setTranscriptSelectionGeometry({
      left: shellPadding,
      top: (standaloneLabel === undefined ? 0 : 1) + layout.toast,
    }),
    [wiring, shellPadding, standaloneLabel, layout.toast],
  );
  useEffect(() => wiring.setComposerTextWidth(frame.textWidth), [wiring, frame.textWidth]);
  const composerTop = statusTop - layout.composer + 1;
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
  const stickyTop = (standaloneLabel === undefined ? 0 : 1) + layout.toast;
  const stickyKey = stickyLine !== undefined ? stickyBlock?.key : undefined;
  useEffect(() => {
    wiring.stickyPromptHitRegion = stickyKey === undefined ? undefined : { left: shellPadding, top: stickyTop, width: shellWidth, blockKey: stickyKey };
    return () => { wiring.stickyPromptHitRegion = undefined; };
  }, [wiring, stickyKey, shellPadding, stickyTop, shellWidth]);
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
  const toasts = toastLayout({
    ink: feed.ink, columns: shellWidth, allocatedRows: expanded ? 0 : layout.toast, toasts: snapshot.toasts,
    viewFull: services.overlay.canOpenPager() ? { chord: panel.kind === "none" } : undefined,
  });
  useEffect(() => {
    wiring.viewFullHitRegions = viewFullHitRegions({
      services, panels: wiring.panels, ink: feed.ink, panel, size: expandedSize,
      toasts: { buttons: toasts.buttons, left: shellPadding, top: standaloneLabel === undefined ? 0 : 1 },
      goalStrip: !expanded && layout.goal > 0 ? { left: shellPadding, top: composerTop - 1 - layout.goal, width: shellWidth } : undefined,
    });
    return () => { wiring.viewFullHitRegions = []; };
  });
  useEffect(() => {
    wiring.composerPointerGeometry = expanded ? undefined : { left: COMPOSER_TEXT_LEFT, top: composerTop };
    return () => { wiring.composerPointerGeometry = undefined; };
  }, [wiring, expanded, composerTop]);
  const bodyTop = standaloneLabel === undefined ? 0 : 1;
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

  const panelLeft = expanded ? expandedSize.marginX : shellPadding;
  const panelTop = expanded ? expandedSize.marginTop : stickyTop + layout.liveTail + layout.plan;
  const panelSelectionTarget = useMemo(
    () => ({ selection: wiring.panelSelection, left: panelLeft, top: panelTop }),
    [wiring, panelLeft, panelTop],
  );
  const panelSlot = panelContext ? (
    <PanelSelectionContext.Provider value={panelSelectionTarget}>
      <PanelHost controller={wiring.panels} ink={feed.ink} columns={expanded ? expandedSize.width : shellWidth} rows={expanded ? expandedSize.height : layout.overlay} jobs={snapshot.jobs} now={snapshot.now} />
    </PanelSelectionContext.Provider>
  ) : completionOpen ? (
    <CompletionPanel ink={feed.ink} menu={composer.menu} active={composer.active} columns={shellWidth} rows={layout.overlay} />
  ) : findVisible ? (
    <FindBar ink={feed.ink} columns={shellWidth} rows={layout.overlay} find={find} matchCount={findMatches.length} activeIndex={findActive} />
  ) : undefined;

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
