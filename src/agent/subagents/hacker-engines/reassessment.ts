export const REASSESSMENT_WINDOW = 8;
export const FIXATION_THRESHOLD = 3;
export const SHALLOW_SWITCH_THRESHOLD = 4;

export interface AttemptRecord {
  readonly signature: string;
}

export interface ReassessmentAdvisory {
  readonly kind: "single_route_fixation" | "shallow_switching";
  readonly message: string;
  readonly signature?: string | undefined;
  readonly count?: number | undefined;
}

function mostFrequent(signatures: readonly string[]): { readonly signature: string; readonly count: number } | undefined {
  const counts = new Map<string, number>();
  for (const signature of signatures) counts.set(signature, (counts.get(signature) ?? 0) + 1);
  let best: { signature: string; count: number } | undefined;
  for (const [signature, count] of counts) {
    if (!best || count > best.count) best = { signature, count };
  }
  return best;
}

export function detectReassessment(input: {
  readonly attempts: readonly AttemptRecord[];
  readonly unpursuedDeltas: number;
  readonly consecutiveSwitches: number;
  readonly window?: number | undefined;
}): ReassessmentAdvisory | undefined {
  const window = input.window ?? REASSESSMENT_WINDOW;
  const recent = input.attempts.slice(-window).map((attempt) => attempt.signature);
  const top = mostFrequent(recent);
  if (top && top.count >= FIXATION_THRESHOLD) {
    return {
      kind: "single_route_fixation",
      signature: top.signature,
      count: top.count,
      message: `${top.count} of the last ${recent.length} attempts repeated ${top.signature}. Change one dimension (identity, representation, timing, vantage, layer, oracle) or pivot to an orthogonal open frontier cell.`,
    };
  }
  if (input.consecutiveSwitches >= SHALLOW_SWITCH_THRESHOLD && input.unpursuedDeltas > 0) {
    return {
      kind: "shallow_switching",
      message: `${input.consecutiveSwitches} consecutive switches left ${input.unpursuedDeltas} observed delta(s) unpursued. Return to the strongest unpursued delta before switching again.`,
    };
  }
  return undefined;
}
