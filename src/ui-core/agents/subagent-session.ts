import type { OutputSpool } from "../../app/events/event-buffer.js";
import { asSessionId } from "../../app/events/app-event.js";
import type { SessionController, SessionState } from "../../app/controllers/session-controller.js";
import { IDLE_RESPONDER_STATE } from "../../app/controllers/session-responder.js";
import { isLiveSubagentRun } from "../../agent/subagents/attention.js";
import { subagentContextLimit } from "../../agent/subagents/context-limit.js";
import type { SubagentModelRoute } from "../../agent/subagents/model-chain.js";
import { subagentReasoning } from "../../agent/subagents/reasoning.js";
import { subagentSessionId, type SubagentMessage, type SubagentRun } from "../../agent/subagents/types.js";
import { prefetchProviderCatalog } from "../../llm/catalog-prefetch.js";
import { publishRouteReasoningVocabulary } from "../../llm/route-vocabulary.js";
import { formatContextChip } from "../../llm/token-usage.js";
import { getProviderModel } from "../../store/config.js";
import type { ProviderId, ReasoningPreference } from "../../types.js";

const subagentSessions = new WeakSet<SessionController>();

export const isSubagentSession = (session: SessionController): boolean => subagentSessions.has(session);

export function subagentRoute(run: SubagentRun): SubagentModelRoute {
  return {
    provider: run.activeProvider ?? run.chosenRoute?.provider ?? run.provider,
    model: run.activeModel ?? run.chosenRoute?.model ?? run.model,
  };
}

function subagentState(base: SessionState, run: SubagentRun, queued: readonly string[]): SessionState {
  const { provider, model } = subagentRoute(run);
  const contextUsage = {
    contextTokens: run.contextTokens ?? 0,
    contextLimit: subagentContextLimit(provider, model, run.contextLimitTokens),
    lastCompletionTokens: 0, sessionPromptTokens: 0, sessionCompletionTokens: 0, exact: false,
  };
  return {
    ...base, provider, model, contextUsage, queued,
    sessionId: asSessionId(subagentSessionId(run)),
    title: run.title,
    running: isLiveSubagentRun(run),
    compacting: false,
    followUpMode: undefined,
    thinking: run.chosenThinking ?? subagentReasoning(run.mode ?? "research")(provider, model),
    responder: IDLE_RESPONDER_STATE,
    subagents: { ...base.subagents, running: 0, settled: 0, total: 0, pendingDelivery: 0, implementing: 0, awaitingIntegration: 0 },
    contextSnapshot: undefined,
    contextLimit: undefined,
    contextChip: formatContextChip(contextUsage),
    generation: undefined,
    goal: undefined,
  };
}

export function createSubagentSession(base: SessionController, id: string, spool: OutputSpool): SessionController {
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
      return current ? subagentState(base.getState(), current, queued(current.inbox)) : base.getState();
    },
    setProvider: (provider: ProviderId | undefined) => { if (provider) chooseRoute({ provider, model: getProviderModel(provider) }); },
    setModel: (model: string | undefined) => { if (model) chooseRoute({ model }); },
    setSessionThinking: ({ enabled, effort }: ReasoningPreference) => {
      attempt(() => { base.subagents.chooseThinking(id, { enabled, effort }); });
      return false;
    },
    submit: async (text: string) => send(text),
    enqueue: send,
    abort: () => attempt(() => base.stopSubagent(id)),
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
