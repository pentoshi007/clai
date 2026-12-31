export interface GateObservation {
  readonly host: string;
  readonly routeTemplate: string;
  readonly status: number;
  readonly bodyHash: string;
  readonly inputKey: string;
}

export interface GateVerdict {
  readonly stop: boolean;
  readonly count: number;
  readonly reason?: string | undefined;
}

interface GateState {
  shape: string;
  inputs: Set<string>;
}

const keyOf = (observation: GateObservation): string =>
  `${observation.host.toLowerCase()}\u0000${observation.routeTemplate.toLowerCase()}`;

const shapeOf = (observation: GateObservation): string => `${observation.status}:${observation.bodyHash}`;

export class GateConstantDetector {
  private readonly gates = new Map<string, GateState>();

  constructor(private readonly threshold = 5) {}

  observe(observation: GateObservation): GateVerdict {
    const key = keyOf(observation);
    const shape = shapeOf(observation);
    const current = this.gates.get(key);
    if (!current || current.shape !== shape) {
      this.gates.set(key, { shape, inputs: new Set([observation.inputKey]) });
      return { stop: false, count: 1 };
    }
    current.inputs.add(observation.inputKey);
    const count = current.inputs.size;
    if (count >= this.threshold) {
      return {
        stop: true,
        count,
        reason: `constant_gate_stop: ${count} distinct inputs returned identical ${observation.status} responses on ${observation.host}${observation.routeTemplate}. Stop value-sweeping and change hypothesis class.`,
      };
    }
    return { stop: false, count };
  }

  reset(): void {
    this.gates.clear();
  }
}
