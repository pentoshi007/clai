import type { EngagementScope } from "../store/scope.js";
import { isScopeActive, scopeHasRules } from "../store/scope.js";

export function scopeContextMessage(
  scope: EngagementScope | undefined,
): string | undefined {
  if (!scope) return undefined;
  if (scope.configurationError) return "ENGAGEMENT SCOPE\nCurrent policy is invalid or unreadable. Do not contact targets until the operator repairs it.";
  if (!scopeHasRules(scope)) return undefined;
  const lines = [
    "ENGAGEMENT SCOPE (current session; supersedes earlier scope rules)",
    `In scope: ${scope.authorizedTargets.join(", ") || "none"}`,
    `Excluded: ${scope.excludedTargets?.join(", ") || "none"}`,
  ];
  if (scope.name) lines.push(`Name: ${JSON.stringify(scope.name)}`);
  if (scope.allowedPhases?.length) lines.push(`Phases: ${scope.allowedPhases.join(", ")}`);
  if (scope.authorizationNote) lines.push(`Note: ${JSON.stringify(scope.authorizationNote)}`);
  if (!isScopeActive(scope)) lines.push("The engagement scope has expired. Managed target actions remain blocked until it is updated.");
  lines.push(
    "For ordinary public lookups, use web.search or web.fetch; only Excluded applies to public lookups. A *.domain rule matches descendants, not the apex.",
    "Managed target actions must stay In scope and obey their separate limits. Do not use public tools to bypass those limits or contact an excluded host.",
  );
  return lines.join("\n");
}

export function outOfScopeToolMessage(input: {
  target: string;
  reason: string;
  allowed?: readonly string[] | undefined;
}): string {
  const allowed = input.allowed?.length
    ? ` Authorized targets: ${input.allowed.join(", ")}.`
    : "";
  return `OUT_OF_SCOPE: tool call was not run for ${input.target}: ${input.reason}.${allowed} ` +
    "Do not retry the same call or switch tools to bypass the refusal. For ordinary public lookups, use web.search or web.fetch with non-excluded sources.";
}
