import { CancelCoordinator } from "../../app/controllers/cancel-coordinator.js";
import { isLiveSubagentRun } from "../../agent/subagents/attention.js";
import type { SubagentRun } from "../../agent/subagents/types.js";
import type { AppServices } from "../bootstrap/composition-root.js";
import type { AgentRailAction } from "./agent-rail.js";
import { subagentTone, type AgentTone } from "./agent-tone.js";
import type { SubagentFeeds } from "./subagent-feeds.js";
import { actionAvailable } from "../actions/action-router.js";
import { FindingsController } from "../controllers/findings-controller.js";
import { MAIN_AGENT_ID } from "./agent-id.js";
import { createSubagentSession } from "./subagent-session.js";

export interface AgentTab {
  readonly id: string;
  readonly label: string;
  readonly shortLabel: string;
  readonly tone: AgentTone;
  readonly active: boolean;
  readonly closable: boolean;
}

export interface AgentViewSnapshot {
  readonly id: string;
  readonly services: AppServices;
  readonly tabs: readonly AgentTab[];
  readonly infoExpanded: boolean;
  readonly railStart: number | undefined;
}

interface SubagentView {
  readonly services: AppServices;
  dispose(): void;
}

const STOPPED_NOTICE = "Agent stopped · Send it a message to continue";

const sameTab = (left: AgentTab, right: AgentTab | undefined): boolean =>
  right !== undefined && (Object.keys(left) as (keyof AgentTab)[]).every((key) => left[key] === right[key]);

export class AgentViews {
  private readonly listeners = new Set<() => void>();
  private readonly views = new Map<string, SubagentView>();
  private readonly drafts = new Map<string, string>();
  private readonly disposers: readonly (() => void)[];
  private open: readonly string[];
  private manager: AppServices["session"]["subagents"];
  private activeId = MAIN_AGENT_ID;
  private infoExpanded = false;
  private railStart: number | undefined;
  private snapshot: AgentViewSnapshot | undefined;

  constructor(private root: AppServices, readonly feeds: SubagentFeeds) {
    this.manager = root.session.subagents;
    this.open = this.manager.list().filter(isLiveSubagentRun).map((run) => run.id);
    this.disposers = [
      feeds.onStart((id) => this.reveal(id)),
      root.session.subscribe(() => this.refresh()),
      root.overlay.subscribe(() => {
        if (this.viewingSubagent && root.overlay.hasAgentPrompt()) this.activate(MAIN_AGENT_ID);
      }),
    ];
  }

  get main(): AppServices {
    return this.root;
  }

  adopt(services: AppServices): void {
    this.root = services;
    for (const id of [...this.views.keys()]) this.release(id);
    this.refresh();
  }

  getSnapshot = (): AgentViewSnapshot => this.snapshot ??= this.build();

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  get active(): AppServices {
    return this.getSnapshot().services;
  }

  get viewingSubagent(): boolean {
    return this.activeId !== MAIN_AGENT_ID;
  }

  activeRun(): SubagentRun | undefined {
    return this.viewingSubagent ? this.manager.get(this.activeId) : undefined;
  }

  label(id: string): string {
    return `sub-${this.ordinal(id)}`;
  }

  activate(id: string, railStart = id === this.activeId ? this.railStart : undefined): boolean {
    if (id !== MAIN_AGENT_ID) {
      if (this.root.overlay.hasAgentPrompt() || !this.manager.has(id)) return false;
      this.add(id);
    }
    this.activeId = id;
    this.railStart = railStart;
    this.refresh();
    return true;
  }

  close(id: string, railStart = id === this.activeId ? undefined : this.railStart): void {
    const index = this.open.indexOf(id);
    if (index < 0) return;
    this.open = this.open.filter((candidate) => candidate !== id);
    if (this.activeId === id) this.activeId = this.open[index] ?? this.open[index - 1] ?? MAIN_AGENT_ID;
    this.railStart = railStart;
    this.release(id);
    this.refresh();
  }

  cycle(delta: number): boolean {
    if (!this.open.length) return false;
    const order = [MAIN_AGENT_ID, ...this.open];
    return this.activate(order[(order.indexOf(this.activeId) + delta + order.length) % order.length]!);
  }

  toggleInfo(): void {
    this.infoExpanded = !this.infoExpanded;
    this.refresh();
  }

  perform(action: AgentRailAction): void {
    if (action.kind === "scroll") {
      this.railStart = action.start;
      this.refresh();
    } else if (action.kind === "close") this.close(action.id, action.start);
    else this.activate(action.id, action.start);
  }

