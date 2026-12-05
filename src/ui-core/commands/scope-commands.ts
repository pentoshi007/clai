import { parseArgs } from "node:util";
import type { CommandInvocation } from "../../app/commands/command.js";
import { permissionShellSyntax } from "../../safety/shell-permission-words.js";
import {
  addSessionScopeRules,
  clearSessionScope,
  getSessionScopeStatus,
  isScopeActive,
  releaseSessionScope,
  replaceSessionScopeRules,
  saveSessionScope,
  type EngagementScope,
  type ScopeTargetLists,
} from "../../store/scope.js";
import type { AppServices } from "../bootstrap/composition-root.js";

const editorCommands = new Set(["", "edit", "ui", "show", "list", "ls"]);
const clearCommands = new Set(["clear", "reset", "off"]);
const targetCommands = new Set(["add", "new", "set"]);

function splitTargets(values: readonly string[]): string[] {
  return values.flatMap((value) => value.split(/[\s,]+/).filter(Boolean));
}

function parseTargets(input: string): Partial<ScopeTargetLists> {
  const syntax = permissionShellSyntax(input);
  const words = syntax.segments[0]?.words ?? [];
  if (syntax.uncertain || !syntax.successChain || syntax.segments.length > 1 || words.some((word) => word.operator)) {
    throw new Error("Enter targets as a comma-separated list; quote lists containing spaces.");
  }
  const parsed = parseArgs({
    args: words.map((word) => word.value),
    options: { targets: { type: "string", multiple: true }, exclude: { type: "string", multiple: true } },
    allowPositionals: true,
  });
  const { targets, exclude } = parsed.values;
  if (targets && parsed.positionals.length) throw new Error("Use either a positional target list or --targets, not both.");
  const authorizedTargets = splitTargets(targets ?? parsed.positionals);
  const excludedTargets = splitTargets(exclude ?? []);
  if (targets && !authorizedTargets.length) throw new Error("--targets requires at least one target");
  if (exclude && !excludedTargets.length) throw new Error("--exclude requires at least one target");
  if (!authorizedTargets.length && !excludedTargets.length) throw new Error("Supply --targets <list>, --exclude <list>, or both.");
  return {
    ...(authorizedTargets.length ? { authorizedTargets } : {}),
    ...(excludedTargets.length ? { excludedTargets } : {}),
  };
}

function scopeSaved(services: AppServices, scope: EngagementScope | undefined): void {
  if (!scope) {
    services.session.notice("info", "engagement scope cleared for this session · scoping disabled");
    return;
  }
  const allowed = scope.authorizedTargets.slice(0, 4).join(", ") || "no in-scope targets";
  const remaining = Math.max(0, scope.authorizedTargets.length - 4);
  const label = remaining ? `${allowed} and ${remaining} more` : allowed;
  services.session.notice("info", `scope saved for this session · ${label} · ${scope.excludedTargets?.length ?? 0} excluded`);
}

async function showSessionScope(services: AppServices): Promise<void> {
  const sessionId = services.session.sessionId;
  const { source, scope } = await getSessionScopeStatus(sessionId);
  const state = isScopeActive(scope) ? "active" : "expired";
  const status = scope?.configurationError ? "invalid or unreadable" : (scope && state) ?? "disabled";
  const rules = scope && !scope.configurationError ? `\n\n${JSON.stringify(scope, null, 2)}` : "";
  services.overlay.openPager("Engagement scope", `Status: ${status}\nSession: ${sessionId}\nSource: ${source}${rules}`, undefined, undefined, "force");
}

async function editScope(services: AppServices): Promise<void> {
  const sessionId = services.session.sessionId;
  const { scope } = await getSessionScopeStatus(sessionId);
  if (scope?.configurationError) throw new Error("Invalid saved scope. Use /scope new or /scope clear explicitly.");
  const lists = await services.overlay.openScopeEditor({
    initialTargets: scope?.authorizedTargets ?? [],
    initialExcludedTargets: scope?.excludedTargets ?? [],
  });
  if (lists) scopeSaved(services, await replaceSessionScopeRules(sessionId, lists));
}

async function changeTargets(services: AppServices, action: string, input: string): Promise<void> {
  const sessionId = services.session.sessionId;
  const patch = parseTargets(input);
  const lists = { authorizedTargets: patch.authorizedTargets ?? [], excludedTargets: patch.excludedTargets ?? [] };
  if (action === "add") return scopeSaved(services, await addSessionScopeRules(sessionId, lists));
  if (action === "new") {
    const now = new Date().toISOString();
    return scopeSaved(services, await saveSessionScope(sessionId, { ...lists, createdAt: now, updatedAt: now }));
  }
  scopeSaved(services, await replaceSessionScopeRules(sessionId, patch));
}

export async function handleScope(services: AppServices, invocation: CommandInvocation): Promise<void> {
  const input = invocation.args.trim();
  const action = input.split(/\s+/, 1)[0]!;
  const args = input.slice(action.length).trim();
  const sessionId = services.session.sessionId;
  try {
    if (targetCommands.has(action)) return await changeTargets(services, action, args);
    if (!args && clearCommands.has(action)) {
      await clearSessionScope(sessionId);
      return scopeSaved(services, undefined);
    }
    if (!args && action === "inherit") {
      await releaseSessionScope(sessionId);
      services.session.notice("info", "session now inherits the default engagement scope");
      return;
    }
    if (!args && action === "status") return await showSessionScope(services);
    if (!args && editorCommands.has(action)) return await editScope(services);
    services.session.notice("warn", "Usage: /scope [status|edit|add|set|new|clear|inherit]. To add both: /scope add --targets <list> --exclude <list>");
  } catch (error) {
    services.session.notice("warn", error instanceof Error ? error.message : String(error));
  }
}
