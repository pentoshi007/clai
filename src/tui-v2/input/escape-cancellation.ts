export type EscapeCancellationAction =
  | "dismiss"
  | "arm"
  | "cancel-foreground"
  | "stop-subagents"
  | "none";

export function escapeCancellationAction(input: {
  readonly dismissed: boolean;
  readonly doublePress: boolean;
  readonly hasForegroundWork: boolean;
  readonly hasRunningSubagents?: boolean | undefined;
}): EscapeCancellationAction {
  if (input.dismissed) return "dismiss";
  if (input.hasForegroundWork) return input.doublePress ? "cancel-foreground" : "arm";
  return input.hasRunningSubagents ? "stop-subagents" : "none";
}

export function preserveEscapeArmAfterTurn(
  hasForegroundWork: boolean,
): boolean {
  return hasForegroundWork;
}