  swapDraft(from: string, to: string, text: string): string {
    if (text) this.drafts.set(from, text);
    else this.drafts.delete(from);
    return this.drafts.get(to) ?? "";
  }

  private ordinal(id: string): number {
    return this.manager.list().findIndex((run) => run.id === id) + 1;
  }

  private reveal(id: string): void {
    this.add(id);
    this.refresh();
  }

  private add(id: string): void {
    if (!this.open.includes(id)) this.open = [...this.open, id];
  }

  private release(id: string): void {
    this.views.get(id)?.dispose();
    this.views.delete(id);
  }

  private view(id: string): AppServices | undefined {
    const existing = this.views.get(id);
    if (existing) return existing.services;
    const feed = this.feeds.get(id);
    if (!feed) return undefined;
    const { main } = this;
    const session = createSubagentSession(main.session, id, feed.spool, main.ports.jobs);
    const { transcript, dispose } = feed.transcript.fork();
    const cancel = new CancelCoordinator({
      session: { getState: () => session.getState(), abort: () => session.abort(), cancelAll: () => session.cancelAll() },
      sessionId: () => main.session.sessionId, jobs: main.ports.jobs, interruptible: main.interruptible, stoppedNotice: STOPPED_NOTICE,
    });
    const services: AppServices = { ...main, agents: this, session, transcript, cancel, plan: feed.plan };
    this.views.set(id, { services, dispose });
    return services;
  }

  private tabs(): readonly AgentTab[] {
    const main: AgentTab = {
      id: MAIN_AGENT_ID, label: "main", shortLabel: "m", closable: false,
      tone: this.main.session.getState().running ? "active" : "idle", active: !this.viewingSubagent,
    };
    const next = [main, ...this.open.map((id): AgentTab => ({
      id, label: this.label(id), shortLabel: String(this.ordinal(id)), closable: true,
      tone: subagentTone(this.manager.get(id)!), active: id === this.activeId,
    }))];
    const previous = this.snapshot?.tabs;
    return previous?.length === next.length && next.every((tab, index) => sameTab(tab, previous[index])) ? previous : next;
  }

  private build(): AgentViewSnapshot {
    const viewed = this.viewingSubagent ? this.view(this.activeId) : undefined;
    if (!viewed) this.activeId = MAIN_AGENT_ID;
    return { id: this.activeId, services: viewed ?? this.main, tabs: this.tabs(), infoExpanded: this.infoExpanded, railStart: this.railStart };
  }

  private sync(): void {
    const current = this.main.session.subagents;
    const replaced = current !== this.manager;
    this.manager = current;
    if (replaced) this.drafts.clear();
    const gone = this.open.filter((id) => replaced || !current.has(id));
    if (!gone.length) return;
    this.open = this.open.filter((id) => !gone.includes(id));
    if (gone.includes(this.activeId)) this.activeId = MAIN_AGENT_ID;
    for (const id of gone) this.release(id);
  }

  private refresh(): void {
    this.sync();
    const previous = this.snapshot;
    const next = this.build();
    if (previous && next.id === previous.id && next.services === previous.services && next.tabs === previous.tabs
      && next.infoExpanded === previous.infoExpanded && next.railStart === previous.railStart) return;
    this.snapshot = next;
    for (const listener of this.listeners) listener();
  }

  dispose(): void {
    for (const dispose of this.disposers) dispose();
    for (const id of [...this.views.keys()]) this.release(id);
    this.listeners.clear();
  }
}

const developerCommands = new Set(["ask", "agent", "plan", "view-plan", "implement", "discard"]);

export function attachAgentViews(base: Omit<AppServices, "agents" | "findings">, feeds: SubagentFeeds): AppServices {
  const findings = new FindingsController(base.session);
  const dispose = (): void => {
    findings.dispose();
    services.agents.dispose();
    base.dispose();
  };
  const services: AppServices = { ...base, findings, dispose, get agents() { return agents; } };
  const agents = new AgentViews(services, feeds);
  base.router.filterActions(action => actionAvailable(action, base.session.identity, agents.viewingSubagent));
  base.commands.register({ name: "findings", description: "show all session findings by category · ctrl+H" });
  base.commands.setHandler("findings", () => { void findings.refresh(true); });
  base.commands.filterCommands(name => {
    const hacker = base.session.identity === "hacker";
    if (name === "findings") return hacker && !agents.viewingSubagent;
    return !hacker || !developerCommands.has(name);
  });
  return services;
}
