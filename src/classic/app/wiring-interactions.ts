import { paneDocument } from "../../ui-core/controllers/findings-controller.js";
import { submitComposerPrompt } from "../../ui-core/composer/submit-composer-prompt.js";
import { notify } from "../../ui-core/notify.js";
import { backgroundShell } from "../../ui-core/actions/background-shell.js";
import { draftAfterDeletion } from "../../ui-core/input/draft-deletion.js";
import { contextLimitChipPressed, contextLimitInput } from "../chrome/context-limit-editor.js";
import { switchIdentity } from "../../ui-core/commands/identity-commands.js";
import type { Identity } from "../../identity.js";
import { planPagerContent } from "../../ui-core/rendering/plan-view.js";
import { openToolOutputPager } from "../../ui-core/rendering/open-tool-output.js";
import { hasAnimatedTools } from "../../ui-core/rendering/tool-status-ball.js";
import {
  itemSearchText,
  transcriptItems,
  type TranscriptItem,
} from "../../ui-core/state/transcript-types.js";
import { extractTranscriptSemanticDocument } from "../../ui-core/rendering/transcript-semantic.js";
import type { FeedSnapshot } from "./use-feed.js";
import type { MouseEvent } from "../input/key-event.js";
import { cancelTranscriptPointer, handleTranscriptMouse } from "./wiring-selection.js";
import { handleDisclosureMouse } from "./wiring-disclosure.js";
import { handleCodeCopyMouse } from "./wiring-code-copy.js";
import { cancelComposerPointer, handleComposerMouse } from "./wiring-composer-pointer.js";
import { handlePanelSelectionMouse } from "./wiring-panel-selection.js";
import { handleJumpToLatestMouse } from "./wiring-jump-to-latest.js";
import { handleAgentMouse } from "./wiring-agents.js";
import { handleStickyPromptMouse } from "./wiring-sticky-prompt.js";
import { pressViewFullButton } from "./view-full-buttons.js";
import type {
  AnimationDemand,
  IdentitySwitcherHitRegions,
  WiringHost,
} from "./wiring-types.js";
import { sessionSnapshot } from "./wiring-lifecycle.js";

export function observeFeed(host: WiringHost, feed: FeedSnapshot): void {
  const window = feed.window;
  if (
    feed.navigationVersion === host.feedNavigationVersion &&
    feed.generation === host.feedGenerationValue &&
    feed.requestedOffset === host.liveOffsetValue &&
    host.liveOffsetValue !== window.offset
  ) {
    host.liveOffsetValue = window.offset;
    host.schedulePaint();
  }
  host.maxLiveOffset = window.maxOffset;
  host.feedLayoutPending = window.layoutPending;
  host.feedViewportRows = window.viewportRows;
  host.feedBlocks = feed.blocks;
  host.scrollAboveValue = window.scrollAbove;
  host.scrollBelowValue = window.offset;
  host.selectedFeedItemId = window.lastItemId ?? feed.blocks.at(-1)?.itemId;
}

export function setComposerTextWidth(host: WiringHost, width: number): void {
  host.composer.setTextWidth(width);
}

export function startContextLimitEditing(host: WiringHost): void {
  if (host.contextLimitEditingValue) return;
  const limit = host.services.session.getState().contextUsage?.contextLimit ?? 0;
  host.contextLimitDraftValue = limit > 0 ? String(limit) : "";
  host.contextLimitEditingValue = true;
  host.services.focus.setInputCaptured(true);
  host.services.focus.focusRegion("composer");
  host.schedulePaint();
}

function finishContextLimitEditing(host: WiringHost): void {
  host.contextLimitEditingValue = false;
  host.contextLimitDraftValue = "";
  host.services.focus.setInputCaptured(false);
  host.services.focus.focusRegion("composer");
  host.schedulePaint();
}

export function handleContextLimitKey(
  host: WiringHost,
  key: import("../input/key-event.js").KeyEvent,
  chord: string,
): void {
  if (!host.contextLimitEditingValue) return;
  if (chord === "escape") {
    finishContextLimitEditing(host);
    return;
  }
  if (chord === "enter") {
    const parsed = contextLimitInput(host.contextLimitDraftValue);
    if (parsed === null) {
      notify(host.services, "context limit must be at least 20k (for example 253k)", {
        level: "warn",
        key: "context-limit",
      });
      return;
    }
    host.services.session.setContextLimitTokens(parsed);
    notify(
      host.services,
      parsed === undefined ? "context limit reset" : `context limit · ${host.contextLimitDraftValue.trim()}`,
      { key: "context-limit", level: "success", durationMs: 1600 },
    );
    finishContextLimitEditing(host);
    return;
  }
  const shortened = draftAfterDeletion(host.contextLimitDraftValue, chord === "delete" ? "backspace" : chord);
  if (shortened !== undefined) {
    host.contextLimitDraftValue = shortened;
    host.schedulePaint();
    return;
  }
  if (
    key.text.length > 0 &&
    !key.ctrl &&
    !key.alt &&
    !key.meta &&
    [...key.text].every((char) => char >= " " && char !== "\x7f")
  ) {
    host.contextLimitDraftValue += key.text;
    host.schedulePaint();
  }
}

