export const TURN_END_REASONS = [
  "exhaustive_no_findings",
  "exhaustive_all_found",
  "only_human_blockers",
  "followup_on_existing_work",
] as const;

export type TurnEndReason = (typeof TURN_END_REASONS)[number];

export function resolveTurnEndReason(raw: unknown): TurnEndReason | undefined {
  if (typeof raw !== "string" && typeof raw !== "number") return;
  const reason = String(raw).trim().toLowerCase();
  if (/^[1-4]$/.test(reason)) return TURN_END_REASONS[Number(reason) - 1];
  return TURN_END_REASONS.find(candidate => candidate === reason);
}
