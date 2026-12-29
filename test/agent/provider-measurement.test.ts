import { describe, expect, it } from "vitest";
import {
  isPromptMeasurementSpike,
  projectMeasuredTokens,
  providerContextMeasurement,
  reconcileProviderMeasurement,
} from "../../src/agent/turn/provider-measurement.js";

describe("provider-grounded context measurement", () => {
  it("reproduces the provider count for the measured request", () => {
    const measurement = providerContextMeasurement(45_000, 40_000)!;
    expect(projectMeasuredTokens(measurement, 40_000)).toBe(45_000);
  });

  it("scales growth and compaction with the observed provider-to-estimate ratio", () => {
    const measurement = providerContextMeasurement(400_000, 320_000)!;
    expect(projectMeasuredTokens(measurement, 336_000)).toBe(420_000);
    expect(projectMeasuredTokens(measurement, 3_200)).toBe(4_000);
  });

  it("rejects unusable measurements", () => {
    expect(providerContextMeasurement(undefined, 1_000)).toBeUndefined();
    expect(providerContextMeasurement(0, 1_000)).toBeUndefined();
    expect(providerContextMeasurement(1_000, 0)).toBeUndefined();
    expect(providerContextMeasurement(Number.NaN, 1_000)).toBeUndefined();
  });

  it("projects nothing for an empty request", () => {
    const measurement = providerContextMeasurement(10_000, 8_000)!;
    expect(projectMeasuredTokens(measurement, 0)).toBe(0);
  });

  it("ignores a single 2x provider prompt spike and accepts sustained shifts", () => {
    const baseline = providerContextMeasurement(226_207, 226_000)!;
    const spike = reconcileProviderMeasurement({
      previous: baseline,
      pendingSpike: undefined,
      measuredTokens: 455_529,
      estimatedTokens: 226_600,
    });
    expect(spike.rejected).toBe(true);
    expect(spike.measurement).toEqual(baseline);
    expect(spike.pendingSpike).toEqual({ measuredTokens: 455_529, estimatedTokens: 226_600 });

    const recovered = reconcileProviderMeasurement({
      previous: spike.measurement,
      pendingSpike: spike.pendingSpike,
      measuredTokens: 228_114,
      estimatedTokens: 227_400,
    });
    expect(recovered.rejected).toBe(false);
    expect(recovered.pendingSpike).toBeUndefined();
    expect(recovered.measurement).toEqual({ measuredTokens: 228_114, estimatedTokens: 227_400 });

    const firstElevated = reconcileProviderMeasurement({
      previous: recovered.measurement,
      pendingSpike: undefined,
      measuredTokens: 458_219,
      estimatedTokens: 229_000,
    });
    expect(firstElevated.rejected).toBe(true);
    const secondElevated = reconcileProviderMeasurement({
      previous: firstElevated.measurement,
      pendingSpike: firstElevated.pendingSpike,
      measuredTokens: 460_000,
      estimatedTokens: 230_000,
    });
    expect(secondElevated.rejected).toBe(false);
    expect(secondElevated.pendingSpike).toBeUndefined();
    expect(secondElevated.measurement).toEqual({ measuredTokens: 460_000, estimatedTokens: 230_000 });
  });

  it("does not flag small baselines or modest ratio changes as spikes", () => {
    expect(
      isPromptMeasurementSpike(
        providerContextMeasurement(500, 400),
        providerContextMeasurement(1_200, 400)!,
      ),
    ).toBe(false);
    expect(
      isPromptMeasurementSpike(
        providerContextMeasurement(200_000, 200_000),
        providerContextMeasurement(300_000, 200_000)!,
      ),
    ).toBe(false);
  });
});