export function handleContextLimitPaste(host: WiringHost, text: string): void {
  if (!host.contextLimitEditingValue || text.length === 0) return;
  host.contextLimitDraftValue += text.replace(/[\r\n]/g, "");
  host.schedulePaint();
}

export function toggleQueueVisible(host: WiringHost): void {
  host.queueVisibleValue = !host.queueVisibleValue;
  if (host.services.session.getState().queued.length === 0) {
    notify(host.services, host.queueVisibleValue ? "Queue shown" : "Queue hidden · ctrl+Z to show", { key: "queue-visibility", durationMs: 1400 });
  }
  host.schedulePaint(true);
}

export function setQueueSelected(host: WiringHost, index: number): void {
  const count = host.services.session.getState().queued.length;
  host.queueSelectedValue = count === 0 ? 0 : Math.max(0, Math.min(index, count - 1));
  host.schedulePaint();
}

export function moveQueueSelection(host: WiringHost, delta: number): void {
  const count = host.services.session.getState().queued.length;
  if (count === 0) return;
  const next = (host.queueSelectedValue + delta + count) % count;
  setQueueSelected(host, next);
}

function queueTarget(host: WiringHost): number | undefined {
  const count = host.services.session.getState().queued.length;
  if (count === 0) {
    notify(host.services, "no queued prompts", { level: "info" });
    return undefined;
  }
  return Math.max(0, Math.min(host.queueSelectedValue, count - 1));
}

export function sendQueuedNow(host: WiringHost): void {
  const index = queueTarget(host);
  if (index === undefined) return;
  host.services.session.sendQueuedNow(index);
  notify(host.services, "queued prompt promoted to next", { level: "success" });
  setQueueSelected(host, 0);
}

export function editQueued(host: WiringHost): void {
  const index = queueTarget(host);
  if (index === undefined) return;
  const text = host.services.session.takeQueued(index);
  if (text === undefined) return;
  host.composer.setText(text);
  notify(host.services, "queued prompt moved into the composer", { level: "info" });
  setQueueSelected(host, index);
}

export function removeQueued(host: WiringHost): void {
  const index = queueTarget(host);
  if (index === undefined) return;
  host.services.session.removeQueued(index);
  notify(host.services, "queued prompt dropped", { level: "info" });
  setQueueSelected(host, index);
}

export function handlePanelKey(
  host: WiringHost,
  text: string,
  chord: string,
  context: string,
): void {
  if (backgroundShell(host.services, chord)) return;
  if (context === "composer") {
    if (host.composer.handleChord(chord)) return;
    if (chord === "tab" && host.services.session.toggleFollowUpMode()) return;
  }
  if (context === "plan" && host.panels.handlePlanKey(chord, true)) return;
  host.panels.handleKey(chord, text);
}

export function cancelPointerGestures(host: WiringHost): void {
  cancelTranscriptPointer(host);
  cancelComposerPointer(host);
  host.panelSelection.finish();
}

export function editsDraft(host: WiringHost): boolean {
  const context = host.services.focus.activeContext();
  if (context === "composer") return host.contextLimitEditingValue || host.composer.text.length > 0;
  if (context !== "pager") return !["transcript", "plan", "jobs"].includes(context);
  return host.panels.getSnapshot().pager.finding;
}

function identitySwitcherPressed(
  regions: IdentitySwitcherHitRegions | undefined,
  event: MouseEvent,
): Identity | undefined {
  if (!regions) return undefined;
  if (contextLimitChipPressed(regions.developer, event)) return "developer";
  if (contextLimitChipPressed(regions.hacker, event)) return "hacker";
  return undefined;
}

