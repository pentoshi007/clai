import type { OutputSpool } from "../../app/events/event-buffer.js";
import { asSessionId } from "../../app/events/app-event.js";
import type { SessionController, SessionState } from "../../app/controllers/session-controller.js";
import { IDLE_RESPONDER_STATE, type ResponderRuntimeState } from "../../app/controllers/session-responder.js";
import type { JobsPort } from "../../app/ports/jobs-port.js";
import { isLiveSubagentRun } from "../../agent/subagents/attention.js";
import { subagentContextLimit } from "../../agent/subagents/context-limit.js";
import type { SubagentModelRoute } from "../../agent/subagents/model-chain.js";
import { resolveSubagentThinking } from "../../agent/subagents/reasoning.js";
import { subagentSessionId, type SubagentMessage, type SubagentRun } from "../../agent/subagents/types.js";
import { prefetchProviderCatalog } from "../../llm/catalog-prefetch.js";
import { publishRouteReasoningVocabulary } from "../../llm/route-vocabulary.js";
import { formatContextChip } from "../../llm/token-usage.js";
import { getProviderModel } from "../../store/config.js";
import type { ProviderId, ReasoningPreference } from "../../types.js";
import type { SubagentStopOutcome } from "../../agent/subagents/manager.js";
import { SUBAGENT_STOP_NOTICE } from "./subagent-stop-notice.js";

const subagentSessions = new WeakSet<SessionController>();

export const isSubagentSession = (session: SessionController): boolean => subagentSessions.has(session);

export function subagentRoute(run: SubagentRun): SubagentModelRoute {
  return {
    provider: run.activeProvider ?? run.chosenRoute?.provider ?? run.provider,
    model: run.activeModel ?? run.chosenRoute?.model ?? run.model,
  };
}

function subagentResponderState(sessionId: string, jobs: JobsPort | undefined, live: boolean): ResponderRuntimeState {
  if (!jobs) return IDLE_RESPONDER_STATE;
  const running = jobs.running(sessionId).filter((job) => job.responder).length;
  const notifications = jobs.pendingNotifications(sessionId).filter((notification) => notification.responder);
  if (!running && !notifications.length) return IDLE_RESPONDER_STATE;
  const ready = notifications.filter((n) => !n.archivedAt && !n.deliveredAt && !n.readAt && !n.analyzedAt).length;
  const delivered = notifications.filter((n) => !n.archivedAt && n.deliveredAt && !n.readAt && !n.analyzedAt).length;
  const archived = notifications.filter((n) => Boolean(n.archivedAt)).length;
  const failed = notifications.filter((n) => n.status !== "exited").length;
  const mode = !live && !running ? "off" : running > 0 || ready > 0 || delivered > 0 ? "listening" : "idle";
  return { mode, running, ready, delivered, archived, failed };
}

function subagentState(base: SessionState, run: SubagentRun, queued: readonly string[], generation: SessionState["generation"], jobs?: JobsPort): SessionState {
  const { provider, model } = subagentRoute(run);
  const live = isLiveSubagentRun(run);
  const sessionId = subagentSessionId(run);
  const contextUsage = {
    contextTokens: run.contextTokens ?? 0,
    contextLimit: subagentContextLimit(provider, model, run.contextLimitTokens),
    lastCompletionTokens: 0, sessionPromptTokens: 0, sessionCompletionTokens: 0, exact: false,
  };
  return {
    ...base, provider, model, contextUsage, queued,
    sessionId: asSessionId(sessionId),
    title: run.title,
    running: live,
    compacting: false,
    followUpMode: undefined,
    thinking: resolveSubagentThinking({
      provider,
      model,
      mainProvider: base.provider,
      mainModel: base.model,
      mainThinking: base.thinking,
      chosenThinking: run.chosenThinking,
    }),
    responder: subagentResponderState(sessionId, jobs, live),
    subagents: { ...base.subagents, running: 0, settled: 0, total: 0, pendingDelivery: 0, implementing: 0, awaitingIntegration: 0 },
    contextSnapshot: undefined,
    contextLimit: undefined,
    contextChip: formatContextChip(contextUsage),
    generation,
    goal: undefined,
  };
}

function noticeIntegrating(base: SessionController, outcome: SubagentStopOutcome): void {
  if (outcome !== "integrating") return;
  const notice = SUBAGENT_STOP_NOTICE.integrating;
  base.notice(notice.level, notice.text);
}

export function createSubagentSession(base: SessionController, id: string, spool: OutputSpool, jobs?: JobsPort): SessionController {
  const run = (): SubagentRun | undefined => base.subagents.get(id);
  const queue = new WeakMap<readonly SubagentMessage[], readonly string[]>();
  const queued = (inbox: readonly SubagentMessage[] = []): readonly string[] => {
    const texts = queue.get(inbox) ?? inbox.map((message) => message.text);
    queue.set(inbox, texts);
    return texts;
  };
  const attempt = (action: () => void): void => {
    try {
      action();
    } catch (error) {
      base.notice("warn", error instanceof Error ? error.message : String(error));
    }
  };
  const send = (text: string): void => attempt(() => base.messageSubagent(id, text));
  const withdraw = (index: number): string | undefined => {
    const message = run()?.inbox?.[index];
    return message && base.subagents.withdraw(id, message.id)?.text;
  };
  const chooseRoute = (change: Partial<SubagentModelRoute>): void => attempt(() => {
    const current = run();
    if (!current) return;
    const route = { ...subagentRoute(current), ...change };
    void prefetchProviderCatalog(route.provider).catch(() => undefined);
    publishRouteReasoningVocabulary(route.provider, route.model);
    base.subagents.chooseRoute(id, route);
  });
  const overrides: Partial<Record<keyof SessionController, unknown>> = {
    spool,
    getState: () => {
      const current = run();
      const state = base.getState();
      if (!current) return { ...state, generation: undefined };
      return subagentState(state, current, queued(current.inbox), base.subagents.generationFor(id), jobs);
    },
    setProvider: (provider: ProviderId | undefined) => { if (provider) chooseRoute({ provider, model: getProviderModel(provider) }); },
    setModel: (model: string | undefined) => { if (model) chooseRoute({ model }); },
    setSessionThinking: ({ enabled, effort }: ReasoningPreference) => {
      attempt(() => { base.subagents.chooseThinking(id, { enabled, effort }); });
      return false;
    },
    submit: async (text: string) => send(text),
    enqueue: send,
    abort: () => attempt(() => noticeIntegrating(base, base.stopSubagent(id))),
    takeQueued: withdraw,
    removeQueued: withdraw,
    sendQueuedNow: () => base.notice("info", "The agent reads waiting messages at its next step"),
    toggleFollowUpMode: () => false,
    setContextLimitTokens: (limit: number | undefined) => attempt(() => { base.subagents.setContextLimit(id, limit); }),
  };
  const sessionId = asSessionId(subagentSessionId({ parentSessionId: base.subagents.parentSessionId, id }));
  const methods = new Map<PropertyKey, unknown>();
  const session = new Proxy(base, {
    get(target, key) {
      if (key === "sessionId") return sessionId;
      if (Object.hasOwn(overrides, key)) return overrides[key as keyof SessionController];
      const value: unknown = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      if (!methods.has(key)) methods.set(key, value.bind(target));
      return methods.get(key);
    },
  });
  subagentSessions.add(session);
  return session;
}
