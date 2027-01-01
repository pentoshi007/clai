import {
  actionFromUrl,
  engagementActionsForToolCall,
  evaluateEngagementAction,
  type EngagementAction,
  type EngagementPolicyEngine,
  type ReadyPolicyLease,
} from "../../safety/engagement-policy.js";
import { loadScopeForSession, scopeHasRules, scopeTargetStatus, type EngagementScope } from "../../store/scope.js";
import { DEFAULT_SHELL_TIMEOUT_MS } from "../../tools/shell/timeout.js";
import type { ToolCall, ToolResult } from "../../types.js";
import { outOfScopeToolMessage } from "../scope-context.js";

export interface EngagementGate {
  readonly engine: EngagementPolicyEngine;
  readonly scope: EngagementScope | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface EngagementClearance {
  readonly release: () => void;
  readonly note?: string;
}

export interface ChildEngagement {
  readonly sessionId: string;
  readonly engine: EngagementPolicyEngine;
  readonly signal: AbortSignal;
}

export const NO_ENGAGEMENT: EngagementClearance = { release: () => undefined };

const seconds = (ms: number): string => String(Math.max(0.1, Math.ceil(ms / 100) / 10));

function limitLabel(scope: EngagementScope | undefined): string {
  const rate = scope?.maxRate;
  const slots = scope?.maxConcurrency;
  if (rate !== undefined && slots !== undefined) return `engagement limits (${rate}/s, ${slots} at once)`;
  return rate === undefined ? `engagement concurrency limit (${slots} at once)` : `engagement rate limit (${rate}/s)`;
}

function toolTimeoutMs(call: ToolCall): number {
  const requested = call.args.timeoutMs ?? call.args.deadlineMs;
  return typeof requested === "number" && requested > 0 ? requested : DEFAULT_SHELL_TIMEOUT_MS;
}

function refuseOutsideScope(scope: EngagementScope | undefined, actions: readonly EngagementAction[]): void {
  for (const action of actions) {
    const decision = evaluateEngagementAction(scope, action);
    if (!decision.allowed) {
      throw new Error(outOfScopeToolMessage({ target: action.target, reason: decision.reason, allowed: scope?.authorizedTargets }));
    }
  }
}

function refuseImpossibleBatch(scope: EngagementScope | undefined, actions: readonly EngagementAction[]): void {
  const slots = scope?.maxConcurrency;
  if (slots === undefined) return;
  const leased = actions.filter((action) => !evaluateEngagementAction(scope, action).exempt).length;
  if (leased <= slots) return;
  throw new Error(`Not run: this command reaches ${leased} targets at once, but the ${limitLabel(scope)} allows fewer. Split it into smaller commands.`);
}

async function waitForLeases(gate: EngagementGate, actions: readonly EngagementAction[], timeoutMs: number): Promise<PromiseSettledResult<ReadyPolicyLease>[]> {
  const expiry = new AbortController();
  const timer = setTimeout(() => expiry.abort(), timeoutMs);
  const signal = gate.signal ? AbortSignal.any([gate.signal, expiry.signal]) : expiry.signal;
  try {
    return await Promise.allSettled(actions.map((action) => gate.engine.acquireReady(gate.scope, action, signal)));
  } finally {
    clearTimeout(timer);
  }
}

export async function clearEngagementActions(gate: EngagementGate, call: ToolCall, actions: readonly EngagementAction[]): Promise<EngagementClearance> {
  const { scope } = gate;
  refuseOutsideScope(scope, actions);
  refuseImpossibleBatch(scope, actions);
  const timeoutMs = toolTimeoutMs(call);
  const settled = await waitForLeases(gate, actions, timeoutMs);
  const leases = settled.flatMap((entry) => (entry.status === "fulfilled" ? [entry.value] : []));
  const release = (): void => { for (const lease of leases) lease.release(); };
  const refused = leases.find((lease) => !lease.decision.allowed)?.decision;
  if (refused || leases.length < actions.length) {
    release();
    gate.signal?.throwIfAborted();
    throw new Error(refused
      ? outOfScopeToolMessage({ target: refused.normalizedTarget, reason: refused.reason, allowed: scope?.authorizedTargets })
      : `Not run: the ${limitLabel(scope)} did not free within the tool timeout (${seconds(timeoutMs)} s).`);
  }
  const waitedMs = Math.max(0, ...leases.map((lease) => lease.waitedMs));
  return waitedMs > 0 ? { release, note: `Waited ${seconds(waitedMs)} s for the ${limitLabel(scope)}.` } : { release };
}

export function assertFetchTargetAllowed(scope: EngagementScope | undefined, target: string): void {
  if (scope?.configurationError) {
    throw new Error(outOfScopeToolMessage({ target, reason: "engagement scope configuration is invalid or unreadable" }));
  }
  if (scope && scopeTargetStatus(target, scope) === "excluded") {
    throw new Error(outOfScopeToolMessage({ target, reason: `target is explicitly excluded: ${target}`, allowed: scope.authorizedTargets }));
  }
}

function fetchTarget(call: ToolCall): string | undefined {
  const url = call.args.url;
  return typeof url === "string" && url ? actionFromUrl({ url }).target : undefined;
}

export async function checkChildEngagement(call: ToolCall, context: ChildEngagement): Promise<EngagementClearance> {
  const target = call.name === "web.fetch" ? fetchTarget(call) : undefined;
  const actions = call.name === "web.fetch" ? [] : engagementActionsForToolCall(call);
  if (!target && !actions.length) return NO_ENGAGEMENT;
  const scope = await loadScopeForSession(context.sessionId);
  if (!scope?.configurationError && !scopeHasRules(scope)) return NO_ENGAGEMENT;
  if (target) {
    assertFetchTargetAllowed(scope, target);
    return NO_ENGAGEMENT;
  }
  return clearEngagementActions({ engine: context.engine, scope, signal: context.signal }, call, actions);
}

export function withEngagementNote(result: ToolResult, clearance: EngagementClearance): ToolResult {
  return clearance.note ? { ...result, output: `${result.output}\n\n${clearance.note}` } : result;
}