export function handleMouse(host: WiringHost, event: MouseEvent): void {
  const transcriptOwnsGesture = host.selectionPointerCell && (event.drag || event.release);
  if (transcriptOwnsGesture) {
    handleTranscriptMouse(host, event);
    return;
  }
  if (host.panelSelection.dragging && handlePanelSelectionMouse(host, event)) return;
  if (host.composerPress && handleComposerMouse(host, event)) return;
  if (pressViewFullButton(host.viewFullHitRegions, event)) return;
  if (handleAgentMouse(host, event)) return;
  if (handleJumpToLatestMouse(host, event) || handleStickyPromptMouse(host, event) || handleDisclosureMouse(host, event) || handleCodeCopyMouse(host, event) || handleComposerMouse(host, event)) return;
  if (!host.panels.isOpen() && contextLimitChipPressed(host.contextLimitHitRegion, event)) {
    host.startContextLimitEditing();
    return;
  }
  if (!host.panels.isOpen()) {
    const clickedIdentity = identitySwitcherPressed(host.identitySwitcherHitRegions, event);
    if (clickedIdentity) {
      switchIdentity(host.services, clickedIdentity);
      return;
    }
  }
  if (handlePanelSelectionMouse(host, event)) return;
  handleTranscriptMouse(host, event);
}

export function submit(host: WiringHost, prompt: string): void {
  const trimmed = prompt.trim();
  if (!trimmed) return;
  if (host.services.commands.looksLikeCommand(trimmed)) {
    const invocation = host.services.commands.parse(trimmed, "composer");
    if (!invocation) {
      host.services.session.notice("warn", `unknown or ambiguous command: ${trimmed.split(/\s/)[0]}`);
      return;
    }
    void host.services.commands
      .dispatch(invocation)
      .then((handled) => {
        if (!handled) {
          host.services.session.notice("warn", `command unavailable: /${invocation.name}`);
        }
      })
      .catch((error: unknown) => {
        host.services.session.notice("warn", error instanceof Error ? error.message : String(error));
      });
    return;
  }
  void submitComposerPrompt(host.services, trimmed);
}

export function togglePlan(host: WiringHost): void {
  const hacker = host.services.session.identity === "hacker";
  if (!paneDocument(host.services)) {
    if (hacker) {
      void host.services.findings.refresh(true);
      return;
    }
    void host.openPlanDetail();
    return;
  }
  if (hacker && !host.planVisibleValue) void host.services.findings.refresh();
  setPlanVisible(host, !host.planVisibleValue);
}

export function setPlanVisible(host: WiringHost, visible: boolean): void {
  if (visible && host.services.overlay.isOpen()) {
    host.services.overlay.close();
  }
  const hasPlan = paneDocument(host.services) !== undefined;
  host.planVisibleValue = visible && hasPlan;
  if (hasPlan) host.planKnown = true;
  if (!host.planVisibleValue && host.services.focus.region() === "plan") {
    host.services.focus.focusRegion("transcript");
  }
  host.schedulePaint();
}

export async function openPlanDetail(host: WiringHost): Promise<void> {
  const hacker = host.services.session.identity === "hacker";
  if (host.agents.viewingSubagent && hacker) return;
  let plan = paneDocument(host.services);
  if (!plan) {
    plan = hacker
      ? await host.services.findings.refresh()
      : await host.services.plan.load(host.services.session.sessionId).catch(() => undefined);
  }
  if (!plan) {
    notify(host.services, hacker ? "No confirmed findings yet" : "No active plan", { key: "plan" });
    return;
  }
  const { title, body } = planPagerContent(plan, sessionSnapshot(host));
  host.services.overlay.openPager(title, body, undefined, undefined, "force");
  setPlanVisible(host, false);
}

export function openSearch(host: WiringHost): void {
  if (host.services.overlay.isOpen()) return;
  host.find.open();
}

export function closePanel(host: WiringHost): boolean {
  if (host.services.overlay.isOpen()) {
    host.services.overlay.close();
    return true;
  }
  return host.find.close();
}

export function toggleSelectedItem(host: WiringHost): void {
  const itemId = host.selectedFeedItemId;
  if (!itemId || itemId === "intro") return;
  host.revealItem(itemId);
}

export function toggleThinking(host: WiringHost): void {
  host.services.transcript.toggleThinkingGlobal();
  const state = host.services.transcript.getState();
  notify(
    host.services,
    state.expandThinkingGlobal ? "Thinking expanded · ctrl+T" : "Thinking collapsed · ctrl+T",
    { key: "thinking", durationMs: 1800 },
  );
  const latest = [...transcriptItems(state)].reverse().find((item) => item.kind === "thinking");
  if (!latest) return;
}

