export interface ProviderContextMeasurement {
  readonly measuredTokens: number;
  readonly estimatedTokens: number;
}

export interface ReconciledProviderMeasurement {
  readonly measurement: ProviderContextMeasurement | undefined;
  readonly pendingSpike: ProviderContextMeasurement | undefined;
  readonly rejected: boolean;
}

const MIN_SPIKE_BASELINE_TOKENS = 1_000;
const PROMPT_SPIKE_RATIO = 1.75;

function positiveInteger(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined;
  const floored = Math.floor(value);
  return floored > 0 ? floored : undefined;
}

function measurementRatio(measurement: ProviderContextMeasurement): number {
  return measurement.measuredTokens / measurement.estimatedTokens;
}

export function isPromptMeasurementSpike(
  previous: ProviderContextMeasurement | undefined,
  candidate: ProviderContextMeasurement,
): boolean {
  if (!previous || previous.measuredTokens < MIN_SPIKE_BASELINE_TOKENS) return false;
  return measurementRatio(candidate) >= measurementRatio(previous) * PROMPT_SPIKE_RATIO;
}

export function reconcileProviderMeasurement(input: {
  readonly previous: ProviderContextMeasurement | undefined;
  readonly pendingSpike: ProviderContextMeasurement | undefined;
  readonly measuredTokens: number | undefined;
  readonly estimatedTokens: number;
}): ReconciledProviderMeasurement {
  const candidate = providerContextMeasurement(input.measuredTokens, input.estimatedTokens);
  if (!candidate) {
    return { measurement: input.previous, pendingSpike: input.pendingSpike, rejected: false };
  }
  if (!isPromptMeasurementSpike(input.previous, candidate)) {
    return { measurement: candidate, pendingSpike: undefined, rejected: false };
  }
  if (input.pendingSpike) {
    return { measurement: candidate, pendingSpike: undefined, rejected: false };
  }
  return { measurement: input.previous, pendingSpike: candidate, rejected: true };
}

export function providerContextMeasurement(
  measuredTokens: number | undefined,
  estimatedTokens: number,
): ProviderContextMeasurement | undefined {
  const measured = positiveInteger(measuredTokens);
  const estimated = positiveInteger(estimatedTokens);
  if (measured === undefined || estimated === undefined) return undefined;
  return { measuredTokens: measured, estimatedTokens: estimated };
}

export function projectMeasuredTokens(
  measurement: ProviderContextMeasurement,
  estimatedTokens: number,
): number {
  if (!Number.isFinite(estimatedTokens) || estimatedTokens <= 0) return 0;
  return Math.max(
    1,
    Math.round(
      measurement.measuredTokens * (estimatedTokens / measurement.estimatedTokens),
    ),
  );
}
