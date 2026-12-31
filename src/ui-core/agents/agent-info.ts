import { pauseDescription } from "../../agent/subagents/handoff.js";
import { displayScope } from "../../agent/subagents/scope.js";
import { HACKER_ROLE_LABELS, type TargetScopeClaim } from "../../agent/subagents/hacker-types.js";
import type { SubagentIntegration, SubagentRun } from "../../agent/subagents/types.js";
import { subagentDurationLabel } from "../rendering/duration.js";
import { sanitizeDisplayText } from "../rendering/sanitize-display.js";
import { subagentRoute } from "./subagent-session.js";

export interface AgentInfoRow {
  readonly label: string;
  readonly value: string;
}

export const AGENT_INFO_LABEL_WIDTH = 11;

const RECOVERY_LABEL = {
  exact: "saved conversation checkpoint",
  history: "retained evidence; exact checkpoint unavailable",
  fresh: "fresh investigation",
} as const;

const INTEGRATION_LABEL: Readonly<Record<SubagentIntegration["status"], string>> = {
  applied: "merged into the main workspace",
  held: "changes held · /subagents apply or discard",
  conflict: "conflicts · /subagents apply or discard",
  discarded: "changes discarded",
  none: "no file changes",
  direct: "edited the main workspace in place",
  failed: "integration failed · /subagents apply or discard",
};

const flat = (text: string): string => sanitizeDisplayText(text).replace(/\s+/g, " ").trim();

const count = (value: number, noun: string): string => `${value} ${noun}${value === 1 ? "" : "s"}`;

const paths = (label: string, values: readonly string[] | undefined): string | undefined =>
  values?.length ? `${label} ${values.join(", ")}` : undefined;

function integrationValue({ integration, role }: SubagentRun): string | undefined {
  if (role) return undefined;
  return integration && [
    INTEGRATION_LABEL[integration.status],
    integration.files.length ? count(integration.files.length, "file") : undefined,
    paths("conflicts:", integration.conflicts), paths("markers in", integration.markers), integration.detail,
  ].filter(Boolean).join(" · ");
}

function limitsValue(run: SubagentRun): string | undefined {
  const limits = [run.maxToolCalls && count(run.maxToolCalls, "tool call"), run.maxRuntimeMs && `${run.maxRuntimeMs / 1000}s`].filter(Boolean);
  return limits.length ? `${limits.join(" or ")} per attempt` : undefined;
}

function workspaceValue({ workspace, cwd, role, targetDir }: SubagentRun): string {
  if (role) return targetDir ?? cwd;
  return workspace?.isolation === "worktree" ? `${workspace.checkout} (isolated worktree of ${workspace.source})` : cwd;
}

function targetScopeValue(scope: TargetScopeClaim | undefined): string | undefined {
  if (!scope) return undefined;
  const parts = [
    scope.surfaceIds.length ? `surfaces ${scope.surfaceIds.join(", ")}` : undefined,
    scope.hosts.length ? `hosts ${scope.hosts.join(", ")}` : undefined,
    scope.vulnFamilies.length ? `families ${scope.vulnFamilies.join(", ")}` : undefined,
    scope.leaseMode,
    scope.requiresBrowser ? "browser" : undefined,
    scope.requiresOtpMail ? "otp mail" : undefined,
  ].filter(Boolean);
  return parts.join(" · ");
}

function reviewValue(run: SubagentRun): string | undefined {
  if (!run.role) return undefined;
  const parts = [run.reviewState, run.reviewPriority !== undefined ? `priority ${run.reviewPriority}` : undefined, run.lintRetries ? `lint retries ${run.lintRetries}` : undefined].filter(Boolean);
  return parts.length ? parts.join(" · ") : undefined;
}

function hackerRoleRow(run: SubagentRun): string | undefined {
  return run.role ? `${HACKER_ROLE_LABELS[run.role]} · ${run.role}` : undefined;
}

function hackerScopeValue(run: SubagentRun): string | undefined {
  return run.role ? targetScopeValue(run.targetScope) : run.scope?.length ? displayScope(run.scope, run.workspace?.source ?? run.cwd).join(", ") : undefined;
}

export function agentInfoRows(run: SubagentRun, now: number): readonly AgentInfoRow[] {
  const { provider, model } = subagentRoute(run);
  const rows: readonly (readonly [string, string | undefined])[] = [
    ["Status", [run.status, `attempt ${run.attempt}`, run.role ? HACKER_ROLE_LABELS[run.role] : run.mode ?? "research", subagentDurationLabel(run, now)].filter(Boolean).join(" · ")],
    ["Agent", run.id],
    ["Model", `${provider}/${model}`],
    ["Role", hackerRoleRow(run)],
    ["Workspace", workspaceValue(run)],
    ["Scope", hackerScopeValue(run)],
    ["Review", reviewValue(run)],
    ["Limits", limitsValue(run)],
    ["Paused", run.status === "paused" && run.pause ? pauseDescription(run.pause) : undefined],
    ["Changes", integrationValue(run)],
    ["Error", run.error],
    ["Recovery", run.attempt > 1 && run.recovery ? RECOVERY_LABEL[run.recovery] : undefined],
  ];
  return rows.flatMap(([label, value]) => (value ? [{ label, value: flat(value) }] : []));
}

export const agentInfoTitle = (run: Pick<SubagentRun, "title">): string => flat(run.title);

export function agentInfoHeight(run: SubagentRun, expanded: boolean, now: number): number {
  return 1 + (expanded ? agentInfoRows(run, now).length : 0);
}
