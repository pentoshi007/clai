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
  direct: "edited the shared tree · /subagents discard reverts it",
  failed: "integration failed · /subagents apply or discard",
};

const flat = (text: string): string => sanitizeDisplayText(text).replace(/\s+/g, " ").trim();

const count = (value: number, noun: string): string => `${value} ${noun}${value === 1 ? "" : "s"}`;

const paths = (label: string, values: readonly string[] | undefined): string | undefined =>
  values?.length ? `${label} ${values.join(", ")}` : undefined;

const sharedTree = (run: SubagentRun): boolean => run.workspace?.isolation === "shared";

const listed = (values: readonly string[] | undefined): string | undefined => values?.length ? values.join(", ") : undefined;

const projectPaths = (run: SubagentRun, values: readonly string[] | undefined): string | undefined =>
  values?.length ? displayScope(values, run.workspace?.source ?? run.cwd).join(", ") : undefined;

function integrationValue(run: SubagentRun): string | undefined {
  const { integration } = run;
  if (run.role || !integration) return undefined;
  const shared = sharedTree(run);
  return [
    shared && integration.status === "discarded" ? "changes reverted" : INTEGRATION_LABEL[integration.status],
    integration.files.length ? count(integration.files.length, "file") : undefined,
    shared ? undefined : paths("conflicts:", integration.conflicts), paths("markers in", integration.markers), integration.detail,
  ].filter(Boolean).join(" · ");
}

function limitsValue(run: SubagentRun): string | undefined {
  const limits = [run.maxToolCalls && count(run.maxToolCalls, "tool call"), run.maxRuntimeMs && `${run.maxRuntimeMs / 1000}s`].filter(Boolean);
  return limits.length ? `${limits.join(" or ")} per attempt` : undefined;
}

function workspaceValue({ workspace, cwd, role, targetDir }: SubagentRun): string {
  if (role) return targetDir ?? cwd;
  if (workspace?.isolation === "worktree") return `${workspace.checkout} (isolated worktree of ${workspace.source})`;
  return workspace ? `${workspace.source} (shared tree)` : cwd;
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
    ["Claims", projectPaths(run, run.claims)],
    ["Shared", projectPaths(run, run.sharedFiles)],
    ["Changes", integrationValue(run)],
    ["Kept", sharedTree(run) ? listed(run.integration?.conflicts) : undefined],
    ["Strays", listed(run.integration?.strays)],
    ["Error", run.error],
    ["Recovery", run.attempt > 1 && run.recovery ? RECOVERY_LABEL[run.recovery] : undefined],
  ];
  return rows.flatMap(([label, value]) => (value ? [{ label, value: flat(value) }] : []));
}

export const agentInfoTitle = (run: Pick<SubagentRun, "title">): string => flat(run.title);

export function agentInfoHeight(run: SubagentRun, expanded: boolean, now: number): number {
  return 1 + (expanded ? agentInfoRows(run, now).length : 0);
}
