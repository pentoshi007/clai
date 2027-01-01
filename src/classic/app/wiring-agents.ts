import { paneDocument } from "../../ui-core/controllers/findings-controller.js";
import { agentRailAction, agentRailWheel, type AgentRailAction } from "../../ui-core/agents/agent-rail.js";
import type { MouseEvent } from "../input/key-event.js";
import { cancelTranscriptPointer } from "./wiring-selection.js";
import type { WiringHost } from "./wiring-types.js";

interface SavedView {
  readonly liveOffset: number;
  readonly activeTurnId: string | undefined;
  readonly planVisible: boolean;
}

function attachView(host: WiringHost): () => void {
  const { session, transcript, plan } = host.services;
  const disposers = [
    session.subscribe(() => host.onSessionChange()),
    transcript.subscribe(() => host.onTranscriptChange()),
    plan.subscribe(() => host.onPlanChange()),
    host.services.findings.subscribe(show => {
      if (host.agents.viewingSubagent) return;
      if (show) host.planVisibleValue = true;
      host.onPlanChange();
    }),
  ];
  return () => { for (const dispose of disposers) dispose(); };
}

function saveView(host: WiringHost): SavedView {
  return { liveOffset: host.liveOffsetValue, activeTurnId: host.activeTurnId, planVisible: host.planVisibleValue };
}

function showView(host: WiringHost, from: string, to: string, saved: SavedView | undefined): void {
  const { services } = host;
  const state = services.session.getState();
  const transcript = services.transcript.getState();
  cancelTranscriptPointer(host);
  services.selection.clear();
  host.find.close();
  host.ladder.disarmEscape();
  host.composer.setText(host.agents.swapDraft(from, to, host.composer.expand(host.composer.getSnapshot().state.text)));
  host.bumpFeedGeneration();
  host.liveOffsetValue = saved?.liveOffset ?? 0;
  host.activeTurnId = saved?.activeTurnId;
  host.previousOrder = transcript.order;
  host.previousSessionId = state.sessionId;
  host.sessionStateValue = state;
  host.selectedFeedItemId = undefined;
  host.queueSelectedValue = 0;
  host.turnStartedAtValue = state.running ? transcript.activeTurnStartedAt ?? host.now() : undefined;
  host.planKnown = paneDocument(services) !== undefined;
  host.planVisibleValue = host.planKnown && saved?.planVisible === true;
  if (!host.planVisibleValue && services.focus.region() === "plan") services.focus.focusRegion("composer");
}

export function attachAgentViews(host: WiringHost): () => void {
  const saved = new Map<string, SavedView>();
  let viewed = host.agents.getSnapshot();
  let detach = attachView(host);
  const unsubscribe = host.agents.subscribe(() => {
    const next = host.agents.getSnapshot();
    if (next.services !== viewed.services) {
      saved.set(viewed.id, saveView(host));
      for (const id of saved.keys()) if (!next.tabs.some((tab) => tab.id === id)) saved.delete(id);
      detach();
      detach = attachView(host);
      showView(host, viewed.id, next.id, saved.get(next.id));
    }
    viewed = next;
    host.schedulePaint(true);
  });
  return () => {
    unsubscribe();
    detach();
  };
}

const isPress = (event: MouseEvent): boolean => event.button === "left" && !event.release && !event.drag && event.scroll === undefined;

function railAction({ agentRailHitRegion: region }: WiringHost, event: MouseEvent): AgentRailAction | undefined {
  if (!region) return undefined;
  const [row, column] = [event.y - region.top, event.x - region.left];
  if (event.scroll === undefined) return isPress(event) ? agentRailAction(region.rail, row, column) : undefined;
  return column >= 0 && region.rail.rows[row] ? agentRailWheel(region.rail, event.scroll) : undefined;
}

function handleFindingsMouse(host: WiringHost, event: MouseEvent): boolean {
  const region = host.findingsHitRegion;
  if (!region || event.x < region.left || event.x >= region.left + region.width) return false;
  const row = event.y - region.top;
  if (row < 0 || row >= region.height) return false;
  if (event.scroll) {
    host.panels.scrollFindings(region.columns, region.height, event.scroll === "up" ? -3 : 3);
    return true;
  }
  const index = region.indices[row];
  if (index === undefined || index < 0 || !isPress(event)) return false;
  host.services.focus.focusRegion("plan");
  host.panels.toggleFindingAt(index);
  return true;
}

export function handleAgentMouse(host: WiringHost, event: MouseEvent): boolean {
  if (host.panels.isOpen()) return false;
  const action = railAction(host, event);
  if (action) {
    host.agents.perform(action);
    return true;
  }
  if (handleFindingsMouse(host, event)) return true;
  if (!isPress(event)) return false;
  const info = host.agentInfoHitRegion;
  if (!info || event.y < info.top || event.y >= info.top + info.height || event.x < info.left || event.x >= info.left + info.width) return false;
  host.agents.toggleInfo();
  return true;
}