export async function toggleOutput(host: WiringHost): Promise<void> {
  const state = host.services.transcript.getState();
  const latest = [...transcriptItems(state)].reverse().find(
    (item) => item.kind === "tool" || item.kind === "compacted",
  );
  if (!latest) {
    const inv = host.services.commands.parse("/output", "composer");
    if (inv) void host.services.commands.dispatch(inv);
    else
      notify(host.services, "No output to expand · ctrl+O", {
        key: "output",
        durationMs: 1800,
      });
    return;
  }
  host.services.transcript.setOutputGlobal(!state.expandOutputGlobal);
  const expanded = host.services.transcript.getState().expandOutputGlobal;
  notify(host.services, expanded ? "Output expanded · ctrl+O" : "Output collapsed · ctrl+O", {
    key: "output",
    durationMs: 1800,
  });
}

export function revealItem(host: WiringHost, itemId: string): void {
  if (itemId === "intro") return;
  const item = host.services.transcript.getState().byId.get(itemId);
  if (!item) return;
  if (item.kind === "user") {
    host.services.transcript.toggleItemOverride(itemId, false);
    return;
  }
  if (item.kind === "thinking" || item.kind === "tool" || item.kind === "compacted") {
    const fallback = item.kind === "thinking" ? host.services.transcript.getState().expandThinkingGlobal : host.services.transcript.getState().expandOutputGlobal;
    host.services.transcript.toggleItemOverride(itemId, fallback);
    return;
  }
  host.services.overlay.openPager(
    host.itemTitle(item),
    item.kind === "notice" ? item.fullText ?? item.text : itemSearchText(item),
    undefined,
    undefined,
    item.kind === "assistant" ? "auto" : "plain",
  );
}

export function itemTitle(item: TranscriptItem): string {
  switch (item.kind) {
    case "user":
      return "Prompt";
    case "assistant":
      return "Response";
    case "thinking":
      return "Thinking";
    case "tool":
      return `${item.name} · output`;
    case "compacted":
      return "Compacted context";
    case "notice": return item.tone === "goal" ? "Goal" : item.tone === "turn-end" ? "Turn ended" : "Notice";
    case "turn-summary": return "Turn summary";
  }
}

export function updateTranscriptDocument(host: WiringHost): void {
  const state = host.services.transcript.getState();
  host.services.selection.setDocument(
    "transcript",
    extractTranscriptSemanticDocument(state, {
      thinking: "all",
      toolOutput: (item) => host.services.session.spool.tail(item.toolCallId),
    }),
  );
}

export function selectAllTranscript(host: WiringHost): void {
  host.updateTranscriptDocument();
  if (!host.services.selection.selectAll("transcript")) {
    notify(host.services, "Transcript is empty", { key: "selection" });
  }
}


export async function copyTranscript(host: WiringHost): Promise<void> {
  if (!host.services.selection.hasSelection()) {
    host.updateTranscriptDocument();
    host.services.selection.selectAll("transcript");
  }
  const result = await host.services.selection.copy();
  if (result.status === "copied") {
    notify(host.services, "Copied transcript", { level: "success", key: "copy" });
  } else if (result.status === "empty") {
    notify(host.services, "Nothing to copy", { key: "copy" });
  } else {
    notify(host.services, "Copy failed", { level: "warn", key: "copy" });
  }
}

export function bumpFeedGeneration(host: WiringHost): void {
  host.wheel.stop();
  host.feedGenerationValue += 1;
  host.activeTurnId = undefined;
  host.liveOffsetValue = 0;
  host.feedNavigationVersion += 1;
  host.maxLiveOffset = 0;
  host.feedLayoutPending = false;
  host.feedNowValue = host.now();
}

export function disarmEscapeIfIdle(host: WiringHost): void {
  host.sessionStateValue = undefined;
  const busy = host.services.cancel.hasForegroundWork();
  if (!busy) host.ladder.disarmEscape();
}

export function needsCadence(host: WiringHost): boolean {
  const state = sessionSnapshot(host);
  return (
    state.running ||
    state.compacting ||
    state.goal?.status === "active" ||
    host.panels.getSnapshot().kind === "jobs" ||
    host.services.ports.jobs.running(state.sessionId).length > 0
  );
}

export const CARET_BLINK_IDLE_MS = 10_000;

export function animationDemand(host: WiringHost): AnimationDemand {
  const state = sessionSnapshot(host);
  const now = host.now();
  if (state.running || state.compacting || hasAnimatedTools(host.services.transcript.getState()) || host.services.toast.getToasts().length > 0) {
    host.caretAwakeAt = now;
    return "frames";
  }
  if (host.services.focus.activeContext() !== "composer") return "none";
  return now - host.caretAwakeAt < CARET_BLINK_IDLE_MS ? "caret" : "none";
}
